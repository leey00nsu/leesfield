import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  consoleBatchStatuses, type ConsoleBatchDetail, type ConsoleBatchInput,
  type ConsoleBatchItem, type ConsoleBatchListItem, type ConsoleBatchMedia, type ConsoleBatchStatus,
  type consoleBatchItemsSchema, type consoleBatchListSchema,
} from "@/shared/api/job-queue-batch-contract";
import type { ConsolePage } from "@/shared/api/job-queue-console-contract";
import { recordObject } from "@/server/generation-request/request-snapshot";
import { MODAL_IMAGE_BATCH_JOB_PREFIX, modalImageBatchDispatchId } from "./modal-image-batch-job";
import { ConsoleInputError, encodeConsoleCursor, readConsoleCursor } from "./job-queue-console-query";
import { withConsoleRead, type ConsoleReadTx } from "./job-queue-console-repository";
import { readConsoleBatchCosts } from "./job-queue-console-batch-cost";
import type { z } from "zod";

type ListInput = z.output<typeof consoleBatchListSchema>;
type ItemsInput = z.output<typeof consoleBatchItemsSchema>;

const batchFields = {
  id: true, mediaType: true, modelKey: true, createdAt: true, _count: { select: { items: true } },
} satisfies Prisma.ExternalImageBatchSelect;

function listItem(row: Prisma.ExternalImageBatchGetPayload<{ select: typeof batchFields }>): ConsoleBatchListItem {
  return { id: row.id, mediaType: row.mediaType, model: row.modelKey,
    acceptedAt: row.createdAt.toISOString(), itemCount: row._count.items };
}

function batchCursor(raw: string | undefined, scope: string, search: string, now: Date) {
  const filter = createHash("sha256").update(search).digest("hex");
  const cursor = readConsoleCursor(raw, scope, filter);
  const anchor = cursor ? new Date(cursor.anchor) : now;
  if (anchor > now) throw new ConsoleInputError();
  return { scope, filter, cursor, anchor };
}

export function listConsoleBatches(input: ListInput): Promise<ConsolePage<ConsoleBatchListItem>> {
  return withConsoleRead(async (tx, now) => {
    const { scope, filter, cursor, anchor } = batchCursor(input.cursor, "batches", input.batchId ?? "", now);
    const at = cursor && new Date(cursor.at);
    const rows = await tx.externalImageBatch.findMany({
      where: { id: input.batchId, createdAt: { lte: anchor },
        ...(cursor && at ? { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: cursor.id } }] } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: input.limit + 1, select: batchFields,
    });
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    return { sampledAt: now.toISOString(), items: items.map(listItem),
      nextCursor: last && rows.length > input.limit ? encodeConsoleCursor({ v: 1, scope, filter,
        anchor: anchor.toISOString(), at: last.createdAt.toISOString(), id: last.id }) : null };
  });
}

export async function findConsoleJobBatch(tx: ConsoleReadTx, job: {
  kind: string; snapshotRef: string; requestId: string | null; sourceRequestId: string | null;
}) {
  if (job.kind === "generate_image") {
    const dispatchId = modalImageBatchDispatchId({ kind: job.kind, snapshotRef: job.snapshotRef });
    if (dispatchId) return (await tx.modalImageBatchDispatch.findUnique({
      where: { id: dispatchId }, select: { batchId: true },
    }))?.batchId ?? null;
  }
  if (!["generate_image", "generate_video", "generate_audio"].includes(job.kind)) return null;
  const ids = [...new Set([job.requestId, job.sourceRequestId].filter((id): id is string => !!id))];
  if (!ids.length) return null;
  const attempt = await tx.externalImageBatchAttempt.findFirst({
    where: { requestId: { in: ids } }, select: { item: { select: { batchId: true } } },
  });
  if (attempt) return attempt.item.batchId;
  return (await tx.externalImageBatchAttempt.findFirst({
    where: { collectRequestId: { in: ids } }, select: { item: { select: { batchId: true } } },
  }))?.item.batchId ?? null;
}

