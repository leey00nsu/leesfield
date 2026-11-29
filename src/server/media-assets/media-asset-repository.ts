import { parseImageVariants } from "@/shared/media-assets/image-variants";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";

import { prisma } from "@/server/db/prisma";
import { withQueueTransaction, lockQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { inQueueDomainTransaction } from "@/server/job-queue/job-queue-domain-transaction";
import { enqueueQueueJobTx, queueScopeDigest } from "@/server/job-queue/job-queue-registration";
import { requestQueueCancellationTx } from "@/server/job-queue/job-queue-recovery";
import { findAssetLibraryIds, usesAssetLibraryQuery } from "./asset-library-search";
import { lockOrganization } from "./asset-organization-repository";
import { assetProjectMembershipsForCreate, requireOwnedAssetProjects } from "./asset-project-placement";
import {
  countActiveMediaOperations,
  lockMediaOperationClaims,
  MEDIA_OPERATION_GLOBAL_LIMIT,
  MEDIA_OPERATION_LEASE_MS,
  MEDIA_OPERATION_WORKER_TYPES,
  mediaOperationLeaseWhere,
  recoverMediaOperationRows,
  MediaOperationLeaseLostError,
  type MediaOperationLease,
} from "@/server/media-operations/media-operation-lease";
import { findNodeDefinition, validateNodeConfig } from "@/shared/generation-graph/node-registry";
import { activeMediaOutputPorts } from "@/shared/generation-graph/media-output";
import { isUnavailableEditNodeKind } from "@/shared/generation-graph/node-availability";
import type {
  CreateMediaOperationInput,
  CreateMediaUploadInput,
  ListMediaAssetsInput,
  MediaType,
} from "@/shared/media-assets/media-asset-contract";

import {
  MediaAssetNotFoundError,
  MediaAssetInUseError,
  MediaOperationConflictError,
  MediaOperationNotFoundError,
  MediaQuotaExceededError,
  MediaUploadConflictError,
  MediaUploadExpiredError,
  MediaUploadNotFoundError,
} from "./media-asset-errors";
import type { InspectedMedia, StorageConfirmedFile, StoragePresignResult } from "./media-storage";
import type { GeneratedMediaArtifact } from "./generated-media-artifact";
import {
  completeStorageCleanup,
  linkStorageCleanupToAsset,
  queueExpiredUploadCleanup,
  queueStorageCleanup,
  type CleanupClient,
} from "./media-cleanup-repository";

const assetSelect = {
  classification: true,
  referenceId: true,
  displayVersion: true,
  description: true,
  managementStatus: true,
  displayName: true,
  originalFileName: true,
  folderId: true,
  projectMemberships: { select: { projectId: true }, orderBy: { projectId: "asc" as const } },
  starred: true,
  tagAssignments: { select: { tag: { select: { id: true, name: true, version: true } } }, orderBy: { tagId: "asc" as const } },
  id: true,
  version: true,
  ownerEmail: true,
  type: true,
  status: true,
  origin: true,
  storageProvider: true,
  storageObjectId: true,
  storageUrl: true,
  imageVariants: true,
  legacyUrl: true,
  mimeType: true,
  bytes: true,
  width: true,
  height: true,
  durationMs: true,
  sourceOperationId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.MediaAssetSelect;

const uploadSessionInclude = {
  asset: { select: assetSelect },
  operation: {
    select: {
      id: true,
      ownerEmail: true,
      graphNodeId: true,
      status: true,
      expectedOutputCount: true,
      type: true,
      configVersion: true,
    },
  },
} satisfies Prisma.MediaUploadSessionInclude;

const operationSelect = {
  id: true,
  ownerEmail: true,
  graphId: true,
  graphNodeId: true,
  type: true,
  configVersion: true,
  parameters: true,
  status: true,
  progress: true,
  expectedOutputCount: true,
  outputText: true,
  errorCode: true,
  errorMessage: true,
  createdAt: true,
  updatedAt: true,
  finishedAt: true,
  graphNode: { select: { id: true, graphId: true, kind: true, configVersion: true } },
  inputs: {
    orderBy: [{ portId: "asc" as const }, { sortOrder: "asc" as const }],
    select: {
      assetId: true,
      portId: true,
      sortOrder: true,
      asset: { select: { ownerEmail: true, type: true, status: true, mimeType: true } },
    },
  },
  outputs: {
    orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
    select: { id: true },
  },
  outputBindings: {
    orderBy: [{ portId: "asc" as const }, { sortOrder: "asc" as const }],
    select: { portId: true, sortOrder: true, assetId: true },
  },
} satisfies Prisma.MediaOperationSelect;

const operationWorkerSelect = {
  ...operationSelect,
  executionLeaseToken: true,
  executionLeaseUntil: true,
  executionLeaseVersion: true,
} satisfies Prisma.MediaOperationSelect;

export type MediaAssetRecord = Prisma.MediaAssetGetPayload<{ select: typeof assetSelect }>;
export type MediaUploadSessionRecord = Prisma.MediaUploadSessionGetPayload<{
  include: typeof uploadSessionInclude;
}>;
export type MediaOperationRecord = Prisma.MediaOperationGetPayload<{
  select: typeof operationSelect;
}>;
export type MediaOperationWorkerRecord = Prisma.MediaOperationGetPayload<{
  select: typeof operationWorkerSelect;
}>;

const activeOperationStatuses = ["pending", "processing", "uploading"] as const;

function hasCleanupClient(client: unknown): client is CleanupClient {
  return Boolean(client && typeof client === "object" && "mediaCleanupTask" in client);
}

async function getOwnerReservedBytes(ownerEmail: string) {
  const [assets, uploads] = await Promise.all([
    prisma.mediaAsset.aggregate({
      where: { ownerEmail, status: { in: ["completed", "deleting"] } },
      _sum: { bytes: true },
    }),
    prisma.mediaUploadSession.aggregate({
      where: { ownerEmail, status: { in: ["pending", "confirming"] } },
      _sum: { declaredBytes: true },
    }),
  ]);
  return (assets._sum.bytes ?? BigInt(0)) + (uploads._sum.declaredBytes ?? BigInt(0));
}

async function getOperation(ownerEmail: string, operationId: string) {
  const operation = await prisma.mediaOperation.findFirst({
    where: { id: operationId, ownerEmail },
    select: operationSelect,
  });
  if (!operation) throw new MediaOperationNotFoundError();
  return operation;
}

async function listNodeOperations(ownerEmail: string, graphId: string, graphNodeId: string, take = 20) {
  return prisma.mediaOperation.findMany({
    where: { ownerEmail, graphId, OR: [{ graphNodeId }, { type: { startsWith: "tool." }, parameters: { path: ["results"], array_contains: [{ nodeId: graphNodeId }] } }] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take,
    select: operationSelect,
  });
}

async function updateOperationProgress(
  ownerEmail: string,
  operationId: string,
  progress: number,
) {
  await prisma.mediaOperation.updateMany({
    where: { id: operationId, ownerEmail, status: { in: ["pending", "processing"] } },
    data: { status: "processing", progress: Math.max(1, Math.min(89, Math.round(progress))) },
  });
  return getOperation(ownerEmail, operationId);
}

async function failOperation(
  ownerEmail: string,
  operationId: string,
  errorCode: string,
  lease?: MediaOperationLease,
) {
  const updated = await prisma.mediaOperation.updateMany({
    where: {
      id: operationId,
      ownerEmail,
      ...(lease ? { type: { in: [...MEDIA_OPERATION_WORKER_TYPES] } } : {}),
      status: { in: [...activeOperationStatuses] },
      ...(lease ? mediaOperationLeaseWhere(lease) : {}),
    },
    data: {
      status: "failed",
      errorCode,
      errorMessage: null,
      ...(lease ? { executionLeaseToken: null, executionLeaseUntil: null } : {}),
    },
  });
  if (lease && updated.count !== 1) {
    throw new MediaOperationLeaseLostError(operationId);
  }
  return getOperation(ownerEmail, operationId);
}

async function cancelOperation(ownerEmail: string, operationId: string) {
  await withQueueTransaction(async tx => {
    const operation = await tx.mediaOperation.findFirst({ where: { id: operationId, ownerEmail } });
    if (!operation) throw new MediaOperationNotFoundError();
    const job = await tx.queueJob.findFirst({ where: { executionId: operationId, executionType: "media_operation" } });
    if (job) await requestQueueCancellationTx(tx, job.id);
    await tx.mediaOperation.updateMany({
      where: { id: operationId, ownerEmail, status: { in: [...activeOperationStatuses] } },
      data: { status: "cancelled", errorCode: null, errorMessage: null },
    });
  });
  return getOperation(ownerEmail, operationId);
}

async function claimPendingServerOperation(operationId: string) {
  return withQueueTransaction(async (tx) => {
    if ((await tx.queueRuntime.findUnique({ where: { id: 1 } }))?.mode === "shared") return null;
    const now = new Date();
    await lockMediaOperationClaims(tx);
    await recoverMediaOperationRows(tx, now);
    if (await countActiveMediaOperations(tx, now) >= MEDIA_OPERATION_GLOBAL_LIMIT) {
      return null;
    }

    const token = randomUUID();
    const claimed = await tx.mediaOperation.updateMany({
      where: {
        id: operationId,
        status: "pending",
        type: { in: [...MEDIA_OPERATION_WORKER_TYPES] },
        executionLeaseToken: null,
        executionLeaseUntil: null,
      },
      data: {
        status: "processing",
        progress: 10,
        errorCode: null,
        errorMessage: null,
        executionLeaseToken: token,
        executionLeaseUntil: new Date(now.getTime() + MEDIA_OPERATION_LEASE_MS),
        executionLeaseVersion: { increment: 1 },
      },
    });
    if (claimed.count !== 1) return null;
    const operation = await tx.mediaOperation.findUnique({
      where: { id: operationId },
      select: operationWorkerSelect,
    });
    if (!operation) throw new Error("MEDIA_OPERATION_CLAIM_NOT_FOUND");
    return {
      operation,
      lease: {
        token,
        version: operation.executionLeaseVersion,
      },
    };
  });
}

async function listPendingServerOperationIds(take = 20) {
  return prisma.mediaOperation.findMany({
    where: { status: "pending", type: { in: [...MEDIA_OPERATION_WORKER_TYPES] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take,
    select: { id: true },
  });
}

async function completeServerOperation(
  ownerEmail: string,
  operationId: string,
  artifacts: GeneratedMediaArtifact[],
  now: Date,
  lease?: MediaOperationLease,
  transaction?: Prisma.TransactionClient,
) {
  return inQueueDomainTransaction(transaction, async (tx) => {
    const leaseFilter = lease ? { ...mediaOperationLeaseWhere(lease), ...(transaction ? { executionLeaseUntil: undefined } : {}) } : {};
    const operation = await tx.mediaOperation.findFirst({
      where: {
        id: operationId,
        ownerEmail,
        ...leaseFilter,
      },
      select: operationSelect,
    });
    if (lease && !operation) throw new MediaOperationLeaseLostError(operationId);
    if (!operation || !operation.graphNodeId || operation.status !== "processing") {
      throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
    }
    if (artifacts.length !== operation.expectedOutputCount) {
      throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
    }
    const config = validateNodeConfig(operation.type, operation.configVersion, { parameters: operation.parameters });
    if (!config.supported) throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
    const ports = activeMediaOutputPorts(operation.type, config.config);
    if (!ports.length || (ports.every(port => port.valueShape === "single") && operation.expectedOutputCount !== ports.length) ||
      !operation.graphNode || operation.graphNode.kind !== operation.type ||
      operation.graphNode.configVersion !== operation.configVersion) {
      throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
    }
    const slots = artifacts.map((artifact, index) => ({
      portId: artifact.outputPortId ?? (ports.length === 1 && operation.type !== "edit.video.extractFrames" ? ports[0].id : ""),
      sortOrder: artifact.sortOrder ?? (ports.length === 1 ? index : 0),
    }));
    if (new Set(slots.map(slot => `${slot.portId}:${slot.sortOrder}`)).size !== slots.length ||
      artifacts.some((artifact, index) => {
        const port = ports.find(port => port.id === slots[index].portId);
        return !port || artifact.type !== port.valueType ||
          !Number.isSafeInteger(slots[index].sortOrder) || slots[index].sortOrder < 0 ||
          (port.valueShape === "single" && slots[index].sortOrder !== 0) ||
          !artifact.storageObjectId || !artifact.storageUrl || artifact.storageProvider !== "leemage" ||
          !Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0 ||
          (port.acceptedMimeTypes !== undefined && !port.acceptedMimeTypes.some(mime =>
            mime === artifact.mimeType || (mime.endsWith("/*") && artifact.mimeType.startsWith(mime.slice(0, -1)))));
      }) || ports.some(port => !slots.some(slot => slot.portId === port.id)) ||
      new Set(artifacts.map(artifact => artifact.storageObjectId)).size !== artifacts.length) {
      throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
    }
    const uploading = await tx.mediaOperation.updateMany({
      where: {
        id: operationId,
        ownerEmail,
        status: "processing",
        ...leaseFilter,
      },
      data: { status: "uploading", progress: 90 },
    });
    if (uploading.count !== 1) {
      if (lease) throw new MediaOperationLeaseLostError(operationId);
      throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
    }

    const assetIds: string[] = [];
    for (const artifact of artifacts) {
      const asset = await tx.mediaAsset.create({
        data: {
          ownerEmail,
          type: artifact.type,
          status: "completed",
          origin: "media_operation",
          storageProvider: artifact.storageProvider,
          storageObjectId: artifact.storageObjectId,
          storageUrl: artifact.storageUrl,
          imageVariants: parseImageVariants(artifact.imageVariants) ?? undefined,
          mimeType: artifact.mimeType,
          bytes: BigInt(artifact.bytes),
          width: artifact.width,
          height: artifact.height,
          durationMs: artifact.durationMs,
          sourceOperationId: operationId,
        },
        select: { id: true },
      });
      assetIds.push(asset.id);
      if (hasCleanupClient(tx)) {
        await linkStorageCleanupToAsset(tx, {
          ownerEmail,
          requestId: operationId,
          storageProvider: artifact.storageProvider,
          storageObjectId: artifact.storageObjectId,
          storageUrl: artifact.storageUrl,
          reason: "media_operation_output",
          assetId: asset.id,
          now,
        });
      }
    }
    await tx.generationGraphNodeOutput.deleteMany({
      where: { graphNodeId: operation.graphNodeId, portId: { in: ports.map(port => port.id) } },
    });
    await tx.mediaOperationOutput.createMany({
      data: assetIds.map((assetId, index) => ({ operationId, ...slots[index], assetId })),
    });
    await tx.generationGraphNodeOutput.createMany({
      data: assetIds.map((assetId, index) => ({
        graphNodeId: operation.graphNodeId as string,
        ...slots[index],
        assetId,
        createdAt: now,
      })),
    });
    await tx.generationGraphNode.updateMany({
      where: { id: operation.graphNodeId },
      data: { selectedOutputAssetId: assetIds[0] },
    });
    if (lease) {
      const completed = await tx.mediaOperation.updateMany({
        where: {
          id: operationId,
          ownerEmail,
          status: "uploading",
          ...leaseFilter,
        },
        data: {
          status: "completed",
          progress: 100,
          finishedAt: now,
          executionLeaseToken: null,
          executionLeaseUntil: null,
        },
      });
      if (completed.count !== 1) {
        throw new MediaOperationLeaseLostError(operationId);
      }
    } else {
      await tx.mediaOperation.update({
        where: { id: operationId },
        data: { status: "completed", progress: 100, finishedAt: now },
      });
    }
    return assetIds;
  });
}

async function listTerminalOperationOutputs(ownerEmail: string, operationId: string) {
  return prisma.mediaAsset.findMany({
    where: {
      ownerEmail,
      sourceOperationId: operationId,
      sourceOperation: { is: { status: { in: ["failed", "cancelled"] } } },
      graphNodeOutputs: { none: {} },
    },
    select: assetSelect,
  });
}

async function deleteTerminalOperationOutput(ownerEmail: string, operationId: string, assetId: string) {
  await withQueueTransaction(async (tx) => {
    const asset = await tx.mediaAsset.findFirst({
      where: {
        id: assetId,
        ownerEmail,
        status: "deleting",
        sourceOperationId: operationId,
        sourceOperation: { is: { status: { in: ["failed", "cancelled"] } } },
        graphNodeOutputs: { none: {} },
      },
      select: { storageProvider: true, storageObjectId: true },
    });
    if (!asset) return;
    await tx.mediaAsset.deleteMany({
      where: {
        id: assetId,
        ownerEmail,
        status: "deleting",
        sourceOperationId: operationId,
        sourceOperation: { is: { status: { in: ["failed", "cancelled"] } } },
        graphNodeOutputs: { none: {} },
      },
    });
    if (hasCleanupClient(tx)) {
      await completeStorageCleanup(tx, {
        storageProvider: asset.storageProvider,
        storageObjectId: asset.storageObjectId,
      });
    }
  });
}

async function markTerminalOperationOutputDeleting(ownerEmail: string, operationId: string, assetId: string) {
  return withQueueTransaction(async (tx) => {
    const updated = await tx.mediaAsset.updateMany({
      where: {
        id: assetId,
        ownerEmail,
        status: "completed",
        sourceOperationId: operationId,
        sourceOperation: { is: { status: { in: ["failed", "cancelled"] } } },
        graphNodeOutputs: { none: {} },
      },
      data: { status: "deleting" },
    });
    if (updated.count !== 1) throw new MediaAssetNotFoundError();
    const asset = await tx.mediaAsset.findFirst({
      where: { id: assetId, ownerEmail },
      select: assetSelect,
    });
    if (!asset) throw new MediaAssetNotFoundError();
    if (hasCleanupClient(tx)) {
      await queueStorageCleanup(tx, {
        ownerEmail,
        storageProvider: asset.storageProvider,
        storageObjectId: asset.storageObjectId,
        storageUrl: asset.storageUrl ?? asset.legacyUrl,
        reason: "asset_delete",
        assetId: asset.id,
      });
    }
    return asset;
  });
}

async function createOperation(ownerEmail: string, input: CreateMediaOperationInput, options?: { transaction: Prisma.TransactionClient; executionId: string }) {
  try {
    const create = async (tx: Prisma.TransactionClient) => {
      await lockQueueTransaction(tx);
      const node = await tx.generationGraphNode.findFirst({
        where: { id: input.graphNodeId, graphId: input.graphId, graph: { ownerEmail } },
        select: { id: true, graphId: true, kind: true, configVersion: true },
      });
      if (!node) throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      if (isUnavailableEditNodeKind(node.kind)) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }
      const definition = node.kind ? findNodeDefinition(node.kind) : null;
      if (
        !definition ||
        node.kind !== input.type ||
        node.configVersion !== input.configVersion ||
        !["browser-operation", "server-operation"].includes(definition.executionMode) ||
        !definition.configSchema.safeParse({ parameters: input.parameters }).success
      ) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }

      const assets = await tx.mediaAsset.findMany({
        where: { id: { in: input.inputs.map((item) => item.assetId) } },
        select: { id: true, ownerEmail: true, type: true, status: true, mimeType: true },
      });
      if (assets.length !== new Set(input.inputs.map((item) => item.assetId)).size) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }
      const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
      if (
        input.inputs.some((item) => {
          const asset = assetsById.get(item.assetId);
          return !asset || asset.ownerEmail !== ownerEmail || asset.status !== "completed";
        })
      ) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }
      const inputPorts = definition.ports.filter((port) => port.direction === "input");
      const countsByPort = new Map<string, number>();
      const inputSlots = new Set<string>();
      for (const item of input.inputs) {
        const port = inputPorts.find((candidate) => candidate.id === item.portId);
        const asset = assetsById.get(item.assetId);
        if (!port || !asset || port.valueType === "text" || port.valueType === "media") {
          throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
        }
        if (port.valueType !== asset.type) {
          throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
        }
        const slot = `${item.portId}:${item.sortOrder}`;
        if (inputSlots.has(slot)) {
          throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
        }
        inputSlots.add(slot);
        countsByPort.set(item.portId, (countsByPort.get(item.portId) ?? 0) + 1);
      }
      if (
        inputPorts.some((port) => {
          const count = countsByPort.get(port.id) ?? 0;
          return count < port.minConnections || (port.maxConnections !== null && count > port.maxConnections);
        })
      ) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }
      const outputPorts = activeMediaOutputPorts(node.kind, { parameters: input.parameters });
      if (
        !outputPorts.length ||
        (outputPorts.every(port => port.valueShape === "single") && input.expectedOutputCount !== outputPorts.length)
      ) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }

      const operation = await tx.mediaOperation.create({
        data: {
          ...(options ? { id: options.executionId } : {}),
          ownerEmail,
          graphId: input.graphId,
          graphNodeId: input.graphNodeId,
          type: input.type,
          configVersion: input.configVersion,
          parameters: input.parameters as Prisma.InputJsonValue,
          expectedOutputCount: input.expectedOutputCount,
          inputs: {
            create: input.inputs.map((item) => ({
              assetId: item.assetId,
              portId: item.portId,
              sortOrder: item.sortOrder,
            })),
          },
        },
        select: operationSelect,
      });
      if (definition.executionMode === "server-operation") await enqueueQueueJobTx(tx, {
        kind: "media_operation", source: { type: "media_operation", id: operation.id },
        snapshotRef: "media-operation:" + operation.id, ownerScopeDigest: queueScopeDigest(ownerEmail),
      });
      return operation;
    };
    return await (options ? create(options.transaction) : withQueueTransaction(create));
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new MediaOperationConflictError("MEDIA_OPERATION_ACTIVE");
    }
    throw error;
  }
}

