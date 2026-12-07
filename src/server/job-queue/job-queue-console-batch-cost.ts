import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { ConsoleBatchCost, ConsoleBatchCostAttempt, ConsoleBatchMedia } from "@/shared/api/job-queue-batch-contract";
import { recordObject } from "@/server/generation-request/request-snapshot";
import { modalGpuCostExecutionKey } from "@/server/modal-comfyui/gpu-cost-log";
import type { ConsoleReadTx } from "./job-queue-console-repository";

const storedCost = z.object({
  requestId: z.string(),
  gpuCostKey: z.string().regex(/^[a-f0-9]{64}$/),
  provider: z.literal("modal_comfyui"),
  gpuCostUsd: z.number().finite().nonnegative().nullable(),
  gpuCount: z.number().int().nonnegative().nullable().optional(),
  batchId: z.string().optional(),
  modalBatchId: z.string().optional(),
  modalItemId: z.string().optional(),
  modalJobId: z.string().optional(),
});
type Observation = z.infer<typeof storedCost>;
type Batch = { id: string; ownerEmail: string; mediaType: ConsoleBatchMedia };
type Target = {
  requestId: string;
  remoteId: string | null;
  native: boolean;
  identity: string;
  expectedKey: string | null;
  pending: boolean;
};
const finished = new Set(["completed", "failed", "cancelled"]);

async function generationStatuses(tx: ConsoleReadTx, batch: Batch, requestIds: string[]) {
  const query = { where: { requestId: { in: requestIds }, ownerEmail: batch.ownerEmail },
    select: { requestId: true, status: true } } as const;
  const generations = batch.mediaType === "video" ? await tx.videoGeneration.findMany(query)
    : batch.mediaType === "audio" ? await tx.audioGeneration.findMany(query)
      : await tx.imageGeneration.findMany(query);
  return new Map(generations.map(generation => [generation.requestId, generation.status]));
}

async function getBatchCostAttempts(tx: ConsoleReadTx, batch: Batch, itemIds?: string[]) {
  const attempts = await tx.externalImageBatchAttempt.findMany({
    where: { item: { batchId: batch.id, id: itemIds ? { in: itemIds } : undefined } },
    orderBy: [{ itemId: "asc" }, { ordinal: "asc" }],
    select: {
      itemId: true, requestId: true, collectRequestId: true, collectJobId: true, ordinal: true, state: true,
      modalDispatch: { select: { id: true, batchId: true, remoteId: true, endedAt: true, origin: true, firstPostAt: true,
        imageBatch: { select: { ownerEmail: true } } } },
    },
  });
  const ids = [...new Set(attempts.flatMap(attempt =>
    attempt.collectRequestId ? [attempt.requestId, attempt.collectRequestId] : [attempt.requestId]))];
  const [statuses, ledger] = await Promise.all([
    generationStatuses(tx, batch, ids),
    tx.modalComfyJob.findMany({ where: { requestId: { in: ids } },
      select: { requestId: true, jobId: true, submission: true } }),
  ]);
  const byLedger = new Map(ledger.map(row => [row.requestId, row]));
  const ownerByRequest = new Map(attempts.map(row => [row.requestId, row.itemId]));
  return attempts.map(attempt => {
    const dispatch = attempt.modalDispatch;
    let target: Target | null = null;
    if (dispatch) {
      if (dispatch.batchId === batch.id && dispatch.imageBatch.ownerEmail === batch.ownerEmail &&
        (dispatch.firstPostAt || dispatch.remoteId)) {
        const { remoteId, origin } = dispatch;
        const expectedKey = origin && remoteId ? modalGpuCostExecutionKey(origin, ["batch", remoteId, attempt.requestId]) : null;
        target = { requestId: attempt.requestId, remoteId, native: true, expectedKey,
          identity: expectedKey ?? `dispatch:${dispatch.id}:${attempt.requestId}`, pending: !dispatch.endedAt && attempt.state !== "failed" };
      }
    } else {
      const reuse = attempt.collectRequestId && attempt.collectJobId &&
        (statuses.has(attempt.collectRequestId) || ownerByRequest.get(attempt.collectRequestId) === attempt.itemId);
      const requestId = reuse ? attempt.collectRequestId! : attempt.requestId;
      const row = byLedger.get(requestId);
      const frozen = recordObject(recordObject(row?.submission).execution);
      const workflow = recordObject(recordObject(frozen.config).workflow);
      const remoteId = row?.jobId;
      if (remoteId && workflow.category === batch.mediaType && (!reuse || remoteId === attempt.collectJobId)) {
        const expectedKey = typeof frozen.origin === "string" ? modalGpuCostExecutionKey(frozen.origin, ["job", remoteId]) : null;
        target = { requestId, remoteId, native: false, expectedKey,
          identity: expectedKey ?? `job:${requestId}:${remoteId}`,
          pending: !reuse && !finished.has(statuses.get(requestId) ?? "") && attempt.state !== "failed" };
      }
    }
    return { itemId: attempt.itemId, ordinal: attempt.ordinal, requestId: attempt.requestId, target };
  });
}

