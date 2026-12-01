import { randomUUID } from "node:crypto";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import type { ImageGenerationBatchResponse } from "@/features/image-generation/model/image-generation-types";
import type { CinemaSnapshot } from "@/shared/cinema/cinema-contract";
import { prisma } from "@/server/db/prisma";
import { hashIdempotencyKey, hashSubmissionPayload, submissionScope } from "@/server/generation-admission/submission-ledger";
import { startGenerationWorker } from "@/server/generation-worker/generation-worker";
import { withQueueTransaction, queueDatabaseNow } from "@/server/job-queue/job-queue-transaction";
import { prepareImageGenerationInput } from "./image-generation-submission";
import { insertImageGenerationRecordTx, prepareImageGenerationRecord } from "./image-generation-repository";
import { getImageGenerationBatch } from "./image-generation-store";

export async function findRegisteredImageBatch(ownerEmail: string, key: string, payload: unknown) {
  const scope = submissionScope(ownerEmail);
  const receipt = await prisma.generationSubmission.findUnique({
    where: { scope_idempotencyHash: { scope, idempotencyHash: hashIdempotencyKey(scope, key) } },
    select: { requestId: true, state: true, payloadHash: true },
  });
  if (receipt?.state !== "submitted") return null;
  if (receipt.payloadHash !== hashSubmissionPayload(payload)) return { kind: "conflict" as const };
  const batch = await getImageGenerationBatch(receipt.requestId, ownerEmail);
  return batch ? { kind: "reuse" as const, batch } : null;
}

export async function registerImageGenerationBatch(input: {
  batchId: string;
  ownerEmail: string;
  repetitions: number;
  payload: ImageGenerationFormValues;
  cinema?: CinemaSnapshot;
}): Promise<ImageGenerationBatchResponse> {
  const { batchId, ownerEmail, repetitions, payload, cinema } = input;
  const { recordPayload, uploaded } = await prepareImageGenerationInput(batchId, ownerEmail, payload);
  const prepared = await prepareImageGenerationRecord(recordPayload, ownerEmail, null, null, undefined,
    uploaded.length ? uploaded.map(({ ref }) => ref) : undefined, cinema);

  startGenerationWorker();
  return withQueueTransaction(async (tx) => {
    const now = await queueDatabaseNow(tx);
    const finalized = await tx.generationSubmission.updateMany({
      where: { requestId: batchId, ownerEmail, state: "preparing", expiresAt: { gt: now } },
      data: { state: "submitted" },
    });
    if (finalized.count !== 1) throw new Error("IMAGE_BATCH_ADMISSION_EXPIRED");
    await tx.imageGenerationBatch.create({ data: { id: batchId, ownerEmail } });
    const items: ImageGenerationBatchResponse["items"] = [];
    for (let batchIndex = 0; batchIndex < repetitions; batchIndex++) {
      const record = await insertImageGenerationRecordTx(tx, randomUUID(), prepared, { batchId, batchIndex });
      items.push({
        requestId: record.requestId, status: record.status, progress: record.progress,
        createdAt: record.createdAt.toISOString(), finishedAt: null,
      });
    }
    return { batchId, items };
  }, { timeout: 20_000 });
}
