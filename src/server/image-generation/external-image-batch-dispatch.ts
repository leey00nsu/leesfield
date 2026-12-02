import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { AudioGenerationFormValues } from "@/features/audio-generation/model/audio-generation-schema";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import type { VideoGenerationFormValues } from "@/features/video-generation/model/video-generation-schema";
import { hasPlatformPermission, parseApiKeyPermissions } from "@/shared/api/platform-permissions";
import { createAudioGenerationRecord } from "@/server/audio-generation/audio-generation-repository";
import { beginSubmission, hashSubmissionPayload } from "@/server/generation-admission/submission-ledger";
import { inputAssetRefsFromSnapshot } from "@/server/generation-request/generation-input-assets";
import { queueDatabaseNow, withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { markQueueWorkTx } from "@/server/job-queue/job-queue-wakeup";
import { AssetOrganizationNotFoundError } from "@/server/media-assets/media-asset-errors";
import { logSafeError } from "@/server/observability/request-observability";
import {
  applyUploadedGenerationInputAssets, InputMediaStorageError, uploadGenerationInputAssets, type InputMediaUpload,
} from "@/server/shared/input-media-uploader";
import { createVideoGenerationRecord } from "@/server/video-generation/video-generation-repository";
import { insertImageGenerationRecordTx, prepareImageGenerationRecord } from "./image-generation-repository";
import { dispatchModalImageBatchTx } from "./external-image-batch-native-dispatch";

const INPUT_PREPARATION_LEASE_MS = 120_000;
let preparingInput = false;

async function dispatchNextBatchItem() {
  return withQueueTransaction(async tx => {
    if ((await tx.queueRuntime.findUnique({ where: { id: 1 }, select: { mode: true } }))?.mode !== "shared") return false;
    const now = await queueDatabaseNow(tx);
    const batch = await tx.externalImageBatch.findFirst({
      where: { nextDispatchAt: { lte: now }, items: { some: { attempts: { some: { state: "waiting" } } } } },
      orderBy: [{ nextDispatchAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      include: {
        items: { where: { attempts: { some: { state: "waiting" } } }, orderBy: { position: "asc" }, take: 1,
          include: { attempts: { where: { state: "waiting" }, orderBy: { ordinal: "asc" }, take: 1 } } },
      },
    });
    if (!batch) return false;
    const nativeItems = batch.modalConfig ? await tx.externalImageBatchItem.findMany({
      where: { batchId: batch.id, attempts: { some: { state: "waiting" } } },
      orderBy: { position: "asc" },
      include: { attempts: { where: { state: "waiting" }, orderBy: { ordinal: "asc" }, take: 1 } },
    }) : undefined;
    const item = nativeItems?.find(candidate => candidate.pendingInputFiles) ?? batch.items[0]!;
    const attempt = item.attempts[0]!;
    const fail = async (errorCode: string) => {
      await tx.externalImageBatchAttempt.update({ where: { id: attempt.id }, data: { state: "failed", errorCode } });
      await tx.externalImageBatch.update({ where: { id: batch.id }, data: { nextDispatchAt: now } });
      return true;
    };
    const key = await tx.apiKey.findFirst({ where: { id: batch.apiKeyId, ownerEmail: batch.ownerEmail, status: "active" }, select: { permissions: true } });
    const permissions = parseApiKeyPermissions(key?.permissions);
    if (!key || !hasPlatformPermission(permissions, "generations:create"))
      return fail("IMAGE_BATCH_API_KEY_UNAVAILABLE");
    if (batch.projectIds.length && !hasPlatformPermission(permissions, "assets:update"))
      return fail("PLATFORM_PERMISSION_REQUIRED");

    if (item.pendingInputFiles) {
      if (item.inputPreparationUntil && item.inputPreparationUntil > now) {
        await tx.externalImageBatch.update({ where: { id: batch.id }, data: { nextDispatchAt: item.inputPreparationUntil } });
        return true;
      }
      const leaseTime = preparingInput ? 2_000 : INPUT_PREPARATION_LEASE_MS;
      const nextDispatchAt = new Date(now.getTime() + leaseTime);
      await tx.externalImageBatch.update({ where: { id: batch.id }, data: { nextDispatchAt } });
      if (preparingInput) return true;
      const token = randomUUID();
      await tx.externalImageBatchItem.update({
        where: { id: item.id }, data: { inputPreparationToken: token, inputPreparationUntil: nextDispatchAt },
      });
      return {
        batchId: batch.id, itemId: item.id, attemptId: attempt.id, requestId: attempt.requestId,
        ownerEmail: batch.ownerEmail, token, mediaType: batch.mediaType,
        input: item.payload as Prisma.InputJsonObject,
        files: item.pendingInputFiles as unknown as InputMediaUpload[],
      };
    }
    if (nativeItems) return dispatchModalImageBatchTx(tx, batch, nativeItems, now);
    const refs = inputAssetRefsFromSnapshot(batch.mediaType, item.payload);
    if (refs.length) {
      const assetIds = [...new Set(refs.map(ref => ref.assetId))];
      const available = await tx.mediaAsset.count({
        where: { id: { in: assetIds }, ownerEmail: batch.ownerEmail, status: "completed" },
      });
      if (available !== assetIds.length) return fail("INPUT_MEDIA_INVALID");
    }
    const image = batch.mediaType === "image"
      ? await prepareImageGenerationRecord(item.payload as ImageGenerationFormValues, batch.ownerEmail, batch.apiKeyId,
        null, undefined, refs, undefined, batch.projectIds).catch(error => {
        if (error instanceof Error && error.message === "MODEL_NOT_FOUND") return null;
        throw error;
      })
      : undefined;
    if (image === null) return fail("MODEL_NOT_FOUND");
    const admission = await beginSubmission({
      requestId: attempt.requestId, ownerEmail: batch.ownerEmail, apiKeyId: batch.apiKeyId,
      idempotencyKey: null, providerKey: batch.modelKey, modelKey: batch.modelKey, modelType: batch.mediaType,
      payloadHash: hashSubmissionPayload(item.payload), projectIds: batch.projectIds, now,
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
    if (image) {
      await insertImageGenerationRecordTx(tx, admission.requestId, image);
    } else if (batch.mediaType === "video") {
      await createVideoGenerationRecord(admission.requestId, item.payload as VideoGenerationFormValues,
        batch.ownerEmail, batch.apiKeyId, null, undefined, refs, undefined, tx, batch.projectIds);
    } else {
      await createAudioGenerationRecord(admission.requestId, item.payload as AudioGenerationFormValues,
        batch.ownerEmail, batch.apiKeyId, null, undefined, refs, tx, batch.projectIds);
    }
    await tx.generationSubmission.update({ where: { requestId: admission.requestId }, data: { state: "submitted" } });
    await tx.externalImageBatchAttempt.update({ where: { id: attempt.id }, data: { state: "submitted" } });
    await tx.externalImageBatch.update({ where: { id: batch.id }, data: { nextDispatchAt: now } });
    return true;
  }, { timeout: 20_000 });
}

type InputPreparation = Exclude<Awaited<ReturnType<typeof dispatchNextBatchItem>>, boolean>;

async function prepareInputFiles(work: InputPreparation) {
  const renew = setInterval(() => {
    void withQueueTransaction(async tx => {
      const now = await queueDatabaseNow(tx);
      await tx.externalImageBatchItem.updateMany({
        where: { id: work.itemId, inputPreparationToken: work.token },
        data: { inputPreparationUntil: new Date(now.getTime() + INPUT_PREPARATION_LEASE_MS) },
      });
    }).catch(error => logSafeError("generation.batch_input_lease_failed", error, { kind: work.mediaType, phase: "queue.pump" }));
  }, INPUT_PREPARATION_LEASE_MS / 4);
  renew.unref();
  try {
    let data: Prisma.ExternalImageBatchItemUpdateManyMutationInput = { inputPreparationToken: null, inputPreparationUntil: null };
    let errorCode: string | undefined;
    try {
      const uploaded = await uploadGenerationInputAssets(work.requestId, work.ownerEmail, work.files);
      data = {
        ...data, pendingInputFiles: Prisma.DbNull,
        payload: { ...applyUploadedGenerationInputAssets(work.input, uploaded), inputAssets: uploaded.map(file => file.ref) },
      };
    } catch (error) {
      errorCode = error instanceof InputMediaStorageError ? error.code : "IMAGE_BATCH_DISPATCH_FAILED";
      if (!(error instanceof InputMediaStorageError))
        logSafeError("generation.batch_input_preparation_failed", error, { kind: work.mediaType, phase: "queue.pump" });
    }
    await withQueueTransaction(async tx => {
      const updated = await tx.externalImageBatchItem.updateMany({ where: { id: work.itemId, inputPreparationToken: work.token }, data });
      if (updated.count !== 1) return;
      if (errorCode) {
        await tx.externalImageBatchAttempt.update({ where: { id: work.attemptId }, data: { state: "failed", errorCode } });
      }
      await tx.externalImageBatch.update({ where: { id: work.batchId }, data: { nextDispatchAt: await queueDatabaseNow(tx) } });
      markQueueWorkTx(tx);
    });
  } finally {
    clearInterval(renew);
  }
}

export async function dispatchExternalImageBatches() {
  try {
    for (let index = 0; index < 8; index++) {
      const result = await dispatchNextBatchItem();
      if (!result) break;
      if (result !== true) {
        preparingInput = true;
        void prepareInputFiles(result)
          .catch(error => logSafeError("generation.batch_input_preparation_failed", error, { kind: result.mediaType, phase: "queue.pump" }))
          .finally(() => { preparingInput = false; });
      }
    }
  } catch (error) {
    logSafeError("generation.image_batch_dispatch_failed", error, { kind: "image", phase: "queue.pump" });
  }
}