function requireUploadProjects(ownerEmail: string, projectIds: readonly string[]) {
  return requireOwnedAssetProjects(prisma, ownerEmail, projectIds);
}

async function createUploadSession(
  ownerEmail: string,
  input: CreateMediaUploadInput,
  presign: StoragePresignResult,
  ownerQuota: bigint,
) {
  return withQueueTransaction(async (tx) => {
    await tx.$queryRaw`SELECT CAST(pg_advisory_xact_lock(hashtext(${`media-assets:${ownerEmail}`})) AS TEXT)`;
    const [assets, uploads] = await Promise.all([
      tx.mediaAsset.aggregate({
        where: { ownerEmail, status: { in: ["completed", "deleting"] } },
        _sum: { bytes: true },
      }),
      tx.mediaUploadSession.aggregate({
        where: { ownerEmail, status: { in: ["pending", "confirming"] } },
        _sum: { declaredBytes: true },
      }),
    ]);
    const reserved =
      (assets._sum.bytes ?? BigInt(0)) + (uploads._sum.declaredBytes ?? BigInt(0));
    if (reserved + BigInt(input.declaredBytes) > ownerQuota) {
      throw new MediaQuotaExceededError();
    }
    if (input.operationId) {
      const operation = await tx.mediaOperation.findFirst({
        where: { id: input.operationId, ownerEmail },
        select: { id: true, status: true, expectedOutputCount: true },
      });
      if (!operation) throw new MediaOperationNotFoundError();
      if (!(activeOperationStatuses as readonly string[]).includes(operation.status)) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }
      const reservedOutputs = await tx.mediaUploadSession.count({
        where: {
          operationId: operation.id,
          status: { in: ["pending", "confirming", "completed"] },
        },
      });
      if (reservedOutputs >= operation.expectedOutputCount) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }
      const duplicateOutput = await tx.mediaUploadSession.count({
        where: {
          operationId: operation.id,
          outputPortId: input.outputPortId,
          sortOrder: input.sortOrder,
          status: { in: ["pending", "confirming", "completed"] },
        },
      });
      if (duplicateOutput > 0) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }
      await tx.mediaOperation.update({
        where: { id: operation.id },
        data: { status: "uploading", progress: 90 },
      });
    }

    let operationId = input.operationId, outputPortId = input.outputPortId;
    if (input.videoCapture) {
      const capture = input.videoCapture;
      const [graph, source] = await Promise.all([
        tx.generationGraph.findFirst({ where: { id: capture.graphId, ownerEmail }, select: { id: true } }),
        tx.mediaAsset.findFirst({ where: { id: capture.sourceAssetId, ownerEmail, type: "video", status: "completed" },
          select: { id: true, durationMs: true } }),
      ]);
      if (!graph || !source || (source.durationMs !== null && capture.timestampMs >= source.durationMs)) {
        throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
      }
      // The browser already decoded the PNG. Record its provenance without
      // scheduling FFmpeg or binding an image as the source node's video output.
      const operation = await tx.mediaOperation.create({ data: {
        ownerEmail, graphId: graph.id, type: "edit.video.frameGrab", configVersion: 1,
        parameters: { timestampMs: capture.timestampMs },
        status: "uploading", progress: 90, expectedOutputCount: 1,
        inputs: { create: { assetId: source.id, portId: "video", sortOrder: 0 } },
      }, select: { id: true } });
      operationId = operation.id;
      outputPortId = "image";
    }
    return tx.mediaUploadSession.create({
      data: {
        ownerEmail,
        intendedType: input.intendedType,
        fileName: input.fileName,
        declaredMimeType: input.declaredMimeType,
        declaredBytes: BigInt(input.declaredBytes),
        ...(input.projectIds?.length ? { outputProjectIds: input.projectIds } : {}),
        storageProvider: "leemage",
        storageObjectId: presign.objectId,
        storageObjectName: presign.objectName,
        storageFileName: presign.fileName ?? null,
        storageUrl: presign.objectUrl,
        operationId,
        outputPortId,
        sortOrder: input.sortOrder,
        expiresAt: presign.expiresAt,
      },
      include: uploadSessionInclude,
    });
  });
}

