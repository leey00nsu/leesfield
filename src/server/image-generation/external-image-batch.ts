import { randomUUID } from "node:crypto";
import { Prisma, type ExternalImageBatchAttempt, type MediaType } from "@prisma/client";
import {
  externalImageBatchItemStatusSchema,
  externalImageBatchRetryReceiptSchema,
  externalImageBatchStatusSchema,
  type ExternalImageBatchRetryReceipt,
  type ExternalImageBatchStatus,
  type ExternalBatchSubmit,
} from "@/shared/api/external-image-batch-contract";
import { hasPlatformPermission, type PlatformPermission } from "@/shared/api/platform-permissions";
import { prisma } from "@/server/db/prisma";
import { hashIdempotencyKey, hashSubmissionPayload, submissionScope } from "@/server/generation-admission/submission-ledger";
import { queueDatabaseNow, withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { markQueueWorkTx } from "@/server/job-queue/job-queue-wakeup";
import { MODAL_IMAGE_BATCH_JOB_PREFIX } from "@/server/job-queue/modal-image-batch-job";
import { requireOwnedAssetProjects } from "@/server/media-assets/asset-project-placement";
import { ExternalImageBatchError, externalImageBatchMaxItems, prepareExternalBatch } from "./external-image-batch-input";

type Scope = { ownerEmail: string; apiKeyId: string };
type Caller = Scope & { permissions?: readonly PlatformPermission[] };
type Transaction = Prisma.TransactionClient;
type ItemStatus = ExternalImageBatchStatus["items"][number];
const queueSource = {
  image: { kind: "generate_image", sourceType: "image_generation", outputKey: "images" },
  video: { kind: "generate_video", sourceType: "video_generation", outputKey: "videos" },
  audio: { kind: "generate_audio", sourceType: "audio_generation", outputKey: "audios" },
} as const;

function scopeData({ ownerEmail, apiKeyId }: Scope) {
  return { ownerEmail, apiKeyId };
}

function requireProjectPermission(caller: Caller, projectIds: readonly string[]) {
  if (projectIds.length && !hasPlatformPermission(caller.permissions, "assets:update"))
    throw new ExternalImageBatchError("PLATFORM_PERMISSION_REQUIRED", 403);
}

function receipt(existing: { id: string; payloadHash: string }, payloadHash: string) {
  if (existing.payloadHash !== payloadHash) throw new ExternalImageBatchError("IDEMPOTENCY_CONFLICT", 409);
  return { batchId: existing.id };
}

const hasWaitingItems = { items: { some: { attempts: { some: { state: "waiting" } } } } } as const;

export async function submitExternalImageBatch(caller: Caller, key: string, input: ExternalBatchSubmit) {
  const projectIds = [...(input.projectIds ?? [])].sort();
  const scope = scopeData(caller);
  const idempotencyHash = hashIdempotencyKey(submissionScope(scope.ownerEmail, scope.apiKeyId), key);
  const payloadHash = hashSubmissionPayload({ ...input, projectIds });
  const where = { ownerEmail_apiKeyId_idempotencyHash: { ...scope, idempotencyHash } };
  const existing = await prisma.externalImageBatch.findUnique({ where });
  if (existing) return receipt(existing, payloadHash);

  const limit = externalImageBatchMaxItems();
  if (input.items.length > limit) throw new ExternalImageBatchError("IMAGE_BATCH_ITEM_LIMIT", 400);
  if (new Set(input.items.map(item => item.comboKey)).size !== input.items.length)
    throw new ExternalImageBatchError("IMAGE_BATCH_DUPLICATE_COMBO_KEY", 400);
  requireProjectPermission(caller, projectIds);
  const { modelKey, mediaType, items: preparedItems, modalConfig } = await prepareExternalBatch(input);
  if (modalConfig?.workflow.batch && input.items.length > modalConfig.workflow.batch.max_items)
    throw new ExternalImageBatchError("IMAGE_BATCH_ITEM_LIMIT", 400);
  const items = input.items.map((item, position) => ({
    id: randomUUID(), comboKey: item.comboKey, position, ...preparedItems[position]!,
  }));
  return withQueueTransaction(async tx => {
    const replay = await tx.externalImageBatch.findUnique({ where });
    if (replay) return receipt(replay, payloadHash);
    await requireOwnedAssetProjects(tx, scope.ownerEmail, projectIds);
    const waiting = await tx.externalImageBatch.count({ where: hasWaitingItems });
    const ownedWaiting = await tx.externalImageBatch.count({ where: { ...hasWaitingItems, ownerEmail: scope.ownerEmail } });
    if (ownedWaiting >= 4 || waiting >= 64) throw new ExternalImageBatchError("IMAGE_BATCH_BACKLOG_FULL", 429);
    const id = randomUUID();
    await tx.externalImageBatch.create({ data: {
      id, ...scope, idempotencyHash, payloadHash, modelKey, mediaType, projectIds,
      ...(modalConfig ? { modalConfig: modalConfig as Prisma.InputJsonObject } : {}),
    } });
    await tx.externalImageBatchItem.createMany({ data: items.map(item => ({ ...item, batchId: id })) });
    await tx.externalImageBatchAttempt.createMany({
      data: items.map(item => ({ id: randomUUID(), itemId: item.id, ordinal: 1, requestId: randomUUID() })),
    });
    markQueueWorkTx(tx);
    return { batchId: id };
  }, { timeout: 20_000 });
}

const latestAttempt = {
  orderBy: { ordinal: "desc" },
  take: 1,
} as const;
type ProjectedAttempt = ItemStatus & {
  collection?: { requestId: string; jobId: string };
  modalCollectionAttemptId?: string;
};

function collectionFromDetail(value: Prisma.JsonValue | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const evidence = value.reconciliation;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) || evidence.status !== "completed"
    || typeof evidence.requestId !== "string" || typeof evidence.jobId !== "string") return undefined;
  return { requestId: evidence.requestId, jobId: evidence.jobId };
}