const latestAttemptFields = {
  id: true, ordinal: true, state: true, requestId: true, collectRequestId: true,
  errorCode: true, modalCollectedAt: true, modalCollectAt: true,
  modalDispatchId: true, modalDownloadPath: true,
  modalDispatch: { select: { endedAt: true, imageBatch: { select: { generations: {
    where: { batchIndex: 0 }, select: { id: true }, take: 1,
  } } } } },
} satisfies Prisma.ExternalImageBatchAttemptSelect;
const latestAttempt = { orderBy: { ordinal: "desc" }, take: 1, select: latestAttemptFields } as const;
type LatestAttempt = Prisma.ExternalImageBatchAttemptGetPayload<{ select: typeof latestAttemptFields }>;

const generationFields = { id: true, requestId: true, status: true, finishedAt: true } as const;
const outputFields = { asset: { select: { id: true, status: true, ownerEmail: true } } } as const;
async function readGenerations(tx: ConsoleReadTx, media: ConsoleBatchMedia, ownerEmail: string, requestIds: string[]) {
  const where = { requestId: { in: requestIds }, ownerEmail };
  if (media === "video") return (await tx.videoGeneration.findMany({
    where, select: { ...generationFields, videos: { select: outputFields } },
  })).map(({ videos, ...row }) => ({ ...row, outputs: videos }));
  if (media === "audio") return (await tx.audioGeneration.findMany({
    where, select: { ...generationFields, audios: { select: outputFields } },
  })).map(({ audios, ...row }) => ({ ...row, outputs: audios }));
  return (await tx.imageGeneration.findMany({
    where, select: { ...generationFields, images: { select: outputFields } },
  })).map(({ images, ...row }) => ({ ...row, outputs: images }));
}

const activeQueue = new Set(["ready", "retry_wait", "suspended"]);
const terminalStatuses = new Set<ConsoleBatchStatus>(["completed", "failed", "cancelled"]);

type ItemProjection = Pick<ConsoleBatchItem, "status" | "failureCode" | "requestId" | "jobId" | "attempt"> & {
  assetIds: string[];
  executionEnded: Date | null;
  finalized: Date | null;
};
type Generation = Awaited<ReturnType<typeof readGenerations>>[number];