export type ClaimUploadResult =
  | { kind: "completed"; session: MediaUploadSessionRecord; asset: MediaAssetRecord }
  | { kind: "claimed"; session: MediaUploadSessionRecord };

async function claimUpload(
  ownerEmail: string,
  uploadId: string,
  now: Date,
): Promise<ClaimUploadResult> {
  const result = await withQueueTransaction(async (tx): Promise<ClaimUploadResult | { kind: "expired" }> => {
    const session = await tx.mediaUploadSession.findFirst({
      where: { id: uploadId, ownerEmail },
      include: uploadSessionInclude,
    });
    if (!session) throw new MediaUploadNotFoundError();
    if (session.status === "completed" && session.asset) {
      return { kind: "completed", session, asset: session.asset };
    }
    if (
      session.operation &&
      !(activeOperationStatuses as readonly string[]).includes(session.operation.status)
    ) {
      throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
    }
    if (session.expiresAt <= now && ["pending", "confirming"].includes(session.status)) {
      const expired = await tx.mediaUploadSession.updateMany({
        where: { id: session.id, status: { in: ["pending", "confirming"] }, expiresAt: { lte: now } },
        data: { status: "expired", errorCode: "MEDIA_UPLOAD_EXPIRED" },
      });
      if (expired.count !== 1) throw new MediaUploadConflictError("MEDIA_UPLOAD_CONFIRMING");
      if (session.operationId) {
        await tx.mediaOperation.updateMany({
          where: {
            id: session.operationId,
            ownerEmail,
            status: { in: [...activeOperationStatuses] },
          },
          data: {
            status: "failed",
            errorCode: "MEDIA_UPLOAD_EXPIRED",
            errorMessage: null,
          },
        });
      }
      return { kind: "expired" };
    }
    if (session.status === "confirming") {
      throw new MediaUploadConflictError("MEDIA_UPLOAD_CONFIRMING");
    }
    if (session.status === "failed") {
      throw new MediaUploadConflictError("MEDIA_UPLOAD_FAILED");
    }
    if (session.status === "expired") return { kind: "expired" };

    const claimed = await tx.mediaUploadSession.updateMany({
      where: { id: session.id, ownerEmail, status: "pending" },
      data: { status: "confirming", errorCode: null },
    });
    if (claimed.count !== 1) {
      throw new MediaUploadConflictError("MEDIA_UPLOAD_CONFIRMING");
    }
    return {
      kind: "claimed",
      session: { ...session, status: "confirming", errorCode: null },
    };
  });
  if (result.kind === "expired") throw new MediaUploadExpiredError();
  return result;
}

