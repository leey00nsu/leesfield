import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { HistoryGpuCost } from "@/shared/generation/history-detail";
import { prisma } from "@/server/db/prisma";
import { recordObject } from "@/server/generation-request/request-snapshot";
import { logSafeError } from "@/server/observability/request-observability";

const activeStatuses = new Set(["pending", "processing", "uploading"]);
const costPayload = z.object({
  gpuCostUsd: z.number().nonnegative().nullable(),
  gpuType: z.string().max(48).nullable(),
  gpuCount: z.number().int().nonnegative().nullable(),
  gpuExecutionSeconds: z.number().nonnegative().nullable(),
  gpuRateUsdPerSecond: z.number().nonnegative().nullable(),
  gpuRateVersion: z.string().max(96).nullable(),
});

type OwnedGeneration = {
  ownerEmail: string | null;
  requestId: string;
  status: string;
  modelKey: string | null;
  requestParams: unknown;
  batchId?: string | null;
};

/** The caller has already resolved this generation under the signed-in owner. */
export async function readHistoryGpuCost(record: OwnedGeneration, type: "image" | "video" | "audio"): Promise<HistoryGpuCost | null> {
  const { ownerEmail, requestId } = record;
  if (!ownerEmail) return null;

  const snapshotModel = recordObject(recordObject(record.requestParams).executionModel);
  const snapshotIsModal = snapshotModel.provider === "modal_comfyui" && snapshotModel.type === type
    && snapshotModel.key === record.modelKey;
  const emptyStatus = activeStatuses.has(record.status) ? "pending" : "unknown";
  try {
    const attempt = type === "image" && record.batchId
      ? await prisma.externalImageBatchAttempt.findFirst({
        where: { requestId, modalDispatch: { imageBatch: { id: record.batchId, ownerEmail }, batch: { ownerEmail } },
          item: { batch: { ownerEmail } } },
        select: {
          item: { select: { comboKey: true } },
          modalDispatch: { select: { remoteId: true } },
        },
      })
      : null;

    const ledger = attempt ? null : await prisma.modalComfyJob.findUnique({
      where: { requestId }, select: { jobId: true, submission: true },
    });
    const ledgerConfig = recordObject(recordObject(recordObject(ledger?.submission).execution).config);
    const ledgerIsModal = recordObject(ledgerConfig.workflow).category === type;
    if (!snapshotIsModal && !ledgerIsModal && !attempt) return null;

    const modalJobId = ledger?.jobId ?? null;
    const batch = attempt ? {
      comboKey: attempt.item.comboKey, modalBatchId: attempt.modalDispatch?.remoteId ?? null, modalItemId: requestId,
    } : null;
    const remote = batch?.modalBatchId
      ? Prisma.sql`"payload" ->> 'modalBatchId' = ${batch.modalBatchId} AND "payload" ->> 'modalItemId' = ${batch.modalItemId}`
      : modalJobId ? Prisma.sql`"payload" ->> 'modalJobId' = ${modalJobId}` : null;
    const rows = remote ? await prisma.$queryRaw<{ payload: unknown }[]>`
      SELECT "payload" FROM "ModalGpuCostEvent"
      WHERE "payload" ->> 'requestId' = ${requestId} AND ${remote}
      ORDER BY ("payload" ->> 'gpuCostUsd' IS NOT NULL) DESC, "createdAt" DESC, id DESC
      LIMIT 1
    ` : [];
    const cost = costPayload.safeParse(rows[0]?.payload).data;
    const usd = cost?.gpuCostUsd ?? null;
    const status = usd === null ? emptyStatus : cost?.gpuCount === 0 ? "no_gpu" : "estimated";

    return {
      status, usd, modalJobId, batch,
      gpuType: cost?.gpuType ?? null, gpuCount: cost?.gpuCount ?? null, seconds: cost?.gpuExecutionSeconds ?? null,
      rateUsdPerSecond: cost?.gpuRateUsdPerSecond ?? null, rateVersion: cost?.gpuRateVersion ?? null,
    };
  } catch (error) {
    logSafeError("history.gpu_cost_read_failed", error, { requestId });
    return snapshotIsModal ? {
      status: emptyStatus, usd: null, gpuType: null, gpuCount: null, seconds: null,
      rateUsdPerSecond: null, rateVersion: null, modalJobId: null, batch: null,
    } : null;
  }
}
