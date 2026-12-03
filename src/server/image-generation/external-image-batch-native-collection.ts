import { randomUUID } from "node:crypto";
import { RateLimitError } from "leemage-sdk";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import { modalConfigSchema, modalExecutionLimits } from "@/shared/model-catalog/modal-comfyui-contract";
import { mapWithConcurrency } from "@/server/http/bounded-body";
import { GENERATION_OUTPUT_LIMITS, OUTBOUND_CONCURRENCY } from "@/server/http/bounded-io";
import { queueDatabaseNow, withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { markQueueWorkTx } from "@/server/job-queue/job-queue-wakeup";
import { lockOrganization } from "@/server/media-assets/asset-organization-repository";
import { requireOwnedAssetProjects } from "@/server/media-assets/asset-project-placement";
import type { GeneratedMediaArtifact } from "@/server/media-assets/generated-media-artifact";
import { cleanupUploadRetryAt, createStorageCleanupIntent, releaseStorageCleanupsForRequest } from "@/server/media-assets/media-cleanup-repository";
import { createModalBatchClient } from "@/server/modal-comfyui/batch-client";
import { modalBatchConnection, recordModalBatchRateLimit, waitForModalBatchRateLimit } from "@/server/modal-comfyui/batch-throttle";
import { ModalApiError } from "@/server/modal-comfyui/client";
import { logSafeError } from "@/server/observability/request-observability";
import { saveImageGenerationResult } from "./image-generation-repository";
import { uploadModalBatchImages } from "./storage/adapters/leemage-storage-adapter";

const COLLECT_LEASE_MS = 90_000;
const MAX_COLLECT_FAILURES = 5;
// One group per process keeps even 20 maximum-size images within the existing
// generation output byte budget. Download and PUT concurrency are bounded.
const COLLECT_GROUP_SIZE = 20;
let collecting = false;

async function claimCollections() {
  return withQueueTransaction(async tx => {
    if ((await tx.queueRuntime.findUnique({ where: { id: 1 }, select: { mode: true } }))?.mode !== "shared") return null;
    const now = await queueDatabaseNow(tx);
    const ready = {
      modalCollectAt: { lte: now }, modalCollectedAt: null,
      OR: [{ modalCollectUntil: null }, { modalCollectUntil: { lte: now } }],
    };
    const first = await tx.externalImageBatchAttempt.findFirst({
      where: ready,
      orderBy: [{ modalCollectAt: "asc" }, { id: "asc" }],
      include: { modalDispatch: { include: { batch: true } } },
    });
    if (!first) return null;
    const attempts = await tx.externalImageBatchAttempt.findMany({
      where: { ...ready, modalDispatchId: first.modalDispatchId },
      orderBy: [{ modalCollectAt: "asc" }, { id: "asc" }],
      include: { item: { select: { payload: true } } },
      take: COLLECT_GROUP_SIZE,
    });
    const generations = new Map((await tx.imageGeneration.findMany({
      where: { requestId: { in: attempts.map(attempt => attempt.requestId) } },
      select: { id: true, requestId: true, status: true, cancelRequestedAt: true },
    })).map(generation => [generation.requestId, generation]));
    const token = randomUUID();
    const until = new Date(now.getTime() + COLLECT_LEASE_MS);
    const items = [];
    for (const attempt of attempts) {
      const generation = generations.get(attempt.requestId);
      if (!generation || generation.cancelRequestedAt || generation.status === "cancelled") {
        await tx.externalImageBatchAttempt.update({ where: { id: attempt.id }, data: {
          modalCollectAt: null, modalCollectToken: null, modalCollectUntil: null,
          modalRetryable: false, errorCode: "IMAGE_BATCH_RESULT_UNAVAILABLE",
        } });
        await releaseStorageCleanupsForRequest(tx, attempt.requestId);
        continue;
      }
      await tx.externalImageBatchAttempt.update({ where: { id: attempt.id }, data: {
        modalCollectToken: token, modalCollectUntil: until,
      } });
      const leased = await tx.imageGeneration.update({ where: { id: generation.id }, data: {
        status: "uploading", executionLeaseToken: token, executionLeaseVersion: { increment: 1 }, executionLeaseUntil: until,
      }, select: { executionLeaseVersion: true } });
      items.push({ attempt, generationId: generation.id, lease: { token, version: leased.executionLeaseVersion } });
    }
    return { items, token, dispatch: first.modalDispatch };
  });
}

type Collection = NonNullable<Awaited<ReturnType<typeof claimCollections>>>;
type CollectionItem = Collection["items"][number];

async function protectUpload(work: CollectionItem, ownerEmail: string, fileId: string, expiresAt?: string) {
  const { attempt, lease } = work;
  await withQueueTransaction(async tx => {
    const now = await queueDatabaseNow(tx);
    const owned = await tx.externalImageBatchAttempt.count({
      where: { id: attempt.id, modalCollectToken: lease.token, modalCollectUntil: { gt: now }, modalCollectedAt: null },
    });
    if (!owned) throw new Error("IMAGE_BATCH_COLLECTION_LEASE_LOST");
    const expiry = expiresAt ? Date.parse(expiresAt) : NaN;
    await createStorageCleanupIntent(tx, {
      ownerEmail, requestId: attempt.requestId, storageProvider: "leemage", storageObjectId: fileId,
      reason: "generation_output", retryAt: cleanupUploadRetryAt(now, Number.isFinite(expiry) ? new Date(expiry) : undefined),
    });
  });
}

async function finishCollection(work: CollectionItem, dispatch: NonNullable<Collection["dispatch"]>, artifact: GeneratedMediaArtifact) {
  const { attempt, generationId, lease } = work;
  await withQueueTransaction(async tx => {
    const now = await queueDatabaseNow(tx);
    const updated = await tx.externalImageBatchAttempt.updateMany({
      where: { id: attempt.id, modalCollectToken: lease.token, modalCollectUntil: { gt: now }, modalCollectedAt: null },
      data: { modalCollectedAt: now, modalCollectAt: null, modalCollectToken: null, modalCollectUntil: null, errorCode: null },
    });
    if (!updated.count) return;
    await lockOrganization(tx, dispatch.batch.ownerEmail);
    await requireOwnedAssetProjects(tx, dispatch.batch.ownerEmail, dispatch.batch.projectIds);
    await saveImageGenerationResult(generationId, "completed", 100, undefined, undefined, [artifact], lease, tx);
    await tx.imageGeneration.update({ where: { id: generationId }, data: { finishedAt: now } });
    markQueueWorkTx(tx);
  });
}

async function failCollection(work: CollectionItem, error: unknown, connectionHash?: string) {
  const { attempt, generationId, lease } = work;
  const modalLimited = connectionHash ? await recordModalBatchRateLimit(connectionHash, error) : false;
  const storageLimited = error instanceof RateLimitError;
  if (!modalLimited && !storageLimited) logSafeError("generation.modal_batch_collect_failed", error, { requestId: attempt.requestId, kind: "image" });
  await withQueueTransaction(async tx => {
    const now = await queueDatabaseNow(tx);
    const limit = modalLimited && connectionHash
      ? await tx.modalBatchRateLimit.findUnique({ where: { connectionHash } }) : null;
    const failures = attempt.modalCollectFailures + (modalLimited || storageLimited ? 0 : 1);
    const exhausted = failures >= MAX_COLLECT_FAILURES;
    const delay = storageLimited ? Math.max(1_000, (error.retryAfter ?? 60) * 1_000) : Math.min(60_000, 2_000 * 2 ** failures);
    const updated = await tx.externalImageBatchAttempt.updateMany({
      where: { id: attempt.id, modalCollectToken: lease.token, modalCollectUntil: { gt: now }, modalCollectedAt: null },
      data: {
        modalCollectAt: exhausted ? null : limit?.retryAt ?? new Date(now.getTime() + delay),
        modalCollectToken: null, modalCollectUntil: null, modalCollectFailures: failures,
        errorCode: exhausted ? "IMAGE_BATCH_RESULT_UNAVAILABLE" : null,
        ...(exhausted ? { modalRetryable: true } : {}),
      },
    });
    if (!updated.count) return;
    await tx.imageGeneration.updateMany({
      where: { id: generationId, executionLeaseToken: lease.token, cancelRequestedAt: null, status: "uploading" },
      data: { status: exhausted ? "failed" : "processing", executionLeaseToken: null, executionLeaseUntil: null,
        ...(exhausted ? { errorMessage: "IMAGE_BATCH_RESULT_UNAVAILABLE", finishedAt: now } : {}) },
    });
    if (exhausted) await releaseStorageCleanupsForRequest(tx, attempt.requestId);
  });
}

async function runCollections({ dispatch, items, token }: Collection) {
  let connectionHash: string | undefined;
  const renew = setInterval(() => {
    void withQueueTransaction(async tx => {
      const now = await queueDatabaseNow(tx);
      const until = new Date(now.getTime() + COLLECT_LEASE_MS);
      await tx.externalImageBatchAttempt.updateMany({
        where: { modalCollectToken: token, modalCollectUntil: { gt: now } },
        data: { modalCollectUntil: until },
      });
    }).catch(error => logSafeError("generation.modal_batch_collect_lease_failed", error, { kind: "image" }));
  }, COLLECT_LEASE_MS / 4);
  renew.unref();
  try {
    if (!dispatch?.remoteId) throw new Error("MODAL_BATCH_ASSET_MISSING");
    const remoteId = dispatch.remoteId;
    const connection = modalBatchConnection();
    if (connection.origin !== dispatch.origin || connection.principalHash !== dispatch.principalHash)
      throw new Error("MODAL_BATCH_CONNECTION_CHANGED");
    connectionHash = connection.principalHash;
    const config = modalConfigSchema.parse(dispatch.batch.modalConfig);
    const limits = modalExecutionLimits(config);
    const client = createModalBatchClient(limits);
    const loadSavedAssets = async () => {
      if (!dispatch.statusPath) throw new Error("MODAL_BATCH_ASSET_MISSING");
      await waitForModalBatchRateLimit(connection.principalHash);
      const batch = await client.status(config.workflow_id, remoteId, dispatch.statusPath);
      if (dispatch.remoteVersion && batch.workflow_version !== dispatch.remoteVersion)
        throw new ModalApiError("MODAL_BATCH_VERSION_MISMATCH");
      return new Map(batch.items.filter(item => item.status === "completed").map(item => [
        item.item_id, item.assets!.find(asset => asset.output_name === "image" && asset.role === "result")!,
      ]));
    };
    let savedAssets: ReturnType<typeof loadSavedAssets> | undefined;
    const downloads = (await mapWithConcurrency(items, OUTBOUND_CONCURRENCY, async work => {
      const { attempt } = work;
      try {
        if (!attempt.modalDownloadPath || !attempt.modalAssetId) throw new Error("MODAL_BATCH_ASSET_MISSING");
        let contentType = attempt.modalAssetMimeType;
        if (contentType === null) {
          const asset = (await (savedAssets ??= loadSavedAssets())).get(attempt.requestId);
          if (!asset || asset.asset_id !== attempt.modalAssetId || asset.download_path !== attempt.modalDownloadPath)
            throw new ModalApiError("MODAL_BATCH_ASSET_MISMATCH");
          contentType = asset.content_type;
          const recoveredMimeType = contentType;
          await withQueueTransaction(async tx => {
            const now = await queueDatabaseNow(tx);
            const updated = await tx.externalImageBatchAttempt.updateMany({
              where: { id: attempt.id, modalCollectToken: token, modalCollectUntil: { gt: now }, modalCollectedAt: null },
              data: { modalAssetMimeType: recoveredMimeType },
            });
            if (!updated.count) throw new Error("IMAGE_BATCH_COLLECTION_LEASE_LOST");
          });
        }
        await waitForModalBatchRateLimit(connection.principalHash);
        const output = await client.download(remoteId, attempt.requestId, {
          asset_id: attempt.modalAssetId, download_path: attempt.modalDownloadPath, content_type: contentType,
        }, Math.min(limits.max_output_bytes, GENERATION_OUTPUT_LIMITS.image));
        const { width, height } = attempt.item.payload as ImageGenerationFormValues;
        return { work, output, width, height, requestId: attempt.requestId,
          protect: (fileId: string, expiresAt?: string) => protectUpload(work, dispatch.batch.ownerEmail, fileId, expiresAt) };
      } catch (error) {
        await failCollection(work, error, connectionHash);
        return null;
      }
    })).filter(download => download !== null);
    if (!downloads.length) return;
    const stored = await uploadModalBatchImages(downloads);
    for (const { work, requestId } of downloads) {
      try {
        const result = stored.get(requestId);
        if (!result) throw new Error("LEEMAGE_BULK_RESULT_MISSING");
        if (result.status === "rejected") throw result.reason;
        await finishCollection(work, dispatch, result.value);
      } catch (error) {
        await failCollection(work, error, connectionHash);
      }
    }
  } catch (error) {
    for (const work of items) await failCollection(work, error, connectionHash);
  } finally {
    clearInterval(renew);
  }
}

export async function dispatchModalImageBatchCollections() {
  if (collecting) return;
  collecting = true;
  try {
    const group = await claimCollections();
    if (group?.items.length) {
      void runCollections(group).catch(error =>
        logSafeError("generation.modal_batch_collect_pass_failed", error, { kind: "image" }),
      ).finally(() => { collecting = false; });
      return;
    }
  } catch (error) {
    collecting = false;
    throw error;
  }
  collecting = false;
}