async function getPendingUpload(ownerEmail: string, uploadId: string, now: Date) {
  const session = await prisma.mediaUploadSession.findFirst({
    where: { id: uploadId, ownerEmail },
    include: uploadSessionInclude,
  });
  if (!session) throw new MediaUploadNotFoundError();
  if (session.expiresAt <= now) throw new MediaUploadExpiredError();
  if (session.status !== "pending") {
    throw new MediaUploadConflictError(
      session.status === "confirming" ? "MEDIA_UPLOAD_CONFIRMING" : "MEDIA_UPLOAD_FAILED",
    );
  }
  return session;
}

async function failUpload(ownerEmail: string, uploadId: string, errorCode: string) {
  await withQueueTransaction(async (tx) => {
    const session = await tx.mediaUploadSession.findFirst({
      where: { id: uploadId, ownerEmail },
      select: {
        id: true,
        operationId: true,
        ownerEmail: true,
        storageProvider: true,
        storageObjectId: true,
        storageUrl: true,
      },
    });
    if (!session) return;
    await tx.mediaUploadSession.updateMany({
      where: { id: session.id, status: "confirming" },
      data: { status: "failed", errorCode },
    });
    if (session.operationId) {
      await tx.mediaOperation.updateMany({
        where: { id: session.operationId, ownerEmail, status: { in: [...activeOperationStatuses] } },
        data: { status: "failed", errorCode, errorMessage: null },
      });
    }
    if (hasCleanupClient(tx)) {
      await queueStorageCleanup(tx, {
        ownerEmail: session.ownerEmail,
        requestId: session.operationId,
        storageProvider: session.storageProvider,
        storageObjectId: session.storageObjectId,
        storageUrl: session.storageUrl,
        reason: "upload_failed",
        now: new Date(),
      });
    }
  });
}

