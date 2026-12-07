import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { serverLogger } from "@/server/observability/logger";
import type { LogFields } from "@/shared/logging/logger.mjs";
import { estimateModalGpuCost, modalGpuRateVersion } from "./gpu-cost-estimate";

type CostExecution = {
  requestId: string;
  workflowId: string;
  modelKey?: string | null;
  status: string;
  usage: unknown;
} & (
  { jobId: string }
  | { batchId: string; modalBatchId: string; modalItemId: string; comboKey: string }
);

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function modalGpuCostExecutionKey(origin: string, identity: ["job", string] | ["batch", string, string]) {
  return sha256(JSON.stringify([origin, ...identity]));
}

export async function recordModalGpuCosts(origin: string, executions: readonly CostExecution[], observed?: Set<string>) {
  if (!executions.length) return;
  const data = executions.map(execution => {
    const batch = "modalBatchId" in execution;
    const gpuCostKey = modalGpuCostExecutionKey(origin, batch ? ["batch", execution.modalBatchId, execution.modalItemId] : ["job", execution.jobId]);
    const estimate = estimateModalGpuCost(execution.usage);
    const comboKeyFields = batch
      ? /^[A-Za-z0-9_.-]{1,96}$/.test(execution.comboKey) ? { comboKey: execution.comboKey }
        : { comboKeyHash: sha256(execution.comboKey) }
      : {};
    const payload: Prisma.InputJsonObject = {
      requestId: execution.requestId, workflowId: execution.workflowId, remoteStatus: execution.status,
      provider: "modal_comfyui", gpuCostKey, gpuRateVersion: modalGpuRateVersion,
      ...(execution.modelKey ? { modelKey: execution.modelKey } : {}),
      ...(batch ? { batchId: execution.batchId, modalBatchId: execution.modalBatchId, modalItemId: execution.modalItemId }
        : { modalJobId: execution.jobId }),
      ...comboKeyFields,
      ...estimate,
    };
    // An unknown observation never prevents a later priced observation.
    const id = gpuCostKey + (estimate.gpuCostUsd === null ? ":unknown" : ":priced");
    return { id, payload };
  }).filter(event => !observed?.has(event.id));
  if (!data.length) return;
  try {
    await prisma.modalGpuCostEvent.createMany({ data, skipDuplicates: true });
    for (const event of data) observed?.add(event.id);
  } catch (error) {
    serverLogger.error("modal.gpu_cost.record_failed", error, { provider: "modal_comfyui" });
  }
}

let nextFlushAt = 0;

export async function publishPendingModalGpuCosts() {
  if (Date.now() < nextFlushAt) return;
  nextFlushAt = Date.now() + 10_000;
  try {
    await prisma.$transaction(async tx => {
      const pending = await tx.$queryRaw<{ id: string; payload: LogFields }[]>`
        SELECT id, payload FROM "ModalGpuCostEvent"
        WHERE "publishedAt" IS NULL ORDER BY "createdAt", id
        LIMIT 500 FOR UPDATE SKIP LOCKED
      `;
      for (const event of pending) serverLogger.info("modal.gpu_cost", event.payload);
      if (pending.length) {
        await tx.modalGpuCostEvent.updateMany({
          where: { id: { in: pending.map(event => event.id) } },
          data: { publishedAt: new Date() },
        });
      }
    });
  } catch (error) {
    serverLogger.error("modal.gpu_cost.publish_failed", error, { provider: "modal_comfyui" });
  }
}
