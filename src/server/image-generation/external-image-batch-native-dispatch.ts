import { randomUUID } from "node:crypto";
import type { ExternalImageBatch, ExternalImageBatchAttempt, ExternalImageBatchItem, Prisma } from "@prisma/client";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import { modalConfigSchema } from "@/shared/model-catalog/modal-comfyui-contract";
import { beginSubmission, hashSubmissionPayload, submissionScope } from "@/server/generation-admission/submission-ledger";
import { inputAssetRefsFromSnapshot, linkGenerationInputAssets } from "@/server/generation-request/generation-input-assets";
import { enqueueQueueJobTx, queueScopeDigest } from "@/server/job-queue/job-queue-registration";
import { MODAL_IMAGE_BATCH_JOB_PREFIX } from "@/server/job-queue/modal-image-batch-job";
import { AssetOrganizationNotFoundError } from "@/server/media-assets/media-asset-errors";
import { prepareImageGenerationRecord } from "./image-generation-repository";

export async function dispatchModalImageBatchTx(
  tx: Prisma.TransactionClient,
  batch: ExternalImageBatch,
  items: (ExternalImageBatchItem & { attempts: ExternalImageBatchAttempt[] })[],
  now: Date,
) {
  const first = items[0]!;
  const firstAttempt = first.attempts[0]!;
  const refs = items.map(item => inputAssetRefsFromSnapshot("image", item.payload));
  const assetIds = [...new Set(refs.flat().map(ref => ref.assetId))];
  const fail = async (errorCode: string) => {
    await tx.externalImageBatchAttempt.updateMany({
      where: { id: { in: items.map(item => item.attempts[0]!.id) } },
      data: { state: "failed", errorCode },
    });
    return true;
  };
  const config = modalConfigSchema.safeParse(batch.modalConfig);
  if (!config.success || !config.data.workflow.batch) return fail("MODAL_BATCH_NOT_CONFIGURED");
  if (assetIds.length && await tx.mediaAsset.count({
    where: { id: { in: assetIds }, ownerEmail: batch.ownerEmail, status: "completed" },
  }) !== assetIds.length) {
    // The regular dispatcher performs this check per item. Keep unaffected
    // items eligible for a later native dispatch.
    const assets = new Set((await tx.mediaAsset.findMany({
      where: { id: { in: assetIds }, ownerEmail: batch.ownerEmail, status: "completed" },
      select: { id: true },
    })).map(asset => asset.id));
    await tx.externalImageBatchAttempt.updateMany({
      where: { id: { in: items.filter((_, index) => refs[index]!.some(ref => !assets.has(ref.assetId)))
        .map(item => item.attempts[0]!.id) } },
      data: { state: "failed", errorCode: "INPUT_MEDIA_INVALID" },
    });
    return true;
  }
  const admission = await beginSubmission({
    requestId: firstAttempt.requestId, ownerEmail: batch.ownerEmail, apiKeyId: batch.apiKeyId,
    idempotencyKey: null, providerKey: batch.modelKey, modelKey: batch.modelKey, modelType: "image",
    payloadHash: hashSubmissionPayload(first.payload), projectIds: batch.projectIds, now,
  }, tx).catch(error => {
    if (error instanceof AssetOrganizationNotFoundError) return { kind: "project-not-found" as const };
    throw error;
  });
  if (admission.kind === "project-not-found") return fail("ASSET_ORGANIZATION_NOT_FOUND");
  if (admission.kind === "model-unavailable") return fail("MODEL_NOT_FOUND");
  if (admission.kind === "rejected") {
    await tx.externalImageBatch.update({ where: { id: batch.id }, data: { nextDispatchAt: new Date(now.getTime() + 2_000) } });
    return true;
  }
  if (admission.kind !== "created") throw new Error("IMAGE_BATCH_ADMISSION_INCONSISTENT");

  const id = randomUUID();
  const prepared = await Promise.all(items.map((item, index) => prepareImageGenerationRecord(
    item.payload as ImageGenerationFormValues, batch.ownerEmail, batch.apiKeyId,
    null, undefined, refs[index], undefined, batch.projectIds, config.data,
  )));
  await tx.imageGenerationBatch.create({ data: { id, ownerEmail: batch.ownerEmail } });
  await tx.modalImageBatchDispatch.create({ data: { id, batchId: batch.id, idempotencyKey: "leesfield-batch-" + id } });
  await tx.imageGeneration.createMany({
    data: items.map((item, index) => ({
      ...prepared[index]!.data, requestId: item.attempts[0]!.requestId, batchId: id, batchIndex: index,
    })),
  });
  for (const [index, item] of items.entries()) {
    if (refs[index]!.length) await linkGenerationInputAssets(tx, {
      requestId: item.attempts[0]!.requestId, generationType: "image", ownerEmail: batch.ownerEmail, refs: refs[index]!,
    });
  }
  const leader = await tx.imageGeneration.findUniqueOrThrow({ where: { requestId: firstAttempt.requestId } });
  await enqueueQueueJobTx(tx, {
    kind: "generate_image",
    source: { type: "image_generation", id: leader.id },
    snapshotRef: MODAL_IMAGE_BATCH_JOB_PREFIX + id,
    ownerScopeDigest: queueScopeDigest(batch.ownerEmail),
    resources: [{ type: "model", key: "model:image:" + batch.modelKey, modelType: "image", modelKey: batch.modelKey }],
  });
  await tx.generationSubmission.update({ where: { requestId: firstAttempt.requestId }, data: { state: "submitted" } });
  if (items.length > 1) await tx.generationSubmission.createMany({
    data: items.slice(1).map(item => ({
      requestId: item.attempts[0]!.requestId, ownerEmail: batch.ownerEmail, apiKeyId: batch.apiKeyId,
      scope: submissionScope(batch.ownerEmail, batch.apiKeyId), providerKey: batch.modelKey,
      payloadHash: hashSubmissionPayload(item.payload), state: "submitted", expiresAt: now,
    })),
  });
  await tx.externalImageBatchAttempt.updateMany({
    where: { id: { in: items.map(item => item.attempts[0]!.id) } },
    data: { state: "submitted", modalDispatchId: id },
  });
  await tx.externalImageBatch.update({ where: { id: batch.id }, data: { nextDispatchAt: now } });
  return true;
}