async function completeUpload(input: {
  ownerEmail: string;
  uploadId: string;
  confirmed: StorageConfirmedFile;
  inspected: InspectedMedia;
  now: Date;
}) {
  return withQueueTransaction(async (tx) => {
    const session = await tx.mediaUploadSession.findFirst({
      where: { id: input.uploadId, ownerEmail: input.ownerEmail },
      include: uploadSessionInclude,
    });
    if (!session) throw new MediaUploadNotFoundError();
    if (session.status === "completed" && session.asset) return session.asset;
    if (session.status !== "confirming") {
      throw new MediaUploadConflictError(
        session.status === "failed" ? "MEDIA_UPLOAD_FAILED" : "MEDIA_UPLOAD_CONFIRMING",
      );
    }

    if (session.expiresAt <= input.now) throw new MediaUploadExpiredError();
    // Lock and recheck the live row before creating assets, so concurrent
    // expiry/cancellation cannot be overwritten by a late confirmation.
    const claimed = await tx.mediaUploadSession.updateMany({
      where: { id: session.id, status: "confirming", expiresAt: { gt: input.now } },
      data: { status: "confirming" },
    });
    if (claimed.count !== 1) throw new MediaUploadConflictError("MEDIA_UPLOAD_CONFIRMING");
    if (session.operationId) {
      const active = await tx.mediaOperation.updateMany({
        where: { id: session.operationId, ownerEmail: input.ownerEmail, status: "uploading" },
        data: { status: "uploading" },
      });
      if (active.count !== 1) throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
    }

    const projectMemberships = await assetProjectMembershipsForCreate(tx, input.ownerEmail, session.outputProjectIds);
    const asset = await tx.mediaAsset.create({
      data: {
        ownerEmail: input.ownerEmail,
        type: session.intendedType,
        ...(projectMemberships ? { projectMemberships } : {}),
        origin: session.operationId ? "media_operation" : "upload",
        originalFileName: session.operationId ? null : session.fileName,
        storageProvider: session.storageProvider,
        storageObjectId: input.confirmed.objectId,
        storageUrl: input.confirmed.url,
        imageVariants: parseImageVariants(input.confirmed.imageVariants ? { ...input.confirmed.imageVariants, isAnimated: input.inspected.isAnimated ?? input.confirmed.imageVariants.isAnimated } : null) ?? undefined,
        mimeType: input.inspected.detectedMimeType,
        bytes: BigInt(input.confirmed.bytes),
        width: input.inspected.width,
        height: input.inspected.height,
        durationMs: input.inspected.durationMs,
        sourceOperationId: session.operationId,
      },
      select: assetSelect,
    });
    if (hasCleanupClient(tx)) {
      await linkStorageCleanupToAsset(tx, {
        ownerEmail: input.ownerEmail,
        requestId: session.operationId,
        storageProvider: session.storageProvider,
        storageObjectId: input.confirmed.objectId,
        storageUrl: input.confirmed.url,
        reason: session.operationId ? "media_operation_output" : "upload_session",
        assetId: asset.id,
        now: input.now,
      });
    }
    await tx.mediaUploadSession.update({
      where: { id: session.id },
      data: { status: "completed", assetId: asset.id, errorCode: null },
    });

    if (session.operationId && session.operation) {
      const completedUploads = await tx.mediaUploadSession.findMany({
        where: { operationId: session.operationId, status: "completed", assetId: { not: null } },
        orderBy: [{ outputPortId: "asc" }, { sortOrder: "asc" }],
        select: { assetId: true, outputPortId: true, sortOrder: true },
      });
      if (completedUploads.length === session.operation.expectedOutputCount) {
        const completed = await tx.mediaOperation.updateMany({
          where: { id: session.operationId, ownerEmail: input.ownerEmail, status: "uploading" },
          data: { status: "completed", progress: 100, finishedAt: input.now },
        });
        if (completed.count !== 1) {
          throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
        }
        if (!session.operation.graphNodeId) {
          if (session.operation.type !== "edit.video.frameGrab" || completedUploads.length !== 1
            || completedUploads[0].outputPortId !== "image" || asset.mimeType !== "image/png") {
            throw new MediaOperationConflictError("MEDIA_OPERATION_TARGET_INVALID");
          }
          await tx.mediaOperationOutput.create({ data: {
            operationId: session.operationId, portId: "image", sortOrder: 0, assetId: asset.id,
          } });
          return asset;
        }
        const outputPortIds = Array.from(
          new Set(
            completedUploads.flatMap((output) =>
              output.outputPortId ? [output.outputPortId] : [],
            ),
          ),
        );
        await tx.generationGraphNodeOutput.deleteMany({
          where: {
            graphNodeId: session.operation.graphNodeId,
            portId: { in: outputPortIds },
          },
        });
        for (const output of completedUploads) {
          if (!output.assetId || !output.outputPortId) continue;
          await tx.generationGraphNodeOutput.create({
            data: {
              graphNodeId: session.operation.graphNodeId,
              portId: output.outputPortId,
              sortOrder: output.sortOrder,
              assetId: output.assetId,
              createdAt: input.now,
            },
          });
        }
        const selectedOutputAssetId = completedUploads[0]?.assetId ?? null;
        if (selectedOutputAssetId) {
          await tx.generationGraphNode.updateMany({
            where: {
              id: session.operation.graphNodeId,
            },
            data: { selectedOutputAssetId },
          });
        }
      }
    }
    return asset;
  });
}

