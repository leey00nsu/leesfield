import { enqueueGenerationTx } from "@/server/job-queue/handlers/generation-registration";
import { lockQueueTransaction, withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { inQueueDomainTransaction } from "@/server/job-queue/job-queue-domain-transaction";
import { generationOutputUrl, generationOutputAssetSelect } from "@/server/history/generation-output-availability";
import { snapshotRequest } from '@/server/generation-request/request-snapshot';
import type { CinemaSnapshot } from "@/shared/cinema/cinema-contract";
import type { ModalConfig } from "@/shared/model-catalog/modal-comfyui-contract";
import type { GeneratedMediaArtifact } from "@/server/media-assets/generated-media-artifact";
import { parseImageVariants } from "@/shared/media-assets/image-variants";
import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import type {
  ImageGenerationResponse,
  ImageGenerationStatus,
} from "@/features/image-generation/model/image-generation-types";
import {
  GenerationLeaseLostError,
  type GenerationLease,
} from "@/server/generation-worker/execution-lease";
import {
  inputAssetRefsFromSnapshot,
  linkGenerationInputAssets,
  type GenerationInputAssetRef,
} from "@/server/generation-request/generation-input-assets";
import { historyMetadataFromRequest } from "@/server/history/lib/history-metadata";
import { isCleanupClient, linkStorageCleanupToAsset } from "@/server/media-assets/media-cleanup-repository";
import { assetProjectMembershipsForCreate } from "@/server/media-assets/asset-project-placement";

export async function prepareImageGenerationRecord(
  payload: ImageGenerationFormValues,
  ownerEmail: string,
  apiKeyId: string | null = null,
  graphNodeId: string | null = null,
  requestSnapshot?: Record<string, Prisma.InputJsonValue | null>,
  inputAssetRefs?: readonly GenerationInputAssetRef[],
  cinema?: CinemaSnapshot,
  outputProjectIds?: string[],
  modalBatchConfig?: ModalConfig,
) {
  const requestParams: Prisma.InputJsonValue = requestSnapshot ?? {
    dynamicParams: payload.dynamicParams ? JSON.parse(JSON.stringify(payload.dynamicParams)) : undefined,
    model: payload.model,
    prompt: payload.prompt,
    ...(payload.inputPrompt !== undefined ? { inputPrompt: payload.inputPrompt } : {}),
    ...(payload.promptPreset ? { promptPreset: JSON.parse(JSON.stringify(payload.promptPreset)) } : {}),
    ...(payload.promptPresetState ? { promptPresetState: JSON.parse(JSON.stringify(payload.promptPresetState)) } : {}),
    width: payload.width,
    height: payload.height,
    steps: payload.steps,
    modeChoice: payload.modeChoice ?? null,
    guidanceScale: payload.guidanceScale ?? null,
    promptUpsampling: payload.promptUpsampling ?? null,
    ...(payload.seed != null ? { seed: payload.seed } : {}),
    imageCount: payload.imageCount,
    initImagesCount: payload.initImages?.length ?? 0,
    initImages: payload.initImages ?? [],
  };

  const refs = inputAssetRefs ?? inputAssetRefsFromSnapshot("image", requestParams);
  const persistedRequest = await snapshotRequest("image", { ...(requestParams as Record<string, unknown>), ...(cinema ? { cinema } : {}) }, {
    inputAssets: inputAssetRefs,
    modalBatchConfig,
  });
  const data = {
    ownerEmail,
    apiKeyId,
    graphNodeId,
    prompt: payload.prompt ?? "",
    requestParams: persistedRequest,
    ...(outputProjectIds?.length ? { outputProjectIds } : {}),
    historyMetadata: historyMetadataFromRequest(persistedRequest) ?? undefined,
    modelKey: payload.model,
    aspectRatio: typeof payload.width === "number" && typeof payload.height === "number" ? `${payload.width}x${payload.height}` : null,
    imageCount: payload.imageCount ?? null,
    steps: payload.steps ?? null,
    seed: payload.seed || null,
    status: "pending" as const,
    progress: 0,
  };
  return { data, refs };
}

export async function insertImageGenerationRecordTx(
  tx: Prisma.TransactionClient,
  requestId: string,
  prepared: Awaited<ReturnType<typeof prepareImageGenerationRecord>>,
  batch?: { batchId: string; batchIndex: number },
) {
  const record = await tx.imageGeneration.create({ data: { ...prepared.data, ...batch, requestId } });
  await linkGenerationInputAssets(tx, {
    requestId,
    generationType: "image",
    ownerEmail: prepared.data.ownerEmail,
    refs: prepared.refs,
  });
  await enqueueGenerationTx(tx, "image", record);
  return record;
}

export async function createImageGenerationRecord(
  requestId: string,
  payload: ImageGenerationFormValues,
  ownerEmail: string,
  apiKeyId: string | null = null,
  graphNodeId: string | null = null,
  requestSnapshot?: Record<string, Prisma.InputJsonValue | null>,
  inputAssetRefs?: readonly GenerationInputAssetRef[],
  cinema?: CinemaSnapshot,
  transaction?: Prisma.TransactionClient,
  outputProjectIds?: string[],
) {
  const prepared = await prepareImageGenerationRecord(payload, ownerEmail, apiKeyId, graphNodeId,
    requestSnapshot, inputAssetRefs, cinema, outputProjectIds);
  const create = async (tx: Prisma.TransactionClient) => {
    await lockQueueTransaction(tx);
    return insertImageGenerationRecordTx(tx, requestId, prepared);
  };
  return transaction ? create(transaction) : withQueueTransaction(create);
}

export async function saveImageGenerationResult(
  generationId: string,
  status: ImageGenerationStatus,
  progress: number,
  result?: ImageGenerationResponse["result"],
  errorMessage?: string,
  artifacts?: GeneratedMediaArtifact[],
  lease?: GenerationLease,
  transaction?: Prisma.TransactionClient,
) {
  if (lease) {
    await inQueueDomainTransaction(transaction, async (tx) => {
      const updated = await tx.imageGeneration.updateMany({
        where: {
          id: generationId,
          status: { in: ["processing", "uploading"] },
          cancelRequestedAt: null,
          executionLeaseToken: lease.token,
          executionLeaseVersion: lease.version,
          ...(transaction ? {} : { executionLeaseUntil: { gt: new Date() } }),
        },
        data: {
          status,
          progress,
          errorMessage: errorMessage ?? null,
          executionLeaseToken: null,
          executionLeaseUntil: null,
        },
      });
      if (updated.count !== 1) {
        throw new GenerationLeaseLostError("image", generationId);
      }
      const generation = await tx.imageGeneration.findUnique({
        where: { id: generationId },
        select: { ownerEmail: true, requestId: true, outputProjectIds: true },
      });
      if (!generation?.ownerEmail) throw new Error("GENERATION_OWNER_REQUIRED");
      const projectMemberships = await assetProjectMembershipsForCreate(tx, generation.ownerEmail, generation.outputProjectIds);
      await tx.imageGenerationImage.deleteMany({ where: { generationId } });
      if (artifacts?.length) {
        for (const artifact of artifacts) {
          const asset = await tx.mediaAsset.create({
            data: {
              ownerEmail: generation.ownerEmail,
              ...(projectMemberships ? { projectMemberships } : {}),
              type: "image",
              origin: "generation",
              storageProvider: artifact.storageProvider,
              storageObjectId: artifact.storageObjectId,
              storageUrl: artifact.storageUrl,
              mimeType: artifact.mimeType,
              bytes: BigInt(artifact.bytes),
              width: artifact.width,
              height: artifact.height,
              imageVariants: parseImageVariants(artifact.imageVariants) ?? undefined,
            },
            select: { id: true },
          });
          if (isCleanupClient(tx)) {
            await linkStorageCleanupToAsset(tx, {
              ownerEmail: generation.ownerEmail,
              requestId: generation.requestId,
              storageProvider: artifact.storageProvider,
              storageObjectId: artifact.storageObjectId,
              storageUrl: artifact.storageUrl,
              reason: "generation_output",
              assetId: asset.id,
            });
          }
          await tx.imageGenerationImage.create({
            data: {
              generationId,
              assetId: asset.id,
              url: artifact.storageUrl,
              width: artifact.width,
              height: artifact.height,
            },
          });
        }
      } else if (result?.images?.length) {
        await tx.imageGenerationImage.createMany({
          data: result.images.map((image) => ({
            generationId,
            url: image.url,
            width: image.width ?? null,
            height: image.height ?? null,
          })),
        });
      }
    });
    return;
  }

  if (artifacts?.length) {
    await inQueueDomainTransaction(transaction, async tx => {
      const generation = await tx.imageGeneration.update({where: {id: generationId}, data: {status, progress, errorMessage: errorMessage ?? null}, select: {ownerEmail: true, requestId: true, outputProjectIds: true}});
      if (!generation.ownerEmail) throw new Error("GENERATION_OWNER_REQUIRED");
      const projectMemberships = await assetProjectMembershipsForCreate(tx, generation.ownerEmail, generation.outputProjectIds);
      await tx.imageGenerationImage.deleteMany({where: {generationId}});
      for (const artifact of artifacts) {
        const asset = await tx.mediaAsset.create({
          data: {
            ownerEmail: generation.ownerEmail, type: "image", origin: "generation",
            storageProvider: artifact.storageProvider, storageObjectId: artifact.storageObjectId,
            storageUrl: artifact.storageUrl, mimeType: artifact.mimeType, bytes: BigInt(artifact.bytes),
            width: artifact.width, height: artifact.height,
            imageVariants: parseImageVariants(artifact.imageVariants) ?? undefined,
            ...(projectMemberships ? { projectMemberships } : {}),
          },
          select: { id: true },
        });
        if (isCleanupClient(tx)) {
          await linkStorageCleanupToAsset(tx, {
            ownerEmail: generation.ownerEmail,
            requestId: generation.requestId,
            storageProvider: artifact.storageProvider,
            storageObjectId: artifact.storageObjectId,
            storageUrl: artifact.storageUrl,
            reason: "generation_output",
            assetId: asset.id,
          });
        }
        await tx.imageGenerationImage.create({data: {generationId, assetId: asset.id, url: artifact.storageUrl, width: artifact.width, height: artifact.height}});
      }
    });
    return;
  }
  const db = transaction ?? prisma;
  const operations: Prisma.PrismaPromise<unknown>[] = [
    db.imageGeneration.update({
      where: { id: generationId },
      data: {
        status,
        progress,
        errorMessage: errorMessage ?? null,
      },
    }),
  ];

  if (result?.images?.length) {
    operations.push(
      db.imageGenerationImage.deleteMany({
        where: { generationId },
      })
    );
    operations.push(
      db.imageGenerationImage.createMany({
        data: result.images.map((image) => ({
          generationId,
          url: image.url,
          width: image.width ?? null,
          height: image.height ?? null,
        })),
      })
    );
  }

  if (transaction) await Promise.all(operations);
  else await prisma.$transaction(operations);
}

export async function updateImageGenerationStatus(
  generationId: string,
  status: ImageGenerationStatus,
  progress: number,
  errorMessage?: string,
  lease?: GenerationLease,
) {
  if (lease) {
    const updated = await prisma.imageGeneration.updateMany({
      where: {
        id: generationId,
        status: { in: ["processing", "uploading"] },
        cancelRequestedAt: null,
        executionLeaseToken: lease.token,
        executionLeaseVersion: lease.version,
        executionLeaseUntil: { gt: new Date() },
      },
      data: {
        status,
        progress,
        errorMessage: errorMessage ?? null,
        executionLeaseToken: null,
        executionLeaseUntil: null,
      },
    });
    if (updated.count !== 1) {
      throw new GenerationLeaseLostError("image", generationId);
    }
    return prisma.imageGeneration.findUnique({ where: { id: generationId } });
  }
  return prisma.imageGeneration.update({
    where: { id: generationId },
    data: {
      status,
      progress,
      errorMessage: errorMessage ?? null,
    },
  });
}

const imageGenerationOutputs = {
  images: {
    include: { asset: { select: generationOutputAssetSelect } },
    orderBy: { createdAt: "asc" },
  },
} satisfies Prisma.ImageGenerationInclude;

function resolveGenerationOutputUrls<T extends Prisma.ImageGenerationGetPayload<{ include: typeof imageGenerationOutputs }>>(record: T) {
  return { ...record, images: record.images.map((output) => ({ ...output, url: generationOutputUrl(output) ?? "" })) };
}

export async function getImageGenerationByRequestId(
  requestId: string,
  ownerEmail: string,
  apiKeyId?: string | null,
) {
  const record = await prisma.imageGeneration.findFirst({
    where: { requestId, ownerEmail, ...(apiKeyId ? { apiKeyId } : {}) },
    include: imageGenerationOutputs,
  });
  return record ? resolveGenerationOutputUrls(record) : null;
}

export async function getImageGenerationBatchRecords(batchId: string, ownerEmail: string) {
  const batch = await prisma.imageGenerationBatch.findUnique({
    where: { id: batchId, ownerEmail },
    select: { generations: { where: { ownerEmail }, include: imageGenerationOutputs, orderBy: { batchIndex: "asc" } } },
  });
  return batch?.generations.map(resolveGenerationOutputUrls) ?? null;
}