async function projectItems(
  tx: ConsoleReadTx, batch: { mediaType: ConsoleBatchMedia; ownerEmail: string },
  items: { attempts: LatestAttempt[] }[],
): Promise<ItemProjection[]> {
  const attempts = items.flatMap(item => item.attempts);
  const requestIds = [...new Set(attempts.map(a => a.requestId))];
  const generations = await readGenerations(tx, batch.mediaType, batch.ownerEmail, requestIds);
  const byRequest = new Map(generations.map(row => [row.requestId, row]));
  const leaders = attempts.flatMap(a => a.modalDispatch?.imageBatch.generations.map(g => g.id) ?? []);
  const jobs = await tx.queueJob.findMany({
    where: { sourceType: `${batch.mediaType}_generation`,
      sourceId: { in: [...new Set([...leaders, ...generations.map(g => g.id)])] } },
    orderBy: [{ sourceRevision: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    select: { id: true, sourceId: true, executionId: true, snapshotRef: true, status: true,
      currentAttempt: { select: { finishedAt: true } },
      deadLetters: { orderBy: { createdAt: "desc" }, take: 1, select: { safeErrorCode: true } },
    },
  });
  const byGeneration = new Map(jobs.toReversed().map(job => [job.sourceId, job]));
  const bySnapshot = new Map(jobs.toReversed().map(job => [job.snapshotRef, job]));
  return items.map(({ attempts: [attempt] }) => {
    const result: ItemProjection = { status: "waiting", jobId: null, requestId: null,
      failureCode: null, attempt: attempt?.ordinal ?? null, assetIds: [], executionEnded: null, finalized: null };
    if (!attempt || attempt.state === "waiting") return result;
    const generation: Generation | undefined = byRequest.get(attempt.requestId);
    const job = attempt.modalDispatchId ? bySnapshot.get(MODAL_IMAGE_BATCH_JOB_PREFIX + attempt.modalDispatchId)
      : generation && byGeneration.get(generation.id);
    const executionEnded = attempt.modalDispatchId ? attempt.modalDispatch?.endedAt ?? null : job?.currentAttempt?.finishedAt ?? null;
    result.executionEnded = executionEnded;
    result.requestId = generation?.requestId ?? (attempt.state === "submitted" ? attempt.requestId : null);
    result.jobId = job?.id ?? null;
    const status = generation?.status;
    if (generation?.status === "completed") {
      result.status = "completed";
      result.finalized = attempt.modalCollectedAt ?? generation.finishedAt;
      result.assetIds = generation.outputs.flatMap(({ asset }) =>
        asset?.status === "completed" && asset.ownerEmail === batch.ownerEmail ? [asset.id] : []);
    } else if (job?.status === "reconciliation_required" || attempt.errorCode === "QUEUE_REMOTE_STOP_NOT_CONFIRMED") {
      result.status = "reconciliation_required";
    } else if (status === "cancelled" && job?.status !== "active" || job?.status === "cancelled" && !attempt.modalDispatchId) {
      result.status = "cancelled";
      result.finalized = generation?.finishedAt ?? executionEnded;
    } else if (attempt.state === "failed" || status === "failed" && job?.status !== "active" ||
      job?.status === "dead_letter" && !attempt.modalDispatchId ||
      attempt.modalDownloadPath && !attempt.modalCollectAt && !attempt.modalCollectedAt) {
      result.status = "failed";
      result.finalized = generation?.finishedAt ?? (attempt.modalDownloadPath ? null : executionEnded);
    } else if (attempt.modalDownloadPath || status === "uploading") {
      result.status = "saving";
    } else if (job && activeQueue.has(job.status) || status === "pending" && !executionEnded && job?.status !== "active") {
      result.status = "queued";
    } else if (job?.status === "active" || status === "processing") {
      result.status = "running";
    } else {
      result.status = "reconciliation_required";
    }
    if (result.status === "failed" || result.status === "reconciliation_required") {
      const code = attempt.errorCode ?? job?.deadLetters[0]?.safeErrorCode;
      if (code && /^[A-Z][A-Z0-9_]{0,119}$/.test(code)) result.failureCode = code;
    }
    return result;
  });
}

const commonInputKeys = ["seed", "width", "height", "steps", "imageCount", "durationSec", "fps"] as const;
function promptOf(payload: unknown) {
  const record = recordObject(payload);
  const dynamic = recordObject(record.dynamicParams);
  return typeof record.prompt === "string" ? record.prompt
    : typeof dynamic.prompt === "string" ? dynamic.prompt : null;
}
function displayInput(payload: unknown): ConsoleBatchInput {
  const record = recordObject(payload);
  const dynamic = recordObject(record.dynamicParams);
  return Object.fromEntries(commonInputKeys.flatMap(key => {
    const value = dynamic[key] ?? record[key];
    if (typeof value === "number" || typeof value === "boolean" ||
      typeof value === "string" && /^[-+]?\d+(\.\d+)?$/.test(value)) return [[key, value]];
    return [];
  }));
}

/** Only return shared numeric settings when every item supplied the same value. */
async function commonBatchInput(tx: ConsoleReadTx, id: string): Promise<ConsoleBatchInput> {
  const entries = await tx.$queryRaw<Array<{ key: string; value: Prisma.JsonValue }>>`
    SELECT keys.key, (jsonb_agg(settings.value)->0) AS value
    FROM "ExternalImageBatchItem" i
    CROSS JOIN unnest(ARRAY[${Prisma.join([...commonInputKeys])}]::text[]) AS keys(key)
    CROSS JOIN LATERAL (
      SELECT COALESCE(i.payload->'dynamicParams'->keys.key, i.payload->keys.key) AS value
    ) AS settings
    WHERE i."batchId" = ${id}
    GROUP BY keys.key
    HAVING count(settings.value) = count(*) AND count(DISTINCT settings.value) = 1
      AND bool_and(jsonb_typeof(settings.value) IN ('number', 'boolean', 'string'))
  `;
  return displayInput(Object.fromEntries(entries.map(row => [row.key, row.value])));
}

function latestTime(times: Array<Date | null>) {
  const present = times.filter((time): time is Date => time !== null);
  return present.length ? new Date(Math.max(...present.map(time => time.getTime()))).toISOString() : null;
}

export function getConsoleBatch(id: string): Promise<ConsoleBatchDetail> {
  return withConsoleRead(async tx => {
    const batch = await tx.externalImageBatch.findUniqueOrThrow({
      where: { id }, select: { ...batchFields, ownerEmail: true, items: { select: { attempts: latestAttempt } } },
    });
    const [items, commonInput, { cost }] = await Promise.all([
      projectItems(tx, batch, batch.items), commonBatchInput(tx, id), readConsoleBatchCosts(tx, batch),
    ]);
    const counts = Object.fromEntries(consoleBatchStatuses.map(status => [status, 0])) as ConsoleBatchDetail["counts"];
    for (const item of items) counts[item.status]++;
    const allFinal = items.length > 0 && items.every(item => terminalStatuses.has(item.status) && item.finalized);
    const allExecutionEnded = items.length > 0 && items.every(item => item.executionEnded || terminalStatuses.has(item.status));
    return { ...listItem(batch), counts, commonInput, cost, resultCount: new Set(items.flatMap(item => item.assetIds)).size,
      executionEndedAt: allExecutionEnded ? latestTime(items.map(item => item.executionEnded)) : null,
      resultsFinalizedAt: allFinal ? latestTime(items.map(item => item.finalized)) : null };
  });
}

export function listConsoleBatchItems(id: string, input: ItemsInput): Promise<ConsolePage<ConsoleBatchItem>> {
  return withConsoleRead(async (tx, now) => {
    const batch = await tx.externalImageBatch.findUniqueOrThrow({
      where: { id }, select: { id: true, mediaType: true, ownerEmail: true, createdAt: true },
    });
    const { scope, filter, cursor, anchor } = batchCursor(input.cursor, `batch-items:${id}`, input.q ?? "", now);
    if (cursor && (!cursor.ordinal || cursor.at !== batch.createdAt.toISOString())) throw new ConsoleInputError();
    const rows = await tx.$queryRaw<{ id: string; position: number; comboKey: string; payload: unknown }[]>`
      SELECT id, position, "comboKey", payload FROM "ExternalImageBatchItem"
      WHERE "batchId" = ${id} AND position > ${(cursor?.ordinal ?? 0) - 1}
      ${input.q ? Prisma.sql`AND (strpos(lower("comboKey"), lower(${input.q})) > 0
        OR strpos(lower(COALESCE(payload->>'prompt', payload->'dynamicParams'->>'prompt', '')), lower(${input.q})) > 0)` : Prisma.empty}
      ORDER BY position ASC LIMIT ${input.limit + 1}
    `;
    const items = rows.slice(0, input.limit);
    const itemAttempts = await tx.externalImageBatchItem.findMany({
      where: { batchId: id, id: { in: items.map(item => item.id) } }, select: { id: true, attempts: latestAttempt },
    });
    const attemptMap = new Map(itemAttempts.map(item => [item.id, item.attempts]));
    const [statuses, { byItem }] = await Promise.all([
      projectItems(tx, batch, items.map(({ id }) => ({ attempts: attemptMap.get(id) ?? [] }))),
      readConsoleBatchCosts(tx, batch, items.map(item => item.id)),
    ]);
    const assets = await tx.mediaAsset.findMany({ where: { ownerEmail: batch.ownerEmail, status: "completed",
      id: { in: [...new Set(statuses.flatMap(item => item.assetIds))] } },
      select: { id: true, storageUrl: true, legacyUrl: true, imageVariants: true } });
    const assetMap = new Map(assets.map(asset => [asset.id, asset]));
    const last = items.at(-1);
    return {
      sampledAt: now.toISOString(),
      items: items.map(({ payload, ...item }, i) => {
        const { assetIds, status, failureCode, requestId, jobId, attempt } = statuses[i]!;
        const outputs = assetIds.flatMap(assetId => {
          const asset = assetMap.get(assetId);
          const url = asset?.storageUrl ?? asset?.legacyUrl;
          return url ? [{ assetId, url, imageVariants: asset?.imageVariants }] : [];
        });
        return { ...item, prompt: promptOf(payload), input: displayInput(payload), status, failureCode, requestId, jobId,
          attempt, outputs, costAttempts: byItem.get(item.id) ?? [] };
      }),
      nextCursor: last && rows.length > input.limit ? encodeConsoleCursor({ v: 1, scope, filter,
        anchor: anchor.toISOString(), at: batch.createdAt.toISOString(), id: last.id, ordinal: last.position + 1 }) : null,
    };
  });
}