async function getAsset(ownerEmail: string, assetId: string) {
  const asset = await prisma.mediaAsset.findFirst({
    where: { id: assetId, ownerEmail, status: "completed" },
    select: assetSelect,
  });
  if (!asset) throw new MediaAssetNotFoundError();
  return asset;
}

async function listAssets(ownerEmail: string, input: ListMediaAssetsInput) {
  if (usesAssetLibraryQuery(input)) {
    const ids = await findAssetLibraryIds(ownerEmail, input);
    const assets = await prisma.mediaAsset.findMany({
      where: { ownerEmail, status: "completed", id: { in: ids.map(({ id }) => id) } },
      select: assetSelect,
    });
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    return ids.flatMap(({ id }) => byId.has(id) ? [byId.get(id)!] : []);
  }
  const categoryWhere = input.category === "uploads" ? { origin: "upload" as const }
    : input.category === "edited" ? { origin: "media_operation" as const }
    : input.category === "generated" ? { origin: { in: ["generation", "legacy_generation"] as ("generation" | "legacy_generation")[] } } : {};
  if (input.cursor) {
    const cursor = await prisma.mediaAsset.findFirst({
      where: {
        id: input.cursor,
        ownerEmail,
        status: "completed",
        OR: [
          { origin: { not: "media_operation" } },
          { sourceOperation: { is: { status: "completed" } } },
        ],
        ...(input.type ? { type: input.type } : {}),
        ...categoryWhere,
      },
      select: { id: true },
    });
    if (!cursor) throw new MediaAssetNotFoundError();
  }
  return prisma.mediaAsset.findMany({
    where: {
      ownerEmail,
      status: "completed",
      OR: [
        { origin: { not: "media_operation" } },
        { sourceOperation: { is: { status: "completed" } } },
      ],
      ...(input.type ? { type: input.type } : {}),
        ...categoryWhere,
    },
    select: assetSelect,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: input.limit + 1,
    ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
  });
}