async function readBatchGenerations(tx: Transaction, scope: Scope, type: MediaType, requestIds: string[], projectIds: string[]) {
  const where = { ...scope, requestId: { in: requestIds } };
  const record = { id: true, requestId: true, status: true } as const;
  const outputs = { select: {
    url: true, asset: { select: {
      status: true, projectMemberships: { where: { projectId: { in: projectIds } }, select: { projectId: true } },
    } },
  } } as const;
  if (type === "video") {
    const records = await tx.videoGeneration.findMany({ where, select: { ...record, videos: outputs } });
    return records.map(({ videos, ...generation }) => ({ ...generation, outputs: videos }));
  }
  if (type === "audio") {
    const records = await tx.audioGeneration.findMany({ where, select: { ...record, audios: outputs } });
    return records.map(({ audios, ...generation }) => ({ ...generation, outputs: audios }));
  }
  const records = await tx.imageGeneration.findMany({ where, select: { ...record, images: outputs } });
  return records.map(({ images, ...generation }) => ({ ...generation, outputs: images }));
}

async function projectAttempts(
  tx: Transaction,
  items: { comboKey: string; attempts: ExternalImageBatchAttempt[] }[],
  projectIds: string[],
  type: MediaType,
  scope: Scope,
): Promise<ProjectedAttempt[]> {
  const submitted = items.flatMap(({ attempts: [attempt] }) => attempt?.state === "submitted" ? [attempt.requestId] : []);
  const generations = await readBatchGenerations(tx, scope, type, submitted, projectIds);
  const { kind, sourceType, outputKey } = queueSource[type];
  const nativeRefs = items.flatMap(({ attempts: [attempt] }) =>
    attempt?.modalDispatchId ? [MODAL_IMAGE_BATCH_JOB_PREFIX + attempt.modalDispatchId] : []);
  const jobs = await tx.queueJob.findMany({
    where: { kind, sourceType, OR: [
      { sourceId: { in: generations.map(generation => generation.id) } },
      { snapshotRef: { in: [...new Set(nativeRefs)] } },
    ] },
    select: {
      sourceId: true, status: true, snapshotRef: true,
      attempts: { where: { reservations: { some: { releasedAt: null, disposition: "uncertain" } } }, take: 1, select: { id: true } },
      deadLetters: { orderBy: { createdAt: "desc" }, take: 1, select: { safeErrorCode: true, detail: true, classification: true } },
    },
  });
  const generationByRequest = new Map(generations.map(generation => [generation.requestId, generation]));
  const jobById = new Map(jobs.map(job => [job.sourceId, job]));
  const jobBySnapshot = new Map(jobs.map(job => [job.snapshotRef, job]));
  return items.map(({ comboKey, attempts: [attempt] }) => {
    if (!attempt) throw new ExternalImageBatchError("IMAGE_BATCH_ATTEMPT_UNAVAILABLE", 503);
    const base = { comboKey, attempt: attempt.ordinal, retryable: false };
    if (attempt.state === "waiting") return { ...base, status: "waiting" };
    const generation = generationByRequest.get(attempt.requestId);
    const current = { ...base, requestId: attempt.requestId };
    const completed = (): ProjectedAttempt => {
      const stored = generation?.outputs.filter(({ asset }) =>
        asset?.status === "completed" && asset.projectMemberships.length === projectIds.length,
      ).map(({ url }) => ({ url }));
      return stored?.length ? { ...current, status: "completed", [outputKey]: stored }
        : { ...current, status: "failed", failureCode: "IMAGE_BATCH_RESULT_UNAVAILABLE" };
    };
    if (attempt.modalDispatchId) {
      if (attempt.modalCollectedAt && generation?.status === "completed") return completed();
      if (attempt.modalDownloadPath) {
        return attempt.modalCollectAt ? { ...current, status: "running" } : {
          ...current, status: "failed", failureCode: attempt.errorCode ?? "IMAGE_BATCH_RESULT_UNAVAILABLE",
          retryable: attempt.modalRetryable === true, modalCollectionAttemptId: attempt.id,
        };
      }
      if (attempt.errorCode === "QUEUE_REMOTE_STOP_NOT_CONFIRMED") return {
        ...current, status: "reconciliation_required", failureCode: attempt.errorCode,
      };
      if (attempt.state === "failed") return {
        ...current, status: "failed", failureCode: attempt.errorCode ?? "GENERATION_FAILED",
        retryable: attempt.modalRetryable === true,
      };
      const job = jobBySnapshot.get(MODAL_IMAGE_BATCH_JOB_PREFIX + attempt.modalDispatchId);
      if (job?.status === "reconciliation_required" || job?.attempts.length) return {
        ...current, status: "reconciliation_required", failureCode: "QUEUE_REMOTE_STOP_NOT_CONFIRMED",
      };
      if (job?.status === "ready" || job?.status === "retry_wait" || job?.status === "suspended")
        return { ...current, status: "queued" };
      if (job?.status === "active") return { ...current, status: "running" };
      return { ...current, status: "failed", failureCode: "IMAGE_BATCH_RESULT_UNAVAILABLE" };
    }
    if (attempt.state === "failed") {
      return { ...base, status: "failed", failureCode: attempt.errorCode ?? "IMAGE_BATCH_DISPATCH_FAILED", retryable: true,
        ...(attempt.collectRequestId && attempt.collectJobId
          ? { collection: { requestId: attempt.collectRequestId, jobId: attempt.collectJobId } } : {}) };
    }
    const job = generation && jobById.get(generation.id);
    if (!generation || !job) return { ...current, status: "failed", failureCode: "IMAGE_BATCH_RESULT_UNAVAILABLE" };
    if (job.status === "reconciliation_required" || job.attempts.length)
      return { ...current, status: "reconciliation_required", failureCode: "QUEUE_REMOTE_STOP_NOT_CONFIRMED" };
    if (generation.status === "completed" && job.status === "succeeded") return completed();
    if (job.status === "ready" || job.status === "retry_wait" || job.status === "suspended")
      return { ...current, status: "queued" };
    if (job.status === "active") return { ...current, status: "running" };
    const dead = job.deadLetters[0];
    const collection = collectionFromDetail(dead?.detail)
      ?? (attempt.collectRequestId && attempt.collectJobId
        ? { requestId: attempt.collectRequestId, jobId: attempt.collectJobId } : undefined);
    return {
      ...current, status: "failed", failureCode: dead?.safeErrorCode ?? "GENERATION_FAILED",
      retryable: job.status === "dead_letter" && dead?.classification === "terminal"
        && (dead.safeErrorCode !== "IMAGE_OUTPUT_UNAVAILABLE" || !!collection),
      ...(collection ? { collection } : {}),
    };
  });
}