async function readObservations(tx: ConsoleReadTx, ids: string[]) {
  if (!ids.length) return new Map<string, Observation[]>();
  const rows = await tx.$queryRaw<{ payload: unknown }[]>`
    SELECT payload FROM "ModalGpuCostEvent"
    WHERE payload->>'requestId' IN (${Prisma.join(ids)})
    ORDER BY "createdAt" DESC, id DESC
  `;
  const byRequest = new Map<string, Observation[]>();
  for (const row of rows) {
    const { data } = storedCost.safeParse(row.payload);
    if (!data) continue;
    const values = byRequest.get(data.requestId) ?? [];
    values.push(data);
    byRequest.set(data.requestId, values);
  }
  return byRequest;
}

function matches(target: Target, row: Observation, batchId: string) {
  if (!target.remoteId || target.expectedKey && target.expectedKey !== row.gpuCostKey) return false;
  return target.native
    ? row.batchId === batchId && row.modalBatchId === target.remoteId && row.modalItemId === target.requestId
    : !row.batchId && !row.modalBatchId && row.modalJobId === target.remoteId;
}

export async function readConsoleBatchCosts(tx: ConsoleReadTx, batch: Batch, itemIds?: string[]) {
  const attempts = await getBatchCostAttempts(tx, batch, itemIds);
  const ids = [...new Set(attempts.flatMap(({ target }) => target?.remoteId ? [target.requestId] : []))];
  const byRequest = await readObservations(tx, ids);
  const executions = new Map<string, Pick<ConsoleBatchCostAttempt, "status" | "usd">>();
  const byItem = new Map<string, ConsoleBatchCostAttempt[]>();
  for (const { itemId, ordinal, requestId, target } of attempts) {
    const observations = target ? (byRequest.get(target.requestId) ?? []).filter(row => matches(target, row, batch.id)) : [];
    const priced = observations.find(row => row.gpuCostUsd !== null);
    const usd = priced?.gpuCostUsd ?? null;
    const status: ConsoleBatchCostAttempt["status"] = usd === 0 && priced?.gpuCount === 0 ? "no_gpu" : usd !== null ? "estimated"
      : !target ? "not_applicable" : target.pending ? "pending" : "unknown";
    const key = priced?.gpuCostKey ?? observations[0]?.gpuCostKey ?? target?.identity;
    if (key) {
      const previous = executions.get(key);
      if (!previous || previous.usd === null && usd !== null) executions.set(key, { usd, status });
    }
    const history = byItem.get(itemId) ?? [];
    history.push({ ordinal, requestId, usd, status, reused: !!target && target.requestId !== requestId });
    byItem.set(itemId, history);
  }
  let sum = new Prisma.Decimal(0);
  let measured = 0;
  let pending = 0;
  let noGpu = 0;
  for (const { usd, status } of executions.values()) {
    if (usd !== null) {
      sum = sum.plus(usd);
      measured++;
      if (status === "no_gpu") noGpu++;
    } else if (status === "pending") {
      pending++;
    }
  }
  const cost: ConsoleBatchCost = { usd: measured ? sum.toNumber() : null, measured, total: executions.size,
    pending, unknown: executions.size - measured - pending, noGpu };
  return { cost, byItem };
}
