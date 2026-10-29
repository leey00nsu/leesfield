// @vitest-environment node
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Prisma } from "@prisma/client";
import type { CanonicalJsonValue } from "@/shared/generation-graph/canonical-graph";
import { afterEach, describe, expect, it, vi } from "vitest";
const remote = vi.hoisted(() => ({ execute: vi.fn(), images: vi.fn(), source: vi.fn(), limits: vi.fn() }));
vi.mock("./providers", () => ({ editingToolProviders: { get: () => ({ validate: (tool: unknown) => tool, execute: remote.execute, inputLimits: remote.limits }) } }));
vi.mock("@/server/shared/input-image-resolver", () => ({ resolveInputImageBuffer: remote.source }));
vi.mock("@/server/image-generation/storage/adapters/leemage-storage-adapter", async original => ({
  ...await original<typeof import("@/server/image-generation/storage/adapters/leemage-storage-adapter")>(), uploadMediaOperationImages: remote.images,
}));
import { prisma } from "@/server/db/prisma";
import { postgresIntegrationEnabled } from "@/test-utils/postgres-integration";
import { useSharedQueueFixture, claimFixtureQueueJob, removeFixtureQueueJobs } from "@/test-utils/job-queue-postgres";
import { claimQueueJob } from "@/server/job-queue/job-queue-scheduler";
import { withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { mediaOperationQueueHandler } from "@/server/job-queue/handlers/media-operation-handler";
import { generationGraphRepository } from "@/server/generation-graph/generation-graph-repository";
import { startToolOperation, getToolOperation, cancelToolOperation, completeToolOperation } from "./tool-operation-service";
import { editingToolInputSchema, type EditingCapability } from "@/shared/editing-tools/tool-contract";
import type { ToolOperationRequest } from "@/shared/editing-tools/tool-operation-contract";
import { getHistory } from "@/server/history/handlers/get-history";
import { getToolTextHistory } from "@/server/history/editing-tool-history";
import { setHistoryVisibility } from "@/server/history/history-visibility";
import { nodeExecutionService } from "@/server/node-executions/node-execution-service";
import { getConsoleJob } from "@/server/job-queue/job-queue-console-history";
import { getConsoleCapabilities } from "@/server/job-queue/job-queue-console-capabilities";
import { settleQueueFailure } from "@/server/job-queue/job-queue-settlement";
import { cloneQueueSourceTx } from "@/server/job-queue/job-queue-redrive-source";
import { createSpaceEditingToolController } from "@/features/node-studio/model/space-editing-tool-controller";
import { createSpaceEditorSession } from "@/features/node-studio/model/space-editor-store";
import type { SpaceEditorDocument } from "@/features/node-studio/model/space-editor-types";
import { mediaAssetService } from "@/server/media-assets/media-asset-service";

function twoSecondWav() {
  const samples = 16_000, buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF"); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write("WAVEfmt ", 8); buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(8000, 24); buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write("data", 36); buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}

describe.skipIf(!postgresIntegrationEnabled)("tool execution transactions", () => {
  const owner = "it-tools-" + randomUUID() + "@example.com", prefix = "it-tools-" + randomUUID();
  useSharedQueueFixture(() => [owner]);
  afterEach(async () => {
    const ids = (await prisma.mediaOperation.findMany({ where: { ownerEmail: owner }, select: { id: true } })).map(row => row.id);
    await removeFixtureQueueJobs(ids);
    await prisma.generationGraph.deleteMany({ where: { ownerEmail: owner } });
    await prisma.mediaOperation.deleteMany({ where: { ownerEmail: owner } });
    await prisma.mediaAsset.deleteMany({ where: { ownerEmail: owner } });
    await prisma.editingTool.deleteMany({ where: { key: { startsWith: prefix } } });
    await prisma.queueResource.deleteMany({ where: { key: { startsWith: "editing-tool:" + prefix } } });
    remote.execute.mockReset(); remote.images.mockReset(); remote.source.mockReset(); remote.limits.mockReset();
  });
  async function fixture(capability: EditingCapability = "transcription") {
    const names = capability === "background_removal" ? ["foreground"] : capability === "transcription" ? ["transcript"] : ["vocals", "instrumental"];
    const media = capability === "background_removal" ? "image" : "audio";
    const tool = editingToolInputSchema.parse({ key: prefix + "-" + capability, label: capability, capability, provider: "alternate", providerConfig: {},
      inputBinding: media, outputBindings: Object.fromEntries(names.map(name => [name, name])), defaults: { language: "ko" }, isActive: true, isDefault: true });
    await prisma.editingTool.upsert({ where: { key: tool.key }, create: { ...tool, providerConfig: {}, defaults: tool.defaults as Prisma.InputJsonValue, outputBindings: tool.outputBindings }, update: {} });
    const sourceId = randomUUID(), graphId = randomUUID(), requestId = randomUUID();
    const asset = await prisma.mediaAsset.create({ data: { ownerEmail: owner, type: media, origin: "upload", status: "completed", storageProvider: "leemage",
      storageObjectId: randomUUID(), storageUrl: "https://storage.example/source", mimeType: media === "image" ? "image/png" : "audio/wav", bytes: BigInt(1000), durationMs: media === "audio" ? 1000 : null, width: media === "image" ? 1 : null, height: media === "image" ? 1 : null } });
    const results = names.map(name => ({ name: name as "foreground" | "transcript" | "vocals" | "instrumental", nodeId: randomUUID(), edgeId: randomUUID() }));
    const resultNodes = results.map(result => ({ id: result.nodeId, kind: capability === "transcription" ? "input.prompt" : "input." + media, configVersion: 1,
      config: { ...(capability === "transcription" ? { text: "" } : { assetId: null }), resultSource: { nodeId: sourceId, executionId: requestId, portId: "tool_" + result.name, index: 0, state: "pending" } }, x: 620, y: 0 }));
    await prisma.generationGraph.create({ data: { id: graphId, ownerEmail: owner, title: "Tools", schemaVersion: 3,
      nodes: { create: [{ id: sourceId, kind: "input." + media, configVersion: 1, config: { assetId: asset.id }, x: 0, y: 0 }, ...resultNodes] },
      edges: { create: results.map(result => ({ id: result.edgeId, sourceNodeId: sourceId, sourcePortId: "tool_" + result.name, targetNodeId: result.nodeId,
        targetPortId: capability === "transcription" ? "text" : media === "image" ? "reference" : "audio", sortOrder: 0 })) } } });
    const request: ToolOperationRequest = { requestId, expectedGraphVersion: 1, sourceAssetId: asset.id, sourceVersion: asset.version, capability, results };
    return { graphId, sourceId, request, asset, tool };
  }
  const artifact = () => ({ type: "audio" as const, storageProvider: "leemage" as const, storageObjectId: randomUUID(), storageUrl: "https://storage.example/result.wav",
    mimeType: "audio/wav", bytes: 800, width: null, height: null, durationMs: 1000 });
  it("admits a valid MP3 with missing duration for vocal separation and still enforces duration limits", async () => {
    const f = await fixture("vocal_separation");
    const buffer = await readFile(new URL("../../test-utils/fixtures/audio/mp3-stereo-info-joint-stereo.mp3", import.meta.url));
    await prisma.mediaAsset.update({ where: { id: f.asset.id }, data: { mimeType: "audio/mpeg", durationMs: null, bytes: BigInt(buffer.length) } });
    remote.source.mockResolvedValue({ buffer, mime: "audio/mpeg" });
    remote.limits.mockReturnValue({ maxBytes: buffer.length, maxDurationMs: 999 });
    await expect(startToolOperation(owner, f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ code: "TOOL_AUDIO_DURATION_INVALID" });
    expect(await prisma.queueJob.count({ where: { executionId: f.request.requestId } })).toBe(0);
    remote.limits.mockReturnValue({ maxBytes: buffer.length, maxDurationMs: 1000 });
    const operation = await startToolOperation(owner, f.graphId, f.sourceId, f.request);
    expect(operation.status).toBe("pending");
    expect(await startToolOperation(owner, f.graphId, f.sourceId, f.request)).toMatchObject({ id: operation.id });
    expect(await prisma.queueJob.count({ where: { executionId: f.request.requestId } })).toBe(1);
    expect(await prisma.mediaOperation.findUnique({ where: { id: operation.id } })).toMatchObject({ parameters: { inputDurationMs: 1000 } });
    expect(await prisma.mediaAsset.findUnique({ where: { id: f.asset.id } })).toMatchObject({ durationMs: null, version: 1 });
  });
  it("runs the Space controller with a legacy audio asset missing bytes and measures its real duration", async () => {
    const f = await fixture();
    await prisma.mediaAsset.update({ where: { id: f.asset.id }, data: { origin: "legacy_generation", bytes: null } });
    const asset = await mediaAssetService.get(owner, f.asset.id), graph = await generationGraphRepository.get(owner, f.graphId);
    const session = createSpaceEditorSession({ id: f.graphId, version: graph.version, document: { schemaVersion: 3, title: graph.title,
      nodes: graph.nodes.filter(n => n.id === f.sourceId), edges: [], groups: [] } as SpaceEditorDocument });
    const input = { buffer: twoSecondWav(), mime: "audio/wav" };
    remote.source.mockResolvedValue(input); remote.execute.mockResolvedValue([{ name: "transcript", kind: "text", text: "기존 생성 오디오 전사" }]);
    const controller = createSpaceEditingToolController({ session, epoch: () => 0, revision: () => 0, asset: () => asset,
      prepare: async () => {
        const d = session.getDocument();
        const saved = await generationGraphRepository.update(owner, f.graphId, { ...d, expectedVersion: graph.version, selectionChanges: [] });
        return saved.version;
      }, api: {
        start: async (graphId, sourceId, request) => {
          const operation = await startToolOperation(owner, graphId, sourceId, { ...request, toolKey: f.tool.key });
          expect(await startToolOperation(owner, graphId, sourceId, { ...request, toolKey: f.tool.key })).toMatchObject({ id: operation.id });
          const claim = await claimFixtureQueueJob(mediaOperationQueueHandler);
          const result = await mediaOperationQueueHandler.execute(claim.job, { lease: claim.lease, signal: new AbortController().signal, assertOwned: async () => {}, recordRemoteEvidence: async () => {} });
          await withQueueTransaction(tx => mediaOperationQueueHandler.settleTx(tx, claim.job, claim.lease, result));
          return getToolOperation(owner, graphId, sourceId, operation.id);
        }, get: (g, s, id) => getToolOperation(owner, g, s, id), cancel: (g, s, id) => cancelToolOperation(owner, g, s, id),
      } });
    controller.start();
    try {
      expect(await controller.execute(f.sourceId, asset, "transcription")).toBe(true);
      expect(session.getDocument().nodes.at(-1)?.config).toMatchObject({ text: "기존 생성 오디오 전사", resultSource: { state: "completed" } });
      expect(remote.source).toHaveBeenCalledOnce();
      expect(await prisma.mediaOperation.findFirst({ where: { ownerEmail: owner } })).toMatchObject({ parameters: { inputDurationMs: 2000 } });
      expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toMatchObject({ bytes: null, durationMs: 1000 });
    } finally { controller.dispose(); session.dispose(); }
  });
  it("enforces provider size and duration limits after inspecting missing metadata", async () => {
    const f = await fixture();
    await prisma.mediaAsset.update({ where: { id: f.asset.id }, data: { bytes: null } });
    const buffer = twoSecondWav(); remote.source.mockResolvedValue({ buffer, mime: "audio/wav" });
    remote.limits.mockReturnValue({ maxBytes: buffer.length - 1, maxDurationMs: 10_000 });
    await expect(startToolOperation(owner, f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ code: "TOOL_INPUT_TOO_LARGE", status: 422 });
    remote.limits.mockReturnValue({ maxBytes: buffer.length, maxDurationMs: 1999 });
    await expect(startToolOperation(owner, f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ code: "TOOL_AUDIO_DURATION_INVALID" });
    expect(await prisma.mediaOperation.count({ where: { ownerEmail: owner } })).toBe(0);
  });
  it("accepts missing image size metadata and rechecks the asset version after inspection", async () => {
    const f = await fixture("background_removal");
    await prisma.mediaAsset.update({ where: { id: f.asset.id }, data: { bytes: null } });
    const buffer = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGZUAAAAASUVORK5CYII=", "base64");
    remote.source.mockResolvedValue({ buffer, mime: "image/png" });
    remote.limits.mockReturnValue({ maxBytes: buffer.length - 1, maxDurationMs: 1000 });
    await expect(startToolOperation(owner, f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ code: "TOOL_INPUT_TOO_LARGE" });
    remote.limits.mockReturnValue({ maxBytes: buffer.length, maxDurationMs: 1000 });
    remote.source.mockImplementationOnce(async () => {
      await prisma.mediaAsset.update({ where: { id: f.asset.id }, data: { version: { increment: 1 } } });
      return { buffer, mime: "image/png" };
    });
    await expect(startToolOperation(owner, f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ code: "TOOL_SOURCE_CHANGED" });
    const op = await startToolOperation(owner, f.graphId, f.sourceId, { ...f.request, sourceVersion: 2 });
    expect(op.status).toBe("pending");
  });
  it("does not fetch foreign assets or turn bounded read failures into server errors", async () => {
    const f = await fixture();
    await prisma.mediaAsset.update({ where: { id: f.asset.id }, data: { bytes: null } });
    await expect(startToolOperation("foreign@example.com", f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ status: 404 });
    expect(remote.source).not.toHaveBeenCalled();
    for (const code of ["TOOL_INPUT_TOO_LARGE", "TOOL_INPUT_INVALID"]) {
      remote.source.mockRejectedValue(new Error(code));
      await expect(startToolOperation(owner, f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ code, status: 422 });
    }
    remote.source.mockResolvedValue({ buffer: Buffer.from("broken audio"), mime: "audio/wav" });
    await expect(startToolOperation(owner, f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ code: "TOOL_AUDIO_DURATION_INVALID" });
    expect(await prisma.queueJob.count({ where: { executionId: f.request.requestId } })).toBe(0);
  });
  it("converges duplicate submissions, freezes settings, and persists silent text without inventing an asset", async () => {
    const f = await fixture();
    const [a, b] = await Promise.all([startToolOperation(owner, f.graphId, f.sourceId, f.request), startToolOperation(owner, f.graphId, f.sourceId, f.request)]);
    expect(a.id).toBe(b.id); expect(await prisma.queueJob.count({ where: { executionId: a.id } })).toBe(1);
    await prisma.editingTool.update({ where: { key: f.tool.key }, data: { defaults: { language: "en" } } });
    expect(await prisma.mediaOperation.findUnique({ where: { id: a.id } })).toMatchObject({ parameters: { tool: { defaults: { language: "ko" } } } });
    remote.execute.mockResolvedValue([{ name: "transcript", kind: "text", text: "" }]);
    const claim = await claimFixtureQueueJob(mediaOperationQueueHandler);
    const value = await mediaOperationQueueHandler.execute(claim.job, { lease: claim.lease, signal: new AbortController().signal, assertOwned: async () => {}, recordRemoteEvidence: async () => {} });
    await withQueueTransaction(tx => mediaOperationQueueHandler.settleTx(tx, claim.job, claim.lease, value));
    expect(await getToolOperation(owner, f.graphId, f.sourceId, a.id)).toMatchObject({ status: "completed", results: [{ name: "transcript", text: "", assetId: null }] });
    expect(await prisma.mediaAsset.count({ where: { sourceOperationId: a.id } })).toBe(0);
    expect(await prisma.generationGraphNode.findUnique({ where: { id: f.request.results[0].nodeId } })).toMatchObject({ config: { text: "", resultSource: { state: "completed" } } });
    expect(remote.execute.mock.calls[0][0].tool.defaults).toEqual({ language: "ko" });
    expect(await getConsoleJob(claim.job.id)).toMatchObject({ editingTool: { capability: "transcription", key: f.tool.key } });
    const history = await getHistory(new URLSearchParams({ type: "text" }), owner, { includeTools: true });
    expect(history.items).toMatchObject([{ id: a.id, type: "text", outputText: "", resultUrl: null, assetId: null, sourceAssetIds: [f.asset.id] }]);
    expect(JSON.stringify(history)).not.toContain("providerConfig");
    expect(await getToolTextHistory("foreign@example.com", a.id)).toBeNull();
    expect(await nodeExecutionService.list(owner, f.graphId, f.request.results[0].nodeId)).toMatchObject([{ executionId: a.id, mediaType: "text", outputText: "" }]);
    await setHistoryVisibility(owner, a.id, { type: "text", origin: "edit", hidden: true });
    expect((await getHistory(new URLSearchParams({ type: "text" }), owner, { includeTools: true })).items).toEqual([]);
    expect((await getHistory(new URLSearchParams({ type: "text", hidden: "true" }), owner, { includeTools: true })).items).toHaveLength(1);
  });
  it("uploads and publishes only foreground from legacy mask registrations and snapshots", async () => {
    const f = await fixture("background_removal");
    const legacyBindings = { foreground: "foreground", mask: "mask" };
    await prisma.editingTool.update({ where: { key: f.tool.key }, data: { outputBindings: legacyBindings } });
    const op = await startToolOperation(owner, f.graphId, f.sourceId, f.request);
    const stored = await prisma.mediaOperation.findUniqueOrThrow({ where: { id: op.id } });
    const parameters = stored.parameters as Prisma.JsonObject;
    expect((parameters.tool as Prisma.JsonObject).outputBindings).toEqual({ foreground: "foreground" });
    await prisma.mediaOperation.update({ where: { id: op.id }, data: { parameters: { ...parameters, tool: { ...(parameters.tool as Prisma.JsonObject), outputBindings: legacyBindings } } as Prisma.InputJsonValue } });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGZUAAAAASUVORK5CYII=", "base64");
    remote.execute.mockResolvedValue([{ name: "foreground", kind: "image", buffer: png, contentType: "image/png" }]);
    remote.images.mockResolvedValue([{ ...artifact(), type: "image", mimeType: "image/png", bytes: png.length, width: 1, height: 1, durationMs: null }]);
    const claim = await claimFixtureQueueJob(mediaOperationQueueHandler);
    const result = await mediaOperationQueueHandler.execute(claim.job, { lease: claim.lease, signal: new AbortController().signal, assertOwned: async () => {}, recordRemoteEvidence: async () => {} });
    expect(remote.images).toHaveBeenCalledTimes(1);
    expect(remote.images.mock.calls[0][0]).toBe(op.id);
    expect(remote.images.mock.calls[0][1]).toHaveLength(1);
    expect(remote.execute.mock.calls[0][0].tool.outputBindings).toEqual({ foreground: "foreground" });
    await withQueueTransaction(tx => mediaOperationQueueHandler.settleTx(tx, claim.job, claim.lease, result));
    expect(await prisma.mediaAsset.findMany({ where: { sourceOperationId: op.id }, select: { displayName: true } })).toEqual([{ displayName: "foreground" }]);
    expect(await prisma.mediaOperationOutput.findMany({ where: { operationId: op.id }, select: { portId: true } })).toEqual([{ portId: "tool_foreground" }]);
    const dto = await getToolOperation(owner, f.graphId, f.sourceId, op.id);
    expect(dto.status).toBe("completed"); expect(dto.results.map(item => item.name)).toEqual(["foreground"]);
    expect(await prisma.generationGraphNode.count({ where: { graphId: f.graphId } })).toBe(2);
    expect(await prisma.mediaAsset.findUnique({ where: { id: f.asset.id } })).not.toBeNull();
  });
  it("blocks operator redrive and reconciliation for tool executions without creating a new paid job", async () => {
    const f = await fixture(), op = await startToolOperation(owner, f.graphId, f.sourceId, f.request);
    const claim = await claimFixtureQueueJob(mediaOperationQueueHandler);
    await settleQueueFailure(claim.lease, mediaOperationQueueHandler, { code: "TOOL_FAILED", phase: "execute", disposition: "terminal", executionStopped: true });
    const entry = await prisma.queueDeadLetter.findFirstOrThrow({ where: { jobId: claim.job.id } });
    expect(await getConsoleCapabilities(entry.id)).toMatchObject({ redrive: { status: "blocked", reasons: ["QUEUE_TOOL_REDRIVE_UNSUPPORTED"] }, reconcile: { status: "blocked", reasons: ["QUEUE_RECONCILIATION_UNSUPPORTED"] } });
    await expect(withQueueTransaction(tx => cloneQueueSourceTx(tx, claim.job))).rejects.toMatchObject({ code: "QUEUE_TOOL_REDRIVE_UNSUPPORTED" });
    expect(await prisma.queueJob.count({ where: { executionId: op.id } })).toBe(1);
  });
  it("rolls back both outputs if either artifact is invalid and publishes the two named assets together", async () => {
    const f = await fixture("vocal_separation"), op = await startToolOperation(owner, f.graphId, f.sourceId, f.request);
    const claim = await claimFixtureQueueJob(mediaOperationQueueHandler);
    await expect(withQueueTransaction(tx => completeToolOperation(tx, op.id, [{ name: "vocals", artifact: artifact() },
      { name: "instrumental", artifact: { ...artifact(), type: "image" } }], claim.lease))).rejects.toMatchObject({ code: "TOOL_OUTPUT_INVALID" });
    expect(await prisma.mediaAsset.count({ where: { sourceOperationId: op.id } })).toBe(0);
    expect(await prisma.mediaOperationOutput.count({ where: { operationId: op.id } })).toBe(0);
    await withQueueTransaction(tx => completeToolOperation(tx, op.id, [{ name: "instrumental", artifact: artifact() }, { name: "vocals", artifact: artifact() }], claim.lease));
    const dto = await getToolOperation(owner, f.graphId, f.sourceId, op.id);
    expect(dto.status).toBe("completed"); expect(dto.results.map(r => r.name).sort()).toEqual(["instrumental", "vocals"]);
    expect(new Set(dto.results.map(r => r.assetId)).size).toBe(2);
    const graph=await generationGraphRepository.get(owner,f.graphId);
    const resaved=await generationGraphRepository.update(owner,f.graphId,{schemaVersion:3,expectedVersion:graph.version,title:"Completed tool results resaved",nodes:graph.nodes.map(node=>({...node,config:node.config as CanonicalJsonValue})),edges:graph.edges,groups:graph.groups,selectionChanges:[]});
    expect(resaved.nodes.filter(node=>dto.results.some(result=>result.nodeId===node.id)).map(node=>node.selectedOutputAssetId).sort()).toEqual(dto.results.map(result=>result.assetId).sort());
    const wrongSelection={...resaved,nodes:resaved.nodes.map(node=>node.id===dto.results[0].nodeId?{...node,selectedOutputAssetId:f.asset.id}:node)};
    await expect(generationGraphRepository.update(owner,f.graphId,{schemaVersion:3,expectedVersion:resaved.version,title:resaved.title,nodes:wrongSelection.nodes.map(node=>({...node,config:node.config as CanonicalJsonValue})),edges:wrongSelection.edges,groups:wrongSelection.groups,selectionChanges:[]})).rejects.toMatchObject({reason:"GRAPH_OUTPUT_INVALID"});
    expect(await prisma.mediaAsset.count({ where: { sourceOperationId: op.id, origin: "media_operation" } })).toBe(2);
    for (const result of dto.results) expect(await prisma.generationGraphNode.findUnique({ where: { id: result.nodeId } })).toMatchObject({ config: { assetId: result.assetId, resultSource: { state: "completed" } } });
    for (const result of dto.results) {
      expect(await nodeExecutionService.list(owner, f.graphId, result.nodeId!)).toMatchObject([{ executionId: op.id, mediaType: "audio", editingTool: { capability: "vocal_separation", key: f.tool.key } }]);
      expect(await nodeExecutionService.get(owner, f.graphId, result.nodeId!, op.id)).toMatchObject({ executionId: op.id, graphNodeId: result.nodeId, mediaType: "audio" });
    }
  });
  it("rejects foreign owners, stale requests and edited reservations; stale completion creates no result", async () => {
    const f = await fixture();
    await expect(startToolOperation("foreign@example.com", f.graphId, f.sourceId, f.request)).rejects.toMatchObject({ status: 404 });
    await expect(startToolOperation(owner, f.graphId, f.sourceId, { ...f.request, expectedGraphVersion: 99 })).rejects.toMatchObject({ code: "GRAPH_VERSION_CONFLICT" });
    const op = await startToolOperation(owner, f.graphId, f.sourceId, f.request), claim = await claimFixtureQueueJob(mediaOperationQueueHandler);
    await expect(startToolOperation(owner, f.graphId, f.sourceId, { ...f.request, sourceVersion: 9 })).rejects.toMatchObject({ code: "TOOL_REQUEST_CONFLICT" });
    const node = await prisma.generationGraphNode.findUniqueOrThrow({ where: { id: f.request.results[0].nodeId } });
    await prisma.generationGraphNode.update({ where: { id: node.id }, data: { config: { ...(node.config as object), text: "사용자가 입력" } } });
    expect(await withQueueTransaction(tx => completeToolOperation(tx, op.id, [{ name: "transcript", text: "late" }], claim.lease))).toBe("protected");
    expect(await prisma.generationGraphNode.findUnique({ where: { id: node.id } })).toMatchObject({ config: { text: "사용자가 입력" } });
    expect((await getToolOperation(owner, f.graphId, f.sourceId, op.id)).status).toBe("cancelled");
  });
  it("applies tool capacity in addition to the global edit pool and honors cancellation and lease fencing", async () => {
    const f = await fixture(), g = await fixture();
    const op = await startToolOperation(owner, f.graphId, f.sourceId, f.request);
    await startToolOperation(owner, g.graphId, g.sourceId, g.request);
    const claim = await claimFixtureQueueJob(mediaOperationQueueHandler);
    expect(await claimQueueJob(randomUUID())).toBeNull();
    await expect(withQueueTransaction(tx => completeToolOperation(tx, op.id, [{ name: "transcript", text: "late" }], { ...claim.lease, token: "wrong" }))).rejects.toThrow("MEDIA_OPERATION_LEASE_LOST");
    await cancelToolOperation(owner, f.graphId, f.sourceId, op.id);
    await expect(withQueueTransaction(tx => completeToolOperation(tx, op.id, [{ name: "transcript", text: "late" }], claim.lease))).rejects.toThrow("MEDIA_OPERATION_LEASE_LOST");
    expect(await prisma.mediaOperationOutput.count({ where: { operationId: op.id } })).toBe(0);
  });
  it("preserves a completed transcript against a stale position autosave", async () => {
    const f=await fixture(),op=await startToolOperation(owner,f.graphId,f.sourceId,f.request);
    const stale=await prisma.generationGraph.findUniqueOrThrow({where:{id:f.graphId},include:{nodes:true,edges:true}});
    const claim=await claimFixtureQueueJob(mediaOperationQueueHandler);
    await withQueueTransaction(tx=>completeToolOperation(tx,op.id,[{name:"transcript",text:"완료된 전사"}],claim.lease));
    const saved=await generationGraphRepository.update(owner,f.graphId,{expectedVersion:1,title:"Moved",schemaVersion:3,groups:[],selectionChanges:[],
      nodes:stale.nodes.map(node=>({id:node.id,kind:node.kind,configVersion:node.configVersion,config:node.config as CanonicalJsonValue,position:{x:node.x+10,y:node.y},selectedOutputAssetId:node.selectedOutputAssetId})),
      edges:stale.edges.map(edge=>({id:edge.id,sourceNodeId:edge.sourceNodeId,sourcePortId:edge.sourcePortId,targetNodeId:edge.targetNodeId,targetPortId:edge.targetPortId,sortOrder:edge.sortOrder}))});
    expect(saved.nodes.find(node=>node.id===f.request.results[0].nodeId)?.config).toMatchObject({text:"완료된 전사",resultSource:{state:"completed"}});
  });
});