async function listAudioGenerationInputs(ownerEmail: string, assetIds: readonly string[]) {
  if (!assetIds.length) return [];
  return prisma.audioGenerationAudio.findMany({
    where: {
      assetId: { in: [...new Set(assetIds)] },
      asset: { ownerEmail, type: "audio", status: "completed", origin: { in: ["generation", "legacy_generation"] } },
      generation: { ownerEmail },
    },
    select: { assetId: true, generation: { select: { ownerEmail: true, prompt: true, requestParams: true, modelKey: true } } },
  });
}

async function getAssetUsage(ownerEmail: string, assetId: string, transaction?: Prisma.TransactionClient) {
  const usageDb = transaction ?? prisma;
  const asset = await usageDb.mediaAsset.findFirst({
    where: { id: assetId, ownerEmail },
    select: {
      coveringProjects: { where: { ownerEmail }, select: { id: true } },
      selectedByGraphNodes: { select: { graphId: true } },
      graphNodeOutputs: { select: { graphNode: { select: { graphId: true } } } },
      operationInputs: {
        select: {
          operation: {
            select: { id: true, graphId: true, graphNode: { select: { graphId: true } } },
          },
        },
      },
      generationInputAssets: { select: { requestId: true } },
      assistantInputAssets: { where: { ownerEmail }, select: { executionId: true, execution: { select: { graphId: true } } } },
      imageGenerationImage: {
        select: { generation: { select: { requestId: true, ownerEmail: true } } },
      },
      videoGenerationVideo: {
        select: { generation: { select: { requestId: true, ownerEmail: true } } },
      },
      audioGenerationAudio: {
        select: { generation: { select: { requestId: true, ownerEmail: true } } },
      },
    },
  });
  if (!asset) throw new MediaAssetNotFoundError();
  const inputNodes = await usageDb.generationGraphNode.findMany({
    where: {
      graph: { ownerEmail },
      OR: [
        { config: { path: ["assetId"], equals: assetId } },
        { kind: "output.gallery", config: { path: ["resultItems"], array_contains: [{ assetId }] } },
      ],
    },
    select: { graphId: true },
  });
  const graphIds = Array.from(
    new Set([
      ...asset.selectedByGraphNodes.map((node) => node.graphId),
      ...asset.graphNodeOutputs.map((output) => output.graphNode.graphId),
      ...asset.operationInputs.flatMap((input) => [
        input.operation.graphId,
        input.operation.graphNode?.graphId ?? null,
      ]),
      ...inputNodes.map((node) => node.graphId),
      ...(asset.assistantInputAssets ?? []).map(({ execution }) => execution.graphId),
    ].filter((graphId): graphId is string => Boolean(graphId))),
  ).sort();
  const operationIds = Array.from(
    new Set(asset.operationInputs.map((input) => input.operation.id)),
  ).sort();
  const generationRequestIds = Array.from(new Set(asset.generationInputAssets.map((input) => input.requestId))).sort();
  return { graphIds, operationIds, generationRequestIds, assistantExecutionIds: (asset.assistantInputAssets ?? []).map(({ executionId }) => executionId), projectCoverIds: asset.coveringProjects?.map(({ id }) => id) ?? [] };
}

