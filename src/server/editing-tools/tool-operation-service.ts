import { Prisma, type MediaOperation } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { editingToolInputSchema, editingToolDefinitions, selectEditingTool, TOOL_MAX_AUDIO_DURATION_MS } from "@/shared/editing-tools/tool-contract";
import { isToolOperation, toolOperationRequestSchema, toolOperationSnapshotSchema, toolOutputPort, type ToolOperationSnapshot, type ToolOperationDto } from "@/shared/editing-tools/tool-operation-contract";
import { validateNodeConfig } from "@/shared/generation-graph/node-registry";
import { parseImageVariants } from "@/shared/media-assets/image-variants";
import { mediaUploadLimits } from "@/shared/media-assets/media-upload-limits.mjs";
import { withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { enqueueQueueJobTx, queueScopeDigest } from "@/server/job-queue/job-queue-registration";
import { requestQueueCancellationTx } from "@/server/job-queue/job-queue-recovery";
import { countPending, DEFAULT_ADMISSION_LIMITS, hashSubmissionPayload } from "@/server/generation-admission/submission-ledger";
import { displayedEditAsset, objectRecord, type EditGraph } from "@/server/media-edits/direct-edit-target";
import { mediaAssetService } from "@/server/media-assets/media-asset-service";
import { resolveInputImageBuffer } from "@/server/shared/input-image-resolver";
import { audioOutputMetadata } from "@/server/media-assets/audio-output-metadata";
import { mediaOperationLeaseWhere, MediaOperationLeaseLostError, type MediaOperationLease } from "@/server/media-operations/media-operation-lease";
import { linkStorageCleanupToAsset, releaseStorageCleanupsForRequest } from "@/server/media-assets/media-cleanup-repository";
import type { GeneratedMediaArtifact } from "@/server/media-assets/generated-media-artifact";
import { editingToolProviders } from "./providers";
import { EditingToolError } from "./provider-registry";

const graphInclude = { nodes: { include: { outputs: true } }, edges: true } as const;
const active = ["pending", "processing", "uploading"] as const;
export type ToolStoredResult = { name: string; artifact?: GeneratedMediaArtifact; text?: string };
const snapshot = (row: MediaOperation) => toolOperationSnapshotSchema.parse(row.parameters);
const identity = (s: ToolOperationSnapshot) => { const { tool: _tool, inputDurationMs: _duration, ...request } = s; void _tool; void _duration; return request; };

export function matchesToolReservation(graph: EditGraph, s: ToolOperationSnapshot) {
  const source = graph.nodes.find(node => node.id === s.sourceNodeId);
  if (!source || !["input.image", "input.audio", "output.single"].includes(source.kind) || displayedEditAsset(graph, source.id) !== s.sourceAssetId) return false;
  const outputs: Record<string, string> = editingToolDefinitions[s.capability].outputs;
  return s.results.every(result => {
    const kind = outputs[result.name], node = graph.nodes.find(node => node.id === result.nodeId);
    const config = objectRecord(node?.config), binding = objectRecord(config.resultSource);
    return node && node.id !== source.id && node.kind === (kind === "text" ? "input.prompt" : "input." + kind)
      && binding.nodeId === source.id && binding.executionId === s.requestId && binding.portId === toolOutputPort(result.name) && binding.index === 0 && binding.state === "pending"
      && (kind === "text" ? config.text === "" : config.assetId === null)
      && graph.edges.some(edge => edge.id === result.edgeId && edge.sourceNodeId === source.id && edge.sourcePortId === toolOutputPort(result.name)
        && edge.targetNodeId === node.id && edge.targetPortId === (kind === "image" ? "reference" : kind === "text" ? "text" : "audio") && !edge.hasPause);
  });
}

export async function toolOperationDto(row: MediaOperation): Promise<ToolOperationDto> {
  const s = snapshot(row);
  const bindings = await prisma.mediaOperationOutput.findMany({ where: { operationId: row.id }, orderBy: { portId: "asc" } });
  const names = Object.keys(editingToolDefinitions[s.capability].outputs);
  return { id: row.id, capability: s.capability, toolKey: s.tool.key, sourceNodeId: s.sourceNodeId, sourceAssetId: s.sourceAssetId,
    status: row.status, progress: row.progress, errorCode: row.errorCode, createdAt: row.createdAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
    results: names.map(name => ({ name, nodeId: s.results.find(r => r.name === name)?.nodeId,
      assetId: bindings.find(binding => binding.portId === toolOutputPort(name))?.assetId ?? null,
      ...(name === "transcript" && row.status === "completed" && row.outputText !== null ? { text: row.outputText } : {}) })) };
}

export async function startToolOperation(owner: string, graphId: string, sourceId: string, raw: unknown) {
  const parsed = toolOperationRequestSchema.safeParse(raw);
  if (!parsed.success) throw new EditingToolError("INVALID_REQUEST", 400);
  const input = parsed.data, { expectedGraphVersion: _version, ...request } = input; void _version;
  // Only bounded source inspection outside locks; the exact asset/version is checked again under the Graph lock.
  let measured: { bytes: bigint; durationMs: number | null } | undefined;
  if (!await prisma.mediaOperation.findUnique({ where: { id: input.requestId }, select: { id: true } })) {
    const candidate = await prisma.mediaAsset.findFirst({ where: { id: input.sourceAssetId, ownerEmail: owner, version: input.sourceVersion, status: "completed" } });
    if (candidate?.type === editingToolDefinitions[input.capability].input
      && (candidate.bytes === null || candidate.type === "audio" && candidate.durationMs === null)) {
      const maxBytes = mediaUploadLimits()[candidate.type];
      if (candidate.bytes !== null && candidate.bytes > BigInt(maxBytes)) throw new EditingToolError("TOOL_INPUT_TOO_LARGE");
      const asset = await mediaAssetService.get(owner, candidate.id);
      let data;
      try {
        data = await resolveInputImageBuffer(asset.url, { invalidErrorCode: "TOOL_INPUT_INVALID", tooLargeErrorCode: "TOOL_INPUT_TOO_LARGE", timeoutMs: 60_000, maxBytes });
      } catch (error) {
        throw new EditingToolError(error instanceof Error && error.message === "TOOL_INPUT_TOO_LARGE" ? "TOOL_INPUT_TOO_LARGE" : "TOOL_INPUT_INVALID");
      }
      let durationMs: number | null = null;
      if (candidate.type === "audio") {
        const [duration] = await audioOutputMetadata(["data:" + data.mime + ";base64," + data.buffer.toString("base64")]);
        if (!duration) throw new EditingToolError("TOOL_AUDIO_DURATION_INVALID");
        durationMs = Math.round(duration * 1000);
      }
      measured = { bytes: BigInt(data.buffer.byteLength), durationMs };
    }
  }
  const row = await withQueueTransaction(async tx => {
    const prior = await tx.mediaOperation.findUnique({ where: { id: input.requestId } });
    if (prior) {
      if (prior.ownerEmail !== owner || prior.graphId !== graphId || !isToolOperation(prior.type)) throw new EditingToolError("TOOL_REQUEST_CONFLICT", 409);
      if (hashSubmissionPayload(identity(snapshot(prior))) !== hashSubmissionPayload({ ...request, sourceNodeId: sourceId })) throw new EditingToolError("TOOL_REQUEST_CONFLICT", 409);
      return prior;
    }
    await tx.$queryRaw`SELECT id FROM "GenerationGraph" WHERE id=${graphId} AND "ownerEmail"=${owner} FOR UPDATE`;
    const graph = await tx.generationGraph.findFirst({ where: { id: graphId, ownerEmail: owner }, include: graphInclude });
    if (!graph) throw new EditingToolError("NOT_FOUND", 404);
    if (graph.schemaVersion > 3 || graph.minimumWriterVersion > 3 || graph.nodes.some(n => !validateNodeConfig(n.kind, n.configVersion, n.config).supported)) throw new EditingToolError("SPACE_READ_ONLY", 403);
    if (graph.version !== input.expectedGraphVersion) throw new EditingToolError("GRAPH_VERSION_CONFLICT", 409);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('leesfield:editing-tool-catalog'))`;
    const candidates = (await tx.editingTool.findMany({ where: { capability: input.capability, isActive: true } })).map(tool=>({...tool,capability:input.capability}));
    const chosen = selectEditingTool(candidates, input.capability, input.toolKey);
    if (!chosen) throw new EditingToolError("TOOL_DEFAULT_REQUIRED", 409);
    await tx.$queryRaw`SELECT id FROM "EditingTool" WHERE id=${chosen.id} FOR SHARE`;
    const current = await tx.editingTool.findFirst({ where: { id: chosen.id, isActive: true } });
    if (!current) throw new EditingToolError("TOOL_UNAVAILABLE", 409);
    const { id: _id, createdAt: _created, updatedAt: _updated, ...config } = current; void _id; void _created; void _updated;
    const provider = editingToolProviders.get(current.provider);
    const tool = provider.validate(editingToolInputSchema.parse(config));
    const expectedType = editingToolDefinitions[input.capability].input;
    const asset = await tx.mediaAsset.findFirst({ where: { id: input.sourceAssetId, ownerEmail: owner, version: input.sourceVersion, status: "completed", type: expectedType } });
    if (!asset) throw new EditingToolError("TOOL_SOURCE_CHANGED", 409);
    const limits = provider.inputLimits?.(tool) ?? { maxBytes: mediaUploadLimits()[expectedType], maxDurationMs: TOOL_MAX_AUDIO_DURATION_MS };
    const bytes = measured?.bytes ?? asset.bytes;
    if (bytes === null || bytes <= BigInt(0) || bytes > BigInt(Math.min(limits.maxBytes, mediaUploadLimits()[expectedType]))) throw new EditingToolError("TOOL_INPUT_TOO_LARGE");
    const duration = measured?.durationMs ?? asset.durationMs;
    if (expectedType === "audio" && (!duration || duration > Math.min(limits.maxDurationMs, TOOL_MAX_AUDIO_DURATION_MS))) throw new EditingToolError("TOOL_AUDIO_DURATION_INVALID");
    const s = toolOperationSnapshotSchema.parse({ ...request, sourceNodeId: sourceId, tool, inputDurationMs: duration });
    if (!matchesToolReservation(graph, s)) throw new EditingToolError("TOOL_SOURCE_CHANGED", 409);
    const counts = await countPending(tx, owner, null, new Date());
    if (counts.global_count >= DEFAULT_ADMISSION_LIMITS.globalPending || counts.owner_count >= DEFAULT_ADMISSION_LIMITS.ownerPending) throw new EditingToolError("TOOL_QUEUE_FULL", 429);
    const operation = await tx.mediaOperation.create({ data: { id: input.requestId, ownerEmail: owner, graphId, graphNodeId: input.results[0].nodeId,
      type: "tool." + input.capability, configVersion: 1, parameters: s as unknown as Prisma.InputJsonValue,
      expectedOutputCount: Object.keys(editingToolDefinitions[input.capability].outputs).length,
      inputs: { create: { assetId: asset.id, portId: expectedType } } } });
    await enqueueQueueJobTx(tx, { kind: "media_operation", source: { type: "media_operation", id: operation.id }, ownerScopeDigest: queueScopeDigest(owner), snapshotRef: "media-operation:" + operation.id,
      resources: [{ type: "static", key: "editing-tool:" + tool.key, capacity: tool.concurrentLimit }] });
    return operation;
  });
  return toolOperationDto(row);
}

export async function getToolOperation(owner: string, graphId: string, sourceId: string, id: string) {
  const row = await prisma.mediaOperation.findFirst({ where: { id, ownerEmail: owner, graphId } });
  if (!row || !isToolOperation(row.type) || snapshot(row).sourceNodeId !== sourceId) throw new EditingToolError("NOT_FOUND", 404);
  return toolOperationDto(row);
}
export async function cancelToolOperation(owner: string, graphId: string, sourceId: string, id: string) {
  await getToolOperation(owner, graphId, sourceId, id);
  await withQueueTransaction(async tx => {
    const job = await tx.queueJob.findFirst({ where: { executionType: "media_operation", executionId: id } });
    if (job) await requestQueueCancellationTx(tx, job.id);
    await tx.mediaOperation.updateMany({ where: { id, ownerEmail: owner, status: { in: [...active] } }, data: { status: "cancelled", finishedAt: new Date() } });
    await settleToolFailure(tx, id, "cancelled");
  });
  return getToolOperation(owner, graphId, sourceId, id);
}

export async function settleToolFailure(tx: Prisma.TransactionClient, id: string, state: "failed" | "cancelled") {
  const row = await tx.mediaOperation.findUnique({ where: { id } });
  if (!row || !isToolOperation(row.type)) return;
  const s = snapshot(row);
  if (row.graphId) await tx.$queryRaw`SELECT id FROM "GenerationGraph" WHERE id=${row.graphId} FOR UPDATE`;
  for (const result of s.results) {
    const node = await tx.generationGraphNode.findFirst({ where: { id: result.nodeId, graphId: row.graphId ?? "", graph: { ownerEmail: row.ownerEmail } } });
    const config = objectRecord(node?.config), binding = objectRecord(config.resultSource);
    if (node && binding.executionId === row.id && binding.state === "pending") await tx.generationGraphNode.update({ where: { id: node.id },
      data: { config: { ...config, resultSource: { ...binding, state } } as Prisma.InputJsonValue } });
  }
}

export async function completeToolOperation(tx: Prisma.TransactionClient, id: string, results: ToolStoredResult[], lease: MediaOperationLease) {
  const row = await tx.mediaOperation.findFirst({ where: { id, status: "processing", ...mediaOperationLeaseWhere(lease), executionLeaseUntil: undefined } });
  if (!row) throw new MediaOperationLeaseLostError(id);
  const s = snapshot(row);
  await tx.$queryRaw`SELECT id FROM "GenerationGraph" WHERE id=${row.graphId} FOR UPDATE`;
  const graph = await tx.generationGraph.findFirst({ where: { id: row.graphId ?? "", ownerEmail: row.ownerEmail }, include: graphInclude });
  const asset = await tx.mediaAsset.findFirst({ where: { id: s.sourceAssetId, ownerEmail: row.ownerEmail, version: s.sourceVersion, status: "completed" } });
  if (!graph || !asset || !matchesToolReservation(graph, s)) {
    await tx.mediaOperation.update({ where: { id }, data: { status: "cancelled", errorCode: "TOOL_SOURCE_CHANGED", finishedAt: new Date() } });
    await settleToolFailure(tx, id, "cancelled"); await releaseStorageCleanupsForRequest(tx, id); return "protected" as const;
  }
  const definition: Record<string, string> = editingToolDefinitions[s.capability].outputs;
  const names = Object.keys(definition);
  if (names.length !== results.length || names.some(name => results.filter(result => result.name === name).length !== 1)) throw new EditingToolError("TOOL_OUTPUT_INVALID");
  let outputText: string | null = null;
  for (const result of results) {
    const kind = definition[result.name], a = result.artifact;
    if (kind === "text" ? Boolean(a)||typeof result.text !== "string" || result.text.length > 20_000
      : !a || result.text!==undefined || a.type !== kind || !a.mimeType.startsWith(kind+"/") || a.storageProvider !== "leemage" || !a.storageObjectId || !a.storageUrl || !Number.isSafeInteger(a.bytes) || a.bytes < 1
        ||kind==="audio"&&(!a.durationMs||a.durationMs>TOOL_MAX_AUDIO_DURATION_MS)
        ||kind==="image"&&(!a.width||!a.height)) throw new EditingToolError("TOOL_OUTPUT_INVALID");
    let resultAssetId: string | null = null;
    if (a) {
      const stored = await tx.mediaAsset.create({ data: { ownerEmail: row.ownerEmail, type: a.type, status: "completed", origin: "media_operation",
        storageProvider: a.storageProvider, storageObjectId: a.storageObjectId, storageUrl: a.storageUrl, mimeType: a.mimeType, bytes: BigInt(a.bytes),
        width: a.width, height: a.height, durationMs: a.durationMs, imageVariants: parseImageVariants(a.imageVariants) ?? undefined, sourceOperationId: id, displayName: result.name } });
      resultAssetId = stored.id;
      await linkStorageCleanupToAsset(tx, { ownerEmail: row.ownerEmail, requestId: id, storageProvider: a.storageProvider, storageObjectId: a.storageObjectId,
        storageUrl: a.storageUrl, reason: "media_operation_output", assetId: stored.id, now: new Date() });
    } else outputText = result.text!;
    await tx.mediaOperationOutput.create({ data: { operationId: id, portId: toolOutputPort(result.name), assetId: resultAssetId } });
    const target = s.results.find(target => target.name === result.name);
    if (target) {
      const node = graph.nodes.find(n => n.id === target.nodeId)!, config = objectRecord(node.config), binding = objectRecord(config.resultSource);
      await tx.generationGraphNode.update({ where: { id: node.id }, data: { config: { ...config, ...(kind === "text" ? { text: result.text } : { assetId: resultAssetId }),
        resultSource: { ...binding, state: "completed" } } as Prisma.InputJsonValue, ...(kind === "text" ? {} : { selectedOutputAssetId: resultAssetId }) } });
    }
  }
  await tx.mediaOperation.update({ where: { id }, data: { outputText, status: "completed", progress: 100, finishedAt: new Date(), executionLeaseToken: null, executionLeaseUntil: null } });
  return "succeeded" as const;
}
