import { enqueueGenerationTx } from "@/server/job-queue/handlers/generation-registration";
import { lockQueueTransaction, withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { inQueueDomainTransaction } from "@/server/job-queue/job-queue-domain-transaction";
import { generationOutputUrl, generationOutputAssetSelect, generationOutputDuration } from "@/server/history/generation-output-availability";
import { snapshotRequest } from '@/server/generation-request/request-snapshot';
import type { CinemaSnapshot } from "@/shared/cinema/cinema-contract";
import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { VideoGenerationFormValues } from "@/features/video-generation/model/video-generation-schema";
import type {
  VideoGenerationResponse,
  VideoGenerationStatus,
} from "@/features/video-generation/model/video-generation-types";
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
import type { GeneratedMediaArtifact } from "@/server/media-assets/generated-media-artifact";
import { isCleanupClient, linkStorageCleanupToAsset } from "@/server/media-assets/media-cleanup-repository";
import { assetProjectMembershipsForCreate } from "@/server/media-assets/asset-project-placement";

export async function createVideoGenerationRecord(
  requestId: string,
  payload: VideoGenerationFormValues,
  ownerEmail: string,
  apiKeyId: string | null = null,
  graphNodeId: string | null = null,
  requestSnapshot?: Record<string, Prisma.InputJsonValue | null>,
  inputAssetRefs?: readonly GenerationInputAssetRef[],
  cinema?: CinemaSnapshot,
  transaction?: Prisma.TransactionClient,
  outputProjectIds?: string[],
) {
  const requestParams: Prisma.InputJsonValue = requestSnapshot ?? {
    dynamicParams: payload.dynamicParams ? JSON.parse(JSON.stringify(payload.dynamicParams)) : undefined,
    model: payload.model,
    prompt: payload.prompt,
    ...(payload.inputPrompt !== undefined ? { inputPrompt: payload.inputPrompt } : {}),
    ...(payload.promptPreset ? { promptPreset: JSON.parse(JSON.stringify(payload.promptPreset)) } : {}),
    ...(payload.promptPresetState ? { promptPresetState: JSON.parse(JSON.stringify(payload.promptPresetState)) } : {}),
    initImage: payload.initImage || null,
    aspectRatio: payload.aspectRatio,
    resolution: payload.resolution,
    durationSec: payload.durationSec,
    fps: payload.fps,
    steps: payload.steps,
    guidanceScale: payload.guidanceScale,
    ...(payload.seed != null ? { seed: payload.seed } : {}),
  };

  const refs = inputAssetRefs ?? inputAssetRefsFromSnapshot("video", requestParams);
  const persistedRequest = await snapshotRequest("video", { ...(requestParams as Record<string, unknown>), ...(cinema ? { cinema } : {}) }, {
    inputAssets: inputAssetRefs,
  });
  const data = {
    requestId,
    ownerEmail,
    apiKeyId,
    graphNodeId,
    prompt: payload.prompt ?? "",
    requestParams: persistedRequest,
    ...(outputProjectIds?.length ? { outputProjectIds } : {}),
    historyMetadata: historyMetadataFromRequest(persistedRequest) ?? undefined,
    modelKey: payload.model,
    status: "pending" as const,
    progress: 0,
  };
  const create = async (tx: Prisma.TransactionClient) => {
    await lockQueueTransaction(tx);
    const record = await tx.videoGeneration.create({ data });
    await linkGenerationInputAssets(tx, {
      requestId,
      generationType: "video",
      ownerEmail,
      refs,
    });
    await enqueueGenerationTx(tx, "video", record);
    return record;
  };
  return transaction ? create(transaction) : withQueueTransaction(create);
}

export async function saveVideoGenerationResult(
  generationId: string,
  status: VideoGenerationStatus,
  progress: number,
  result?: VideoGenerationResponse["result"],
  errorMessage?: string,
  lease?: GenerationLease,
  artifacts?: GeneratedMediaArtifact[],
  transaction?: Prisma.TransactionClient,
) {
  if (artifacts?.length) {
    await inQueueDomainTransaction(transaction, async (tx) => {
      const updated = lease
        ? await tx.videoGeneration.updateMany({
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
          })
        : await tx.videoGeneration.updateMany({
            where: { id: generationId },
            data: { status, progress, errorMessage: errorMessage ?? null },
          });
      if (updated.count !== 1) {
        if (lease) throw new GenerationLeaseLostError("video", generationId);
        throw new Error("GENERATION_STATE_CONFLICT");
      }
      const generation = await tx.videoGeneration.findUnique({
        where: { id: generationId },
        select: { ownerEmail: true, requestId: true, outputProjectIds: true },
      });
      if (!generation?.ownerEmail) throw new Error("GENERATION_OWNER_REQUIRED");
      const projectMemberships = await assetProjectMembershipsForCreate(tx, generation.ownerEmail, generation.outputProjectIds);
      await tx.videoGenerationVideo.deleteMany({ where: { generationId } });
      for (const artifact of artifacts) {
        const asset = await tx.mediaAsset.create({
          data: {
            ownerEmail: generation.ownerEmail,
            ...(projectMemberships ? { projectMemberships } : {}),
            type: "video",
            origin: "generation",
            storageProvider: artifact.storageProvider,
            storageObjectId: artifact.storageObjectId,
            storageUrl: artifact.storageUrl,
            mimeType: artifact.mimeType,
            bytes: BigInt(artifact.bytes),
            width: artifact.width,
            height: artifact.height,
            durationMs: artifact.durationMs,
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
        await tx.videoGenerationVideo.create({
          data: {
            generationId,
            assetId: asset.id,
            url: artifact.storageUrl,
            width: artifact.width,
            height: artifact.height,
            durationSec: artifact.durationMs === null ? null : Math.round(artifact.durationMs / 1_000),
          },
        });
      }
    });
    return;
  }
  if (lease) {
    await inQueueDomainTransaction(transaction, async (tx) => {
      const updated = await tx.videoGeneration.updateMany({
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
        throw new GenerationLeaseLostError("video", generationId);
      }
      if (result?.videos?.length) {
        await tx.videoGenerationVideo.deleteMany({ where: { generationId } });
        await tx.videoGenerationVideo.createMany({
          data: result.videos.map((video) => ({
            generationId,
            url: video.url,
            width: video.width ?? null,
            height: video.height ?? null,
            durationSec: video.durationSec ?? null,
          })),
        });
      }
    });
    return;
  }

  const db = transaction ?? prisma;
  const operations: Prisma.PrismaPromise<unknown>[] = [
    db.videoGeneration.update({
      where: { id: generationId },
      data: {
        status,
        progress,
        errorMessage: errorMessage ?? null,
      },
    }),
  ];

  if (result?.videos?.length) {
    operations.push(
      db.videoGenerationVideo.deleteMany({
        where: { generationId },
      }),
    );
    operations.push(
      db.videoGenerationVideo.createMany({
        data: result.videos.map((video) => ({
          generationId,
          url: video.url,
          width: video.width ?? null,
          height: video.height ?? null,
          durationSec: video.durationSec ?? null,
        })),
      }),
    );
  }

  if (transaction) await Promise.all(operations);
  else await prisma.$transaction(operations);
}

export async function updateVideoGenerationStatus(
  generationId: string,
  status: VideoGenerationStatus,
  progress: number,
  errorMessage?: string,
  lease?: GenerationLease,
) {
  if (lease) {
    const updated = await prisma.videoGeneration.updateMany({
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
      throw new GenerationLeaseLostError("video", generationId);
    }
    return prisma.videoGeneration.findUnique({ where: { id: generationId } });
  }
  return prisma.videoGeneration.update({
    where: { id: generationId },
    data: {
      status,
      progress,
      errorMessage: errorMessage ?? null,
    },
  });
}

export async function getVideoGenerationByRequestId(
  requestId: string,
  ownerEmail: string,
  apiKeyId?: string | null,
) {
  const record = await prisma.videoGeneration.findFirst({
    where: { requestId, ownerEmail, ...(apiKeyId ? { apiKeyId } : {}) },
    include: {
      videos: {
        include: { asset: { select: generationOutputAssetSelect } },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  return record ? { ...record, videos: record.videos.map((output) => ({ ...output, url: generationOutputUrl(output) ?? "", durationSec: generationOutputDuration(output) })) } : null;
}