async function markAssetDeleting(ownerEmail: string, assetId: string) {
  return withQueueTransaction(async (tx) => {
    await lockOrganization(tx, ownerEmail);
    const covers = await tx.assetProject.findMany({ where: { ownerEmail, coverAssetId: assetId }, select: { id: true } });
    if (covers.length) throw new MediaAssetInUseError([], [], [], covers.map(({ id }) => id));
    const result = await tx.mediaAsset.updateMany({
      where: { id: assetId, ownerEmail, status: "completed" },
      data: { status: "deleting" },
    });
    if (result.count !== 1) throw new MediaAssetNotFoundError();
    const assistantInputs = await tx.assistantExecutionInputAsset.findMany({
      where: { assetId, ownerEmail }, select: { execution: { select: { graphId: true } } },
    });
    if (assistantInputs.length) throw new MediaAssetInUseError([...new Set(assistantInputs.map(({ execution }) => execution.graphId))]);
    const asset = await tx.mediaAsset.findFirst({
      where: { id: assetId, ownerEmail },
      select: assetSelect,
    });
    if (!asset) throw new MediaAssetNotFoundError();
    if (hasCleanupClient(tx)) {
      await queueStorageCleanup(tx, {
        ownerEmail,
        storageProvider: asset.storageProvider,
        storageObjectId: asset.storageObjectId,
        storageUrl: asset.storageUrl ?? asset.legacyUrl,
        reason: "asset_delete",
        assetId: asset.id,
        now: new Date(),
      });
    }
    return asset;
  });
}

async function restoreAsset(ownerEmail: string, assetId: string) {
  await withQueueTransaction(async (tx) => {
    await tx.mediaAsset.updateMany({
      where: { id: assetId, ownerEmail, status: "deleting" },
      data: { status: "completed" },
    });
    if (hasCleanupClient(tx)) {
      const asset = await tx.mediaAsset.findFirst({
        where: { id: assetId, ownerEmail },
        select: assetSelect,
      });
      if (asset) {
        await linkStorageCleanupToAsset(tx, {
          ownerEmail,
          storageProvider: asset.storageProvider,
          storageObjectId: asset.storageObjectId,
          storageUrl: asset.storageUrl ?? asset.legacyUrl,
          reason: "asset_delete",
          assetId: asset.id,
        });
      }
    }
  });
}

async function deleteAsset(ownerEmail: string, assetId: string) {
  await withQueueTransaction(async (tx) => {
    const asset = await tx.mediaAsset.findFirst({
      where: { id: assetId, ownerEmail },
      select: { storageProvider: true, storageObjectId: true },
    });
    const result = await tx.mediaAsset.updateMany({
      where: { id: assetId, ownerEmail, status: "deleting" },
      data: { status: "failed", storageUrl: null, legacyUrl: null, imageVariants: Prisma.DbNull, version: { increment: 1 } },
    });
    if (result.count !== 1) throw new MediaAssetNotFoundError();
    if (asset && hasCleanupClient(tx)) {
      await completeStorageCleanup(tx, {
        storageProvider: asset.storageProvider,
        storageObjectId: asset.storageObjectId,
      });
    }
  });
}

async function expireUploads(now: Date, limit: number, scope?: { ownerEmail: string; graphId: string; graphNodeId: string }) {
  return withQueueTransaction(async (tx) => {
    const sessions = await tx.mediaUploadSession.findMany({
      where: {
        status: { in: ["pending", "confirming"] }, expiresAt: { lte: now },
        ...(scope ? { ownerEmail: scope.ownerEmail, operation: { graphId: scope.graphId, graphNodeId: scope.graphNodeId } } : {}),
      },
      orderBy: { expiresAt: "asc" },
      take: limit,
      select: {
        id: true,
        ownerEmail: true,
        storageProvider: true,
        storageObjectId: true,
        storageUrl: true,
        operationId: true,
      },
    });
    if (sessions.length === 0) return sessions;
    const expired = [];
    for (const session of sessions) {
      const updated = await tx.mediaUploadSession.updateMany({
        where: { id: session.id, status: { in: ["pending", "confirming"] }, expiresAt: { lte: now } },
        data: { status: "expired", errorCode: "MEDIA_UPLOAD_EXPIRED" },
      });
      if (updated.count === 1) {
        expired.push(session);
        if (hasCleanupClient(tx)) {
          await queueExpiredUploadCleanup(tx, {
            ownerEmail: session.ownerEmail,
            requestId: session.operationId,
            storageProvider: session.storageProvider,
            storageObjectId: session.storageObjectId,
            storageUrl: session.storageUrl,
            now,
          });
        }
      }
    }
    const operationIds = expired.flatMap((session) =>
      session.operationId ? [session.operationId] : [],
    );
    if (operationIds.length > 0) {
      await tx.mediaOperation.updateMany({
        where: { id: { in: operationIds }, status: { in: [...activeOperationStatuses] } },
        data: {
          status: "failed",
          errorCode: "MEDIA_UPLOAD_EXPIRED",
          errorMessage: null,
        },
      });
    }
    return expired;
  });
}

export const mediaAssetRepository = {
  getOwnerReservedBytes,
  getOperation,
  listNodeOperations,
  updateOperationProgress,
  failOperation,
  cancelOperation,
  claimPendingServerOperation,
  listPendingServerOperationIds,
  completeServerOperation,
  listTerminalOperationOutputs,
  markTerminalOperationOutputDeleting,
  deleteTerminalOperationOutput,
  createOperation,
  createUploadSession,
  requireUploadProjects,
  getPendingUpload,
  claimUpload,
  failUpload,
  completeUpload,
  getAsset,
  listAssets,
  listAudioGenerationInputs,
  getAssetUsage,
  markAssetDeleting,
  restoreAsset,
  deleteAsset,
  expireUploads,
};

export type MediaAssetRepository = typeof mediaAssetRepository;
export type MediaUploadType = MediaType;