export async function getExternalImageBatch(scope: Scope, batchId: string): Promise<ExternalImageBatchStatus> {
  return prisma.$transaction(async tx => {
    const batch = await tx.externalImageBatch.findFirst({
      where: { id: batchId, ...scopeData(scope) },
      select: { mediaType: true, projectIds: true, items: { orderBy: { position: "asc" }, select: { comboKey: true, attempts: latestAttempt } } },
    });
    if (!batch) throw new ExternalImageBatchError("NOT_FOUND", 404);
    const items = await projectAttempts(tx, batch.items, batch.projectIds, batch.mediaType, scopeData(scope));
    const summary = Object.fromEntries(externalImageBatchItemStatusSchema.options.map(status => [status, 0])) as ExternalImageBatchStatus["summary"];
    for (const item of items) summary[item.status]++;
    return externalImageBatchStatusSchema.parse({ batchId, summary, items });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function retryExternalImageBatch(caller: Caller, batchId: string, key: string, comboKeys: string[]) {
  if (new Set(comboKeys).size !== comboKeys.length)
    throw new ExternalImageBatchError("IMAGE_BATCH_DUPLICATE_COMBO_KEY", 400);
  const scope = scopeData(caller);
  const idempotencyHash = hashIdempotencyKey(submissionScope(scope.ownerEmail, scope.apiKeyId), key);
  const payloadHash = hashSubmissionPayload({ comboKeys: [...comboKeys].sort() });
  return withQueueTransaction(async tx => {
    const batch = await tx.externalImageBatch.findFirst({
      where: { id: batchId, ...scope },
      select: {
        projectIds: true, modelKey: true, mediaType: true,
        items: { where: { comboKey: { in: comboKeys } }, select: { id: true, comboKey: true, attempts: latestAttempt } },
      },
    });
    if (!batch) throw new ExternalImageBatchError("NOT_FOUND", 404);
    const existing = await tx.externalImageBatchRetry.findUnique({
      where: { batchId_idempotencyHash: { batchId, idempotencyHash } },
    });
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw new ExternalImageBatchError("IDEMPOTENCY_CONFLICT", 409);
      return externalImageBatchRetryReceiptSchema.parse(existing.result);
    }
    requireProjectPermission(caller, batch.projectIds);
    await requireOwnedAssetProjects(tx, scope.ownerEmail, batch.projectIds);
    if (!await tx.modelCatalog.findFirst({ where: { key: batch.modelKey, type: batch.mediaType, isActive: true }, select: { id: true } }))
      throw new ExternalImageBatchError("MODEL_NOT_FOUND", 404);
    const statuses = new Map((await projectAttempts(tx, batch.items, batch.projectIds, batch.mediaType, scope)).map(item => [item.comboKey, item]));
    const itemIds = new Map(batch.items.map(item => [item.comboKey, item.id]));
    const attempts: Prisma.ExternalImageBatchAttemptCreateManyInput[] = [];
    const collections: string[] = [];
    const results: ExternalImageBatchRetryReceipt["results"] = comboKeys.map(comboKey => {
      const item = statuses.get(comboKey);
      if (!item) return { comboKey, status: "rejected", reason: "COMBO_KEY_NOT_FOUND" };
      if (!item.retryable) return { comboKey, status: "rejected", reason: item.status === "reconciliation_required"
        ? "QUEUE_REMOTE_STOP_NOT_CONFIRMED" : "IMAGE_BATCH_ITEM_NOT_RETRYABLE" };
      if (item.modalCollectionAttemptId) {
        collections.push(item.modalCollectionAttemptId);
        return { comboKey, status: "accepted" };
      }
      attempts.push({
        id: randomUUID(), requestId: randomUUID(), itemId: itemIds.get(comboKey)!, ordinal: item.attempt + 1,
        collectRequestId: item.collection?.requestId, collectJobId: item.collection?.jobId,
      });
      return { comboKey, status: "accepted" };
    });
    if (attempts.length) {
      const alreadyWaiting = await tx.externalImageBatch.findFirst({ where: { id: batchId, ...hasWaitingItems }, select: { id: true } });
      if (!alreadyWaiting) {
        const waiting = await tx.externalImageBatch.count({ where: hasWaitingItems });
        const ownedWaiting = await tx.externalImageBatch.count({ where: { ...hasWaitingItems, ownerEmail: scope.ownerEmail } });
        if (ownedWaiting >= 4 || waiting >= 64) throw new ExternalImageBatchError("IMAGE_BATCH_BACKLOG_FULL", 429);
      }
      await tx.externalImageBatchAttempt.createMany({ data: attempts });
      await tx.externalImageBatch.update({ where: { id: batchId }, data: { nextDispatchAt: await queueDatabaseNow(tx) } });
      markQueueWorkTx(tx);
    }
    if (collections.length) {
      await tx.externalImageBatchAttempt.updateMany({
        where: { id: { in: collections } },
        data: { modalCollectAt: await queueDatabaseNow(tx), modalCollectFailures: 0, errorCode: null },
      });
      markQueueWorkTx(tx);
    }
    const result = { batchId, results };
    await tx.externalImageBatchRetry.create({ data: { batchId, idempotencyHash, payloadHash, result } });
    return result;
  });
}
