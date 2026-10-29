import { mappedReferenceImageModelFixture } from "@/test-utils/fixtures/runtime-model-catalog";
import { generationPayload } from "@/shared/model-catalog/generation-payload";
import { getGradioContract, gradioInputValues } from "@/shared/model-catalog/gradio-contract";
import { createNodeExecutionService } from "./node-execution-service";
import { defaultCinemaSettings } from "@/shared/cinema/cinema-contract";
const cinemaCatalogMock = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock("@/server/model-catalog/catalog-service", () => ({ getModelCatalog: cinemaCatalogMock }));
beforeEach(() => { cinemaCatalogMock.mockResolvedValue([]); });
import { builtinPromptPresets } from "@/shared/prompt-presets/builtin-prompt-presets";
import {
  NodeExecutionConfigError,
  NodeExecutionInputError,
  NodeExecutionStorageUnavailableError,
  NodeExecutionVersionConflictError,
} from "./node-execution-errors";
import type { NodeExecutionRepository, StoredNodeExecutionEdge } from "./node-execution-repository";

const generationConfig = {
  prompt: "stored prompt",
  modelKey: "model-a",
  parameters: {
    width: 1024,
    height: 768,
    imageCount: 1,
    steps: 8,
  },
};

function storedNode(kind = "generate.image") {
  return {
    id: "node-1",
    kind,
    configVersion: 1,
    config: generationConfig,
    graph: { version: 4, schemaVersion: 2 },
    incomingEdges: [],
  };
}

it.each(["image", "video", "audio"])("submits external %s with its reserved ID and transaction", async media => {
  const state = setup();
  vi.mocked(state.repository.getOwnedNode).mockResolvedValue(storedNode("generate." + media));
  const transaction = {} as import("@prisma/client").Prisma.TransactionClient;
  const commit = vi.fn(async (_snapshot, _kind, _modelKey, run) => run(transaction, "reserved"));
  await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }, undefined, { apiKeyId: "external-key", commit });
  const submit = media === "image" ? state.submitImage : media === "video" ? state.submitVideo : state.submitAudio;
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][0]).toMatchObject({ transaction, apiKeyId: "external-key", requestId: "reserved", graphNodeId: "node-1" });
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({ inputAssets: [] }), "generate." + media, "model-a", expect.any(Function));
});

it("rejects external browser execution before creating an operation", async () => {
  const state = setup();
  vi.mocked(state.repository.getOwnedNode).mockResolvedValue({ ...storedNode("edit.image.resize"), config: { parameters: { mode: "exact", width: 128, height: 128, maxEdge: 128, scalePct: 100, fit: "contain", padColor: "#00000000", format: "png", quality: 0.9 } } });
  const commit = vi.fn();
  await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }, undefined, { apiKeyId: "external-key", commit })).rejects.toMatchObject({ details: { node: ["BROWSER_ONLY"] } });
  expect(state.createOperation).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
});

function setup() {
  const repository = {
    getOwnedNode: vi.fn().mockResolvedValue(storedNode()),
    getAssets: vi.fn().mockResolvedValue([]),
    getRepeatSnapshot: vi.fn(),
    listExecutions: vi.fn().mockResolvedValue([]),
    findExecution: vi.fn(),
    cancelExecution: vi.fn(),
  } as unknown as NodeExecutionRepository;
  const validateImage = vi.fn().mockImplementation(async (payload) => ({ success: true, data: payload }));
  const validateVideo = vi.fn().mockImplementation(async (payload) => ({ success: true, data: payload }));
  const validateAudio = vi.fn().mockImplementation(async (payload) => ({ success: true, data: payload }));
  const submitImage = vi.fn().mockResolvedValue({ record: { id: "image-request", status: "pending", progress: 0 } });
  const submitVideo = vi.fn().mockResolvedValue({ record: { id: "video-request", status: "pending", progress: 0 } });
  const submitAudio = vi.fn().mockResolvedValue({ record: { id: "audio-request", status: "pending", progress: 0 } });
  const resolveAsset = vi.fn();
  const assertStorage = vi.fn();
  const createOperation = vi.fn().mockResolvedValue({
    id: "operation-1",
    graphId: "graph-1",
    graphNodeId: "node-1",
    type: "edit.image.resize",
    configVersion: 1,
    parameters: {},
    status: "pending",
    progress: 0,
    expectedOutputCount: 1,
    errorCode: null,
    outputAssetIds: [],
    inputs: [],
    createdAt: "2026-09-03T10:00:00.000Z",
    updatedAt: "2026-09-03T10:00:00.000Z",
    finishedAt: null,
  });
  const listNodeOperations = vi.fn().mockResolvedValue([]);
  const getOperation = vi.fn();
  const updateOperation = vi.fn();
  const cancelOperation = vi.fn();
  const hasBackgroundRemovalProcessor = vi.fn().mockResolvedValue(true);
  const hasVideoProcessor = vi.fn().mockResolvedValue(true);
  const startOperationWorker = vi.fn();
  const service = createNodeExecutionService({
    repository,
    validateImage: validateImage as never,
    validateVideo: validateVideo as never,
    validateAudio: validateAudio as never,
    submitImage,
    submitVideo,
    submitAudio,
    resolveAsset: resolveAsset as never,
    assertStorage,
    createOperation,
    listNodeOperations,
    getOperation,
    updateOperation,
    cancelOperation,
    hasBackgroundRemovalProcessor,
    hasVideoProcessor,
    startOperationWorker,
  });
  return {
    repository,
    validateImage,
    validateVideo,
    validateAudio,
    submitImage,
    submitVideo,
    submitAudio,
    resolveAsset,
    assertStorage,
    createOperation,
    listNodeOperations,
    getOperation,
    updateOperation,
    cancelOperation,
    hasBackgroundRemovalProcessor,
    hasVideoProcessor,
    startOperationWorker,
    service,
  };
}

describe("nodeExecutionService", () => {
  it("applies Cinema after resolving a connected prompt and reuses the first final payload without recomposition", async () => {
    cinemaCatalogMock.mockResolvedValue([{ type: "image", key: "model-a", providerConfig: { gradio_contract: {
      version: 1, apiName: "/generate", diagnostics: [], reviewed: true, output: null,
      inputs: [{ name: "description", label: "Prompt", kind: "string", canonical: "prompt", schema: { type: "string" }, required: true, nullable: false }],
    } } }]);
    const state = setup();
    const cinema = { ...defaultCinemaSettings(), lighting: "window" };
    const incomingEdges = [{ id: "text-edge", sourcePortId: "text", targetPortId: "prompt", sortOrder: 0, sourceNode: { id: "text-node", kind: "input.prompt", configVersion: 1, config: { text: "connected source" }, selectedOutputAssetId: null } }] as StoredNodeExecutionEdge[];
    const node = { ...storedNode(), config: { ...generationConfig, parameters: { ...generationConfig.parameters, dynamicParams: { description: "stale provider draft" } }, cinema, repeatCount: 3 }, incomingEdges };
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue(node);
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }, "cinema-first");
    const first = state.submitImage.mock.calls[0][0];
    expect(first.payload.prompt).toBe("connected source\n\nCinema direction: Soft natural window light.");
    expect(first.payload.dynamicParams.description).toBe(first.payload.prompt);
    expect(first.payload).not.toHaveProperty("cinema");
    expect(first.requestSnapshot.cinema).toMatchObject({ sourcePrompt: "connected source", finalPrompt: first.payload.prompt, settings: cinema });
    vi.mocked(state.repository.getRepeatSnapshot).mockResolvedValue({ status: "completed", requestParams: first.requestSnapshot });
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4, repeatOfExecutionId: "image-request", repeatIndex: 1 }, "cinema-second");
    expect(state.submitImage.mock.calls[1][0].payload).toEqual(first.payload);
    expect(state.submitImage.mock.calls[1][0].requestSnapshot.cinema).toEqual(first.requestSnapshot.cinema);
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({ ...node, config: { ...node.config, cinema: { ...cinema, lighting: "candle" } } });
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4, repeatOfExecutionId: "image-request", repeatIndex: 2 }, "cinema-third")).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID", details: { repeat: ["REPEAT_INPUT_CHANGED"] } });
    expect(state.submitImage).toHaveBeenCalledTimes(2);
  });
  it("keeps video Cinema in its admission/snapshot boundary and blocks promptless guidance", async () => {
    const state = setup();
    cinemaCatalogMock.mockResolvedValue([{ type: "video", key: "model-a", parameters: {} }]);
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({ ...storedNode("generate.video"), config: { ...generationConfig, cinema: { ...defaultCinemaSettings(), movement: "orbit" } } });
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }, "cinema-video");
    const submitted = state.submitVideo.mock.calls[0][0];
    expect(submitted.payload.prompt).toContain("Camera orbits around the subject");
    expect(submitted.requestSnapshot.cinema).toMatchObject({ sourcePrompt: "stored prompt", settings: { movement: "orbit" } });
    expect(submitted.payload).not.toHaveProperty("cinema");
    cinemaCatalogMock.mockResolvedValue([{ type: "video", key: "model-a", providerConfig: { gradio_contract: { version: 1, apiName: "/generate", diagnostics: [], reviewed: true, inputs: [], output: null } } }]);
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }, "promptless-video")).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID" });
    expect(state.submitVideo).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, defaultCinemaSettings()])("reuses an owner-scoped frozen snapshot with distinct iteration admissions and neutral Cinema %j", async cinema => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({ ...storedNode(), config: { ...generationConfig, ...(cinema ? { cinema } : {}), repeatCount: 4 } });
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }, cinema ? "neutral-first-key" : "first-key");
    const snapshot = state.submitImage.mock.calls[0][0].requestSnapshot;
    expect(snapshot.cinema).toBeUndefined();
    vi.mocked(state.repository.getRepeatSnapshot).mockResolvedValue({ status: "completed", requestParams: snapshot });
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4, repeatOfExecutionId: "image-request", repeatIndex: 1 }, cinema ? "neutral-second-key" : "second-key");
    expect(state.repository.getRepeatSnapshot).toHaveBeenCalledWith("owner@example.com", "graph-1", "node-1", "image-request");
    expect(state.submitImage.mock.calls[1][0].payload).toEqual(state.submitImage.mock.calls[0][0].payload);
    expect(state.submitImage.mock.calls[1][0].requestId).not.toBe(state.submitImage.mock.calls[0][0].requestId);
    expect(state.submitImage.mock.calls[1][0].payload).not.toHaveProperty("repeatCount");
    expect(state.submitImage.mock.calls[1][0].payload.imageCount).toBe(1);
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4, repeatOfExecutionId: "image-request", repeatIndex: 4 })).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID" });
    state.validateImage.mockImplementation(async payload => ({ success: true, data: { ...payload, steps: 999 } }));
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4, repeatOfExecutionId: "image-request", repeatIndex: 2 })).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID" });
    state.validateImage.mockImplementation(async payload => ({ success: true, data: payload }));
    for (const status of ["pending", "processing", "cancelled"] as const) {
      vi.mocked(state.repository.getRepeatSnapshot).mockResolvedValue({ status, requestParams: snapshot });
      await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4, repeatOfExecutionId: "image-request", repeatIndex: 2 })).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID" });
    }
    vi.mocked(state.repository.getRepeatSnapshot).mockResolvedValue({ status: "failed", requestParams: snapshot });
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({ ...storedNode(), config: { ...generationConfig, prompt: "changed", repeatCount: 4 } });
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4, repeatOfExecutionId: "image-request", repeatIndex: 2 })).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID" });
    expect(state.submitImage).toHaveBeenCalledTimes(2);
  });
  it.each([0, 101, 1.5])("rejects invalid repeat count %s without admission", async repeatCount => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({ ...storedNode(), config: { ...generationConfig, repeatCount } });
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 })).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID" });
    expect(state.submitImage).not.toHaveBeenCalled();
  });

  it.each(["generate.image", "generate.video"])("rejects existing image connections for a text-only %s preset before submitting", async kind => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({
      ...storedNode(kind), config: { ...generationConfig, promptPreset: {
        key: "personal", revision: 1, requiredInputs: { referenceImageCount: 0 }, recommendedParameters: {},
      } },
      incomingEdges: [{ id: "reference", sourcePortId: "image", targetPortId: kind === "generate.image" ? "primary" : "initImage", sortOrder: 0, createdAt: new Date(), sourceNodeId: "image",
        sourceNode: { id: "image", kind: "input.image", configVersion: 1, config: { assetId: "reference-asset" }, selectedOutputAssetId: null } }],
    });
    vi.mocked(state.repository.getAssets).mockResolvedValue([{ id: "reference-asset", ownerEmail: "owner@example.com", type: "image", status: "completed", mimeType: "image/png" }]);
    state.resolveAsset.mockResolvedValue({ url: "https://signed.example/reference", type: "image", mimeType: "image/png" });
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 })).rejects.toMatchObject({ code: "NODE_INPUT_UNSUPPORTED" });
    expect(state.submitImage).not.toHaveBeenCalled();
    expect(state.submitVideo).not.toHaveBeenCalled();
  });
  it.each([{}, { timestampMs: 0 }, { timestampMs: 1250 }, { timestampMs: 600_000 }])("admits frame extraction with its frozen output mode %j without a browser plan", async parameters => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({ ...storedNode("edit.video.extractFrames"), config: { parameters }, incomingEdges: [{
      id: "video-reference", sourcePortId: "video", targetPortId: "video", sortOrder: 0, createdAt: new Date(), sourceNodeId: "input", sourceNode: {
        id: "input", kind: "input.video", configVersion: 1, config: { assetId: "video-reference" }, selectedOutputAssetId: null,
      },
    }] });
    vi.mocked(state.repository.getAssets).mockResolvedValue([{ id: "video-reference", ownerEmail: "owner@example.com", type: "video", status: "completed", mimeType: "video/mp4" }]);
    state.resolveAsset.mockResolvedValue({ type: "video", url: "https://signed.example/reference", mimeType: "video/mp4" });
    const result = await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 });
    expect(state.createOperation).toHaveBeenCalledWith("owner@example.com", expect.objectContaining({
      type: "edit.video.extractFrames", expectedOutputCount: "timestampMs" in parameters ? 1 : 2, parameters,
      inputs: [{ assetId: "video-reference", portId: "video", sortOrder: 0 }],
    }));
    expect(result.plan).toBeUndefined();
    expect(state.startOperationWorker).toHaveBeenCalledOnce();
    state.hasVideoProcessor.mockResolvedValue(false);
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 })).rejects.toThrow("PROCESSOR_UNAVAILABLE");
    expect(state.createOperation).toHaveBeenCalledOnce();
  });
  it.each([-1, 600_001, 1.25, NaN, Infinity, -Infinity, null, "1250"])("rejects invalid frame timestamp %s before admission", async timestampMs => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({ ...storedNode("edit.video.extractFrames"), config: { parameters: { timestampMs } } });
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }))
      .rejects.toMatchObject({ code: "NODE_CONFIG_INVALID" });
    expect(state.createOperation).not.toHaveBeenCalled();
    expect(state.startOperationWorker).not.toHaveBeenCalled();
  });
  it.each(["startFrame", "endFrame", "frame"])("freezes the exact %s reference from a multi-port node", async sourcePortId => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({
      ...storedNode(), incomingEdges: [{
        id: "reference", sourcePortId, targetPortId: "primary", sortOrder: 0, createdAt: new Date(),
        sourceNodeId: "frames", sourceNode: { id: "frames", kind: "edit.video.extractFrames", configVersion: 1,
          config: { parameters: sourcePortId === "frame" ? { timestampMs: 1250 } : {} }, selectedOutputAssetId: "startFrame", outputs: [
            { portId: "startFrame", sortOrder: 0, assetId: "startFrame" },
            { portId: "endFrame", sortOrder: 0, assetId: "endFrame" },
            { portId: "frame", sortOrder: 0, assetId: "frame" },
          ] },
      }],
    });
    vi.mocked(state.repository.getAssets).mockResolvedValue([{ id: sourcePortId, ownerEmail: "owner@example.com",
      type: "image", status: "completed", mimeType: "image/png" }]);
    state.resolveAsset.mockResolvedValue({ url: `https://signed.example/${sourcePortId}`, type: "image", mimeType: "image/png" });
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 });
    expect(state.submitImage.mock.calls[0][0].requestSnapshot.inputAssets).toEqual([
      { assetId: sourcePortId, portId: "primary", sortOrder: 0 },
    ]);
    expect(state.submitImage.mock.calls[0][0].payload.initImages).toEqual([`https://signed.example/${sourcePortId}`]);
  });
  it.each(builtinPromptPresets)("submits $key once with edited final prompt and frozen provenance outside provider settings", async preset => {
    const state = setup();
    const promptPreset = { key: preset.key, revision: 7, builtinRevision: 1, requiredInputs: preset.requiredInputs, recommendedParameters: preset.recommendedParameters };
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({
      ...storedNode(), config: { ...generationConfig, prompt: "편집한 최종 프롬프트", promptPreset,
        promptPresetState: { name: preset.name, appliedPrompt: preset.prompt } },
      incomingEdges: [{ id: "reference", sourcePortId: "image", targetPortId: "primary", sortOrder: 0, createdAt: new Date(), sourceNodeId: "image",
        sourceNode: { id: "image", kind: "input.image", configVersion: 1, config: { assetId: "reference-asset" }, selectedOutputAssetId: null } }],
    });
    vi.mocked(state.repository.getAssets).mockResolvedValue([{ id: "reference-asset", ownerEmail: "owner@example.com", type: "image", status: "completed", mimeType: "image/png" }]);
    state.resolveAsset.mockResolvedValue({ url: "https://signed.example/reference", type: "image", mimeType: "image/png" });
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 });
    expect(state.submitImage).toHaveBeenCalledOnce();
    const submitted = state.submitImage.mock.calls[0][0];
    expect(submitted.payload).toMatchObject({ prompt: "편집한 최종 프롬프트", imageCount: 1, initImages: ["https://signed.example/reference"], promptPreset });
    expect(submitted.requestSnapshot).toMatchObject({ prompt: "편집한 최종 프롬프트", promptPreset, inputAssets: [{ assetId: "reference-asset", portId: "primary", sortOrder: 0 }] });
    expect(submitted.payload.promptPresetState).toEqual({ name: preset.name, appliedPrompt: preset.prompt });
    expect(submitted.requestSnapshot.promptPresetState).toEqual(submitted.payload.promptPresetState);
    expect(submitted.payload.dynamicParams ?? {}).not.toHaveProperty("promptPresetState");
    expect(submitted.payload.dynamicParams ?? {}).not.toHaveProperty("promptPreset");
  });
  it.each([
    "edit.image.annotation", "edit.image.removeBackground", "edit.image.splitGrid",
    "edit.image.gif", "edit.video.frameGrab", "edit.video.easeCurve",
  ])("does not submit a retired %s node from an existing Space", async (kind) => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue(storedNode(kind));
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    })).rejects.toBeInstanceOf(NodeExecutionConfigError);
    expect(state.createOperation).not.toHaveBeenCalled();
    expect(state.submitImage).not.toHaveBeenCalled();
  });
  it("reuses a Node generation for the same idempotency key and payload", async () => {
    const state = setup();
    await state.service.execute(
      "owner@example.com",
      "graph-1",
      "node-1",
      { expectedGraphVersion: 4 },
      "node-retry-key",
    );
    const requestId = state.submitImage.mock.calls[0]?.[0]?.requestId;

    const retry = await state.service.execute(
      "owner@example.com",
      "graph-1",
      "node-1",
      { expectedGraphVersion: 4 },
      "node-retry-key",
    );

    expect(state.submitImage).toHaveBeenCalledTimes(1);
    expect(retry.record).toMatchObject({ id: requestId, status: "pending" });
  });

  it("uses the same single-pass Constructor output and ignores paused variable edges", async () => {
    const state = setup();
    const source = (id: string, kind: string, config: Record<string, unknown>) => ({ id, kind, config, configVersion: 1, selectedOutputAssetId: null });
    const edge = (node: ReturnType<typeof source>, targetPortId = "text", hasPause = false): StoredNodeExecutionEdge => ({
      id: `edge-${node.id}`, sourceNodeId: node.id, sourceNode: node, sourcePortId: "text", targetPortId, hasPause, sortOrder: 0, createdAt: new Date(),
    });
    const constructor = source("constructor", "process.promptConstructor", { template: "@cat / @cat_long / @missing" });
    const named = source("named", "input.prompt", { variableName: "cat", text: "@cat_long" });
    const inline = source("inline", "input.prompt", { text: '<var="cat_long">fox</var>' });
    const paused = source("paused", "input.prompt", { variableName: "cat_long", text: "wrong" });
    const target = { ...storedNode(), incomingEdges: [edge(constructor, "prompt")] };
    vi.mocked(state.repository.getOwnedNode).mockImplementation(async (_owner, _graph, id) => {
      if (id === constructor.id) return { ...constructor, graph: target.graph, incomingEdges: [edge(named), edge(inline), edge(paused, "text", true)] };
      if (id === named.id || id === inline.id) return { ...(id === named.id ? named : inline), graph: target.graph, incomingEdges: [] };
      return target;
    });
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 });
    expect(state.validateImage).toHaveBeenCalledWith(expect.objectContaining({ prompt: "@cat_long / fox / @missing", inputPrompt: "@cat_long / fox / @missing" }));
    expect(state.submitImage.mock.calls[0]?.[0]?.requestSnapshot).toMatchObject({
      promptProvenance: { connectedPrompt: "@cat_long / fox / @missing", sources: [{
        nodeId: "constructor", kind: "process.promptConstructor", sources: [
          { nodeId: "named", text: "@cat_long" }, { nodeId: "inline", text: '<var="cat_long">fox</var>' },
        ],
      }] },
    });
    expect(state.repository.getOwnedNode).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), "paused");
  });
  it("rejects client-supplied prompt, model, parameters and source URLs", async () => {
    const { repository, service } = setup();
    await expect(service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
      prompt: "attacker prompt",
      initImage: "https://attacker.example/image.png",
    })).rejects.toBeInstanceOf(NodeExecutionInputError);
    expect(repository.getOwnedNode).not.toHaveBeenCalled();
  });

  it("preserves a mapped audio edge's slot index in both payload and durable Graph snapshot",async()=>{
    const {repository,resolveAsset,validateVideo,submitVideo,service}=setup();
    vi.mocked(repository.getOwnedNode).mockResolvedValue({...storedNode("generate.video"),incomingEdges:[{
      id:"track",sourcePortId:"audio",targetPortId:"audio-field-tracks",sortOrder:2,createdAt:new Date(),sourceNodeId:"audio",
      sourceNode:{id:"audio",kind:"input.audio",configVersion:1,config:{assetId:"third"},selectedOutputAssetId:null}
    }]});
    vi.mocked(repository.getAssets).mockResolvedValue([{id:"third",ownerEmail:"owner@example.com",type:"audio",status:"completed",mimeType:"audio/wav"}]);
    resolveAsset.mockResolvedValue({url:"https://signed.example/third.wav"});
    await service.execute("owner@example.com","graph-1","node-1",{expectedGraphVersion:4});
    expect(validateVideo).toHaveBeenCalledWith(expect.objectContaining({fileInputs:{tracks:[null,null,"https://signed.example/third.wav"]}}));
    expect(submitVideo).toHaveBeenCalledWith(expect.objectContaining({requestSnapshot:expect.objectContaining({inputAssets:[{assetId:"third",portId:"audio-field-tracks",sortOrder:2}]})}));
  });
  it("resolves a typed image asset transiently and persists only its stable ID snapshot", async () => {
    const { repository, resolveAsset, validateImage, submitImage, service } = setup();
    vi.mocked(repository.getOwnedNode).mockResolvedValue({
      ...storedNode(),
      incomingEdges: [{
        id: "edge-1",
        sourcePortId: "image",
        targetPortId: "primary",
        sortOrder: 0,
        createdAt: new Date(),
        sourceNodeId: "input-1",
        sourceNode: {
          id: "input-1",
          kind: "input.image",
          configVersion: 1,
          config: { assetId: "asset-1" },
          selectedOutputAssetId: null,
        },
      }],
    });
    vi.mocked(repository.getAssets).mockResolvedValue([{
      id: "asset-1",
      ownerEmail: "owner@example.com",
      type: "image",
      status: "completed",
      mimeType: "image/png",
    }]);
    resolveAsset.mockResolvedValue({ url: "https://signed.example/input.png" });

    await service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    });

    expect(validateImage).toHaveBeenCalledWith(expect.objectContaining({
      prompt: "stored prompt",
      initImages: ["https://signed.example/input.png"],
    }));
    expect(submitImage).toHaveBeenCalledWith(expect.objectContaining({
      graphNodeId: "node-1",
      requestSnapshot: expect.objectContaining({
        initImages: [],
        inputAssets: [{ assetId: "asset-1", portId: "primary", sortOrder: 0 }],
      }),
    }));
    expect(JSON.stringify(submitImage.mock.calls[0]?.[0].requestSnapshot)).not.toContain("signed.example");
  });

  it.each([
    ["generate.video", "video", "submitVideo"],
    ["generate.audio", "audio", "submitAudio"],
  ] as const)("dispatches %s through the matching application service", async (kind, mediaType, submitKey) => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({
      ...storedNode(kind),
      config: {
        prompt: "media prompt",
        modelKey: "model-a",
        parameters: kind === "generate.video"
          ? { aspectRatio: "16:9", resolution: 720, durationSec: 3, fps: 16, steps: 6, guidanceScale: 1 }
          : { voice: "default", speed: 1 },
      },
    });

    const result = await state.service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    });

    expect(state.assertStorage).toHaveBeenCalledWith(mediaType);
    expect(state[submitKey]).toHaveBeenCalledWith(expect.objectContaining({ graphNodeId: "node-1" }));
    expect(result.record.id).toContain(mediaType);
  });

  it("uses the connected prompt Node instead of client or stale generation config", async () => {
    const { repository, validateAudio, service } = setup();
    const model={type:"audio",key:"model-a",parameters:{"hf:dialogue":{required:true,binding:{source:"hf_space",parameterName:"dialogue",kind:"string",valueType:"string",schema:{type:"string"},order:0,canonicalKey:"prompt"}}},providerConfig:{api_name:"/speak",output:{media:"audio",path:[0],multiple:false}}};
    cinemaCatalogMock.mockResolvedValue([model]);
    vi.mocked(repository.getOwnedNode).mockResolvedValue({
      ...storedNode("generate.audio"),
      config:{...generationConfig,parameters:{dynamicParams:{"hf:dialogue":"stale script"}}},
      incomingEdges: [{
        id: "edge-prompt",
        sourcePortId: "text",
        targetPortId: "prompt",
        sortOrder: 0,
        createdAt: new Date(),
        sourceNodeId: "prompt-1",
        sourceNode: {
          id: "prompt-1",
          kind: "input.prompt",
          configVersion: 1,
          config: { text: "connected prompt" },
          selectedOutputAssetId: null,
        },
      }],
    });

    await service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    });
    expect(validateAudio).toHaveBeenCalledWith(expect.objectContaining({ prompt: "connected prompt",dynamicParams:{"hf:dialogue":"connected prompt"} }));
    const payload=validateAudio.mock.calls[0][0];
    expect(gradioInputValues(getGradioContract(model)!,generationPayload(model as Parameters<typeof generationPayload>[0],payload) as Record<string,unknown>)).toEqual({dialogue:"connected prompt"});
  });

  it("uses the saved transcript as a downstream prompt without following its audio provenance edge", async () => {
    const state = setup();
    const config = { text: "완료된 전사를 사용", resultSource: { nodeId: "original-audio", executionId: "tool-run", portId: "tool_transcript", index: 0, state: "completed" } };
    const target = { ...storedNode(), incomingEdges: [{
      id: "use-transcript", sourceNodeId: "transcript", sourcePortId: "text", targetPortId: "prompt", sortOrder: 0, createdAt: new Date(),
      sourceNode: { id: "transcript", kind: "input.prompt", configVersion: 1, config, selectedOutputAssetId: null },
    }] };
    const transcript = { id: "transcript", kind: "input.prompt", configVersion: 1, config, graph: target.graph, incomingEdges: [{
      id: "provenance", sourceNodeId: "original-audio", sourcePortId: "tool_transcript", targetPortId: "text", sortOrder: 0, createdAt: new Date(),
      sourceNode: { id: "original-audio", kind: "input.audio", configVersion: 1, config: { assetId: "audio" }, selectedOutputAssetId: null },
    }] };
    vi.mocked(state.repository.getOwnedNode).mockImplementation(async (_owner, _graph, id) => id === "transcript" ? transcript : target);
    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 });
    expect(state.submitImage.mock.calls[0][0].payload.prompt).toBe("완료된 전사를 사용");
  });

  it.each(["input.image", "edit.image.splitGrid"])("resolves media references from %s and chained prompts", async (sourceKind) => {
    const state = setup();
    const target = {
      ...storedNode(),
      incomingEdges: [
        {
          id: "edge-image-use", sourcePortId: "image", targetPortId: "primary", sortOrder: 0, createdAt: new Date(), sourceNodeId: "relay-image",
          sourceNode: { id: "relay-image", kind: "input.image", configVersion: 1, config: { assetId: "local-image" }, selectedOutputAssetId: null },
        },
        {
          id: "edge-prompt-use", sourcePortId: "text", targetPortId: "prompt", sortOrder: 0, createdAt: new Date(), sourceNodeId: "relay-prompt",
          sourceNode: { id: "relay-prompt", kind: "input.prompt", configVersion: 1, config: { text: "local prompt" }, selectedOutputAssetId: null },
        },
      ],
    };
    const relayImage = {
      id: "relay-image", kind: "input.image", configVersion: 1, config: { assetId: "local-image" }, graph: target.graph,
      incomingEdges: [{
        id: "edge-image-pass", sourcePortId: sourceKind === "input.image" ? "image" : "images", targetPortId: "reference", sortOrder: 0, createdAt: new Date(), sourceNodeId: "root-image",
        sourceNode: { id: "root-image", kind: sourceKind, configVersion: 1, config: { assetId: "root-image-asset" }, selectedOutputAssetId: "root-image-asset" },
      }],
    };
    const relayPrompt = {
      id: "relay-prompt", kind: "input.prompt", configVersion: 1, config: { text: "local prompt" }, graph: target.graph,
      incomingEdges: [{
        id: "edge-prompt-pass", sourcePortId: "text", targetPortId: "text", sortOrder: 0, createdAt: new Date(), sourceNodeId: "root-prompt",
        sourceNode: { id: "root-prompt", kind: "input.prompt", configVersion: 1, config: { text: "root prompt" }, selectedOutputAssetId: null },
      }],
    };
    vi.mocked(state.repository.getOwnedNode).mockImplementation(async (_owner, _graph, nodeId) => {
      if (nodeId === "relay-image") return relayImage;
      if (nodeId === "relay-prompt") return relayPrompt;
      return target;
    });
    vi.mocked(state.repository.getAssets).mockResolvedValue([{
      id: sourceKind === "input.image" ? "root-image-asset" : "local-image", ownerEmail: "owner@example.com", type: "image", status: "completed", mimeType: "image/png",
    }]);
    state.resolveAsset.mockResolvedValue({ url: "https://signed.example/root.png" });

    await state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 });

    expect(state.validateImage).toHaveBeenCalledWith(expect.objectContaining({
      prompt: "root prompt",
      initImages: ["https://signed.example/root.png"],
    }));
    expect(state.resolveAsset).toHaveBeenCalledWith("owner@example.com", sourceKind === "input.image" ? "root-image-asset" : "local-image");
  });

  it("snapshots an execution's fixed result instead of traversing its producer", async () => {
    const state = setup();
    const target = {...storedNode(),incomingEdges:[{id:"fixed-edge",sourcePortId:"image",targetPortId:"primary",sortOrder:0,createdAt:new Date(),sourceNodeId:"result",
      sourceNode:{id:"result",kind:"input.image",configVersion:1,config:{assetId:"fixed",resultSource:{nodeId:"producer",executionId:"old"}},selectedOutputAssetId:null}}]};
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue(target);
    vi.mocked(state.repository.getAssets).mockResolvedValue([{id:"fixed",ownerEmail:"owner@example.com",type:"image",status:"completed",mimeType:"image/png"}]);
    state.resolveAsset.mockResolvedValue({url:"https://signed.example/fixed.png"});
    await state.service.execute("owner@example.com","graph-1","node-1",{expectedGraphVersion:4});
    expect(state.repository.getOwnedNode).toHaveBeenCalledTimes(1);
    expect(state.validateImage).toHaveBeenCalledWith(expect.objectContaining({initImages:["https://signed.example/fixed.png"]}));
  });
  it("rejects hidden Resize even with a preserved cell slice and visual Split reference", async () => {
    const state = setup();
    const cell = {
      id: "cell", kind: "input.image", configVersion: 1, config: { assetId: "slice-2" }, selectedOutputAssetId: null,
    };
    const target = {
      ...storedNode("edit.image.resize"),
      config: { parameters: { mode: "scale", width: 512, height: 512, maxEdge: 8192, scalePct: 100, fit: "contain", padColor: "#00000000", format: "png", quality: 0.92 } },
      incomingEdges: [{
        id: "cell-use", sourceNodeId: "cell", sourceNode: cell, sourcePortId: "image", targetPortId: "image", sortOrder: 0, createdAt: new Date(),
      }],
    };
    vi.mocked(state.repository.getOwnedNode).mockImplementation(async (_owner, _graph, nodeId) => nodeId === "cell" ? {
      ...cell, graph: target.graph, incomingEdges: [{
        id: "split-reference", sourceNodeId: "split", sourcePortId: "images", targetPortId: "reference", sortOrder: 0, createdAt: new Date(),
        sourceNode: { id: "split", kind: "edit.image.splitGrid", configVersion: 1, config: {}, selectedOutputAssetId: "slice-1" },
      }],
    } : target);
    vi.mocked(state.repository.getAssets).mockResolvedValue([
      { id: "slice-2", ownerEmail: "owner@example.com", type: "image", status: "completed", mimeType: "image/png" },
    ]);
    state.resolveAsset.mockResolvedValue({ url: "https://signed.example/slice-2.png", bytes: "1024", width: 512, height: 512 });

    const original = structuredClone(target);
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }))
      .rejects.toMatchObject({ code: "NODE_CONFIG_INVALID", details: { node: ["NODE_TYPE_UNAVAILABLE"] } });
    expect(state.createOperation).not.toHaveBeenCalled();
    expect(state.repository.getAssets).not.toHaveBeenCalled();
    expect(target).toEqual(original);
  });

  it("rejects a cyclic Input chain instead of falling back to a local asset", async () => {
    const state = setup();
    const target = {
      ...storedNode(),
      incomingEdges: [{
        id: "edge-image-use", sourcePortId: "image", targetPortId: "primary", sortOrder: 0, createdAt: new Date(), sourceNodeId: "relay-image",
        sourceNode: { id: "relay-image", kind: "input.image", configVersion: 1, config: { assetId: "local-image" }, selectedOutputAssetId: null },
      }],
    };
    const relay = {
      id: "relay-image", kind: "input.image", configVersion: 1, config: { assetId: "local-image" }, graph: target.graph,
      incomingEdges: [{
        id: "edge-image-cycle", sourcePortId: "image", targetPortId: "reference", sortOrder: 0, createdAt: new Date(), sourceNodeId: "relay-image",
        sourceNode: { id: "relay-image", kind: "input.image", configVersion: 1, config: { assetId: "local-image" }, selectedOutputAssetId: null },
      }],
    };
    vi.mocked(state.repository.getOwnedNode).mockImplementation(async (_owner, _graph, nodeId) =>
      nodeId === "relay-image" ? relay : target,
    );

    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    })).rejects.toMatchObject({
      code: "NODE_INPUT_INVALID",
      details: expect.objectContaining({ reason: "INPUT_PASS_THROUGH_CYCLE" }),
    });
    expect(state.resolveAsset).not.toHaveBeenCalled();
  });

  it("checks Graph version and durable storage before submission", async () => {
    const { repository, assertStorage, submitImage, service } = setup();
    await expect(service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 3,
    })).rejects.toBeInstanceOf(NodeExecutionVersionConflictError);
    expect(assertStorage).not.toHaveBeenCalled();

    vi.mocked(repository.getOwnedNode).mockResolvedValue(storedNode());
    assertStorage.mockImplementation(() => { throw new NodeExecutionStorageUnavailableError(); });
    await expect(service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    })).rejects.toBeInstanceOf(NodeExecutionStorageUnavailableError);
    expect(submitImage).not.toHaveBeenCalled();
  });

  it("rejects hidden Resize before inspecting image or canvas limits", async () => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({
      ...storedNode("edit.image.resize"),
      config: { parameters: { mode: "scale", width: 1024, height: 1024, maxEdge: 8192, scalePct: 800, fit: "contain", padColor: "#00000000", format: "png", quality: 0.92 } },
      incomingEdges: [{
        id: "edge-image", sourcePortId: "image", targetPortId: "image", sortOrder: 0,
        createdAt: new Date(), sourceNodeId: "input-1",
        sourceNode: {
          id: "input-1", kind: "input.image", configVersion: 1,
          config: { assetId: "asset-1" }, selectedOutputAssetId: null,
        },
      }],
    });
    vi.mocked(state.repository.getAssets).mockResolvedValue([
      { id: "asset-1", ownerEmail: "owner@example.com", type: "image", status: "completed", mimeType: "image/png" },
    ]);
    state.resolveAsset.mockResolvedValue({
      url: "https://signed.example/input.png", bytes: "1048576", width: 4096, height: 4096,
    });

    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    })).rejects.toMatchObject({
      code: "NODE_CONFIG_INVALID",
      details: { node: ["NODE_TYPE_UNAVAILABLE"] },
    });
    expect(state.createOperation).not.toHaveBeenCalled();
    expect(state.resolveAsset).not.toHaveBeenCalled();
  });

  it("rejects hidden Stitch despite valid typed clips and an optional soundtrack", async () => {
    const state = setup();
    const sourceNode = (id: string, kind: "input.video" | "input.audio", assetId: string) => ({
      id,
      kind,
      configVersion: 1,
      config: { assetId },
      selectedOutputAssetId: null,
    });
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({
      ...storedNode("edit.video.stitch"),
      config: { parameters: { repeat: 2, stripAudio: false } },
      incomingEdges: [
        {
          id: "edge-clip-b", sourcePortId: "video", targetPortId: "clips", sortOrder: 1,
          createdAt: new Date(), sourceNodeId: "input-b", sourceNode: sourceNode("input-b", "input.video", "video-b"),
        },
        {
          id: "edge-soundtrack", sourcePortId: "audio", targetPortId: "soundtrack", sortOrder: 0,
          createdAt: new Date(), sourceNodeId: "input-audio", sourceNode: sourceNode("input-audio", "input.audio", "audio-1"),
        },
        {
          id: "edge-clip-a", sourcePortId: "video", targetPortId: "clips", sortOrder: 0,
          createdAt: new Date(), sourceNodeId: "input-a", sourceNode: sourceNode("input-a", "input.video", "video-a"),
        },
      ],
    });
    vi.mocked(state.repository.getAssets).mockResolvedValue([
      { id: "video-a", ownerEmail: "owner@example.com", type: "video", status: "completed", mimeType: "video/mp4" },
      { id: "video-b", ownerEmail: "owner@example.com", type: "video", status: "completed", mimeType: "video/mp4" },
      { id: "audio-1", ownerEmail: "owner@example.com", type: "audio", status: "completed", mimeType: "audio/mpeg" },
    ]);
    state.resolveAsset.mockImplementation(async (_owner: string, assetId: string) => ({
      id: assetId,
      type: assetId.startsWith("video") ? "video" : "audio",
      mimeType: assetId.startsWith("video") ? "video/mp4" : "audio/mpeg",
      bytes: "1048576",
      width: assetId.startsWith("video") ? 1280 : null,
      height: assetId.startsWith("video") ? 720 : null,
      durationMs: assetId === "video-a" ? 2_000 : assetId === "video-b" ? 3_000 : 10_000,
      url: `https://signed.example/${assetId}`,
    }));

    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    })).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID", details: { node: ["NODE_TYPE_UNAVAILABLE"] } });
    expect(state.createOperation).not.toHaveBeenCalled();
    expect(state.startOperationWorker).not.toHaveBeenCalled();
    expect(state.repository.getAssets).not.toHaveBeenCalled();
  });

  it.each([
    ["edit.video.stitch", ["edge-b", "edge-a"]],
    ["edit.video.stitch", ["edge-soundtrack", "stale-edge", "asset-a", "input-a", "edge-b", "edge-b"]],
  ] as const)("rejects hidden %s before traversing saved filmstrip order (%j)", async (kind, clipOrder) => {
    const state = setup();
    const type = "video";
    const portId = "clips";
    const mimeType = "video/mp4";
    const edges: StoredNodeExecutionEdge[] = ["a", "b", "c"].map((suffix, sortOrder) => ({
      id: `edge-${suffix}`, sourcePortId: type, targetPortId: portId, sortOrder,
      createdAt: new Date(), sourceNodeId: `input-${suffix}`,
      sourceNode: {
        id: `input-${suffix}`, kind: `input.${type}`, configVersion: 1,
        config: { assetId: `asset-${suffix}` }, selectedOutputAssetId: null,
      },
    }));
    edges.push({
      id: "edge-soundtrack", sourcePortId: "audio", targetPortId: "soundtrack", sortOrder: 0,
      createdAt: new Date(), sourceNodeId: "input-audio",
      sourceNode: { id: "input-audio", kind: "input.audio", configVersion: 1, config: { assetId: "audio-1" }, selectedOutputAssetId: null },
    });
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({
      ...storedNode(kind),
      config: { parameters: { clipOrder: [...clipOrder] } },
      incomingEdges: edges,
    });
    vi.mocked(state.repository.getAssets).mockResolvedValue([
      ...["a", "b", "c"].map((suffix) => ({
        id: `asset-${suffix}`, ownerEmail: "owner@example.com", type: type as "image" | "video",
        status: "completed" as const, mimeType,
      })),
      { id: "audio-1", ownerEmail: "owner@example.com", type: "audio" as const, status: "completed" as const, mimeType: "audio/mpeg" },
    ]);
    state.resolveAsset.mockImplementation(async (_owner: string, assetId: string) => ({
      url: `https://signed.example/${assetId}`, mimeType: assetId === "audio-1" ? "audio/mpeg" : mimeType,
      bytes: "256", width: 16, height: 16, durationMs: 1_000,
    }));
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", { expectedGraphVersion: 4 }))
      .rejects.toMatchObject({ code: "NODE_CONFIG_INVALID", details: { node: ["NODE_TYPE_UNAVAILABLE"] } });
    expect(state.createOperation).not.toHaveBeenCalled();
    expect(state.startOperationWorker).not.toHaveBeenCalled();
    expect(state.repository.getAssets).not.toHaveBeenCalled();
  });

  it("rejects hidden Trim before verifying its saved interval against the source", async () => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue({
      ...storedNode("edit.video.trim"),
      config: { parameters: { startMs: 1_000, endMs: 5_000, stripAudio: false } },
      incomingEdges: [{
        id: "edge-video", sourcePortId: "video", targetPortId: "video", sortOrder: 0,
        createdAt: new Date(), sourceNodeId: "input-video",
        sourceNode: {
          id: "input-video", kind: "input.video", configVersion: 1,
          config: { assetId: "video-a" }, selectedOutputAssetId: null,
        },
      }],
    });
    vi.mocked(state.repository.getAssets).mockResolvedValue([
      { id: "video-a", ownerEmail: "owner@example.com", type: "video", status: "completed", mimeType: "video/mp4" },
    ]);
    state.resolveAsset.mockResolvedValue({
      id: "video-a", type: "video", mimeType: "video/mp4", bytes: "1024",
      width: 640, height: 360, durationMs: 4_000, url: "https://signed.example/video-a",
    });

    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    })).rejects.toMatchObject({
      code: "NODE_CONFIG_INVALID",
      details: { node: ["NODE_TYPE_UNAVAILABLE"] },
    });
    expect(state.createOperation).not.toHaveBeenCalled();
    expect(state.resolveAsset).not.toHaveBeenCalled();
  });

  it("rejects execution of a saved Audio Edit node without creating an operation", async () => {
    const state = setup();
    vi.mocked(state.repository.getOwnedNode).mockResolvedValue(storedNode("edit.audio.basic"));
    await expect(state.service.execute("owner@example.com", "graph-1", "node-1", {
      expectedGraphVersion: 4,
    })).rejects.toMatchObject({ code: "NODE_CONFIG_INVALID" });
    expect(state.createOperation).not.toHaveBeenCalled();
    expect(state.repository.getAssets).not.toHaveBeenCalled();
  });

  it("reads the durable node selection after completed history while retaining owner scope", async () => {
    const { repository, service } = setup();
    const original = await repository.getOwnedNode("owner@example.com", "graph-1", "node-1");
    vi.mocked(repository.getOwnedNode).mockResolvedValueOnce({ ...original, selectedOutputAssetId: null })
      .mockResolvedValueOnce({ ...original, selectedOutputAssetId: "durable" });
    vi.mocked(repository.listExecutions).mockResolvedValue([{
      executionId: "r", mediaType: "video", graphNodeId: "node-1", status: "completed", progress: 100,
      errorMessage: null, modelKey: "any-model", createdAt: new Date(), outputs: [],
    }]);
    const result = await service.list("owner@example.com", "graph-1", "node-1");
    expect(result[0].selectedOutputAssetId).toBe("durable");
    expect(repository.getOwnedNode).toHaveBeenLastCalledWith("owner@example.com", "graph-1", "node-1");
  });

  it("returns provider-neutral execution DTOs and delegates cancellation", async () => {
    const { repository, service } = setup();
    const record = {
      executionId: "request-1",
      mediaType: "image" as const,
      graphNodeId: "node-1",
      status: "failed" as const,
      progress: 0,
      errorMessage: "raw provider response",
      modelKey: "model-a",
      createdAt: new Date("2026-09-03T10:00:00.000Z"),
      outputs: [],
    };
    vi.mocked(repository.listExecutions).mockResolvedValue([record]);
    vi.mocked(repository.cancelExecution).mockResolvedValue({ ...record, status: "cancelled" });

    await expect(service.list("owner@example.com", "graph-1", "node-1")).resolves.toEqual([
      expect.objectContaining({
        executionId: "request-1",
        errorCode: "GENERATION_FAILED",
      }),
    ]);
    expect(JSON.stringify(await service.list("owner@example.com", "graph-1", "node-1"))).not.toContain("raw provider");
    vi.mocked(repository.listExecutions).mockResolvedValue([{...record,errorMessage:"Modal 생성 실패: MODAL_OUTPUT_MEDIA"}]);
    expect(await service.list("owner@example.com", "graph-1", "node-1")).toEqual([expect.objectContaining({errorCode:"MODAL_OUTPUT_MEDIA"})]);
    vi.mocked(repository.listExecutions).mockResolvedValue([{...record,errorMessage:"Modal 생성 실패: MODAL_TIMEOUT"}]);
    await expect(service.list("owner@example.com", "graph-1", "node-1")).resolves.toEqual([
      expect.objectContaining({errorCode:"MODAL_TIMEOUT"}),
    ]);
    await expect(service.cancel("owner@example.com", "graph-1", "node-1", "request-1")).resolves.toEqual(
      expect.objectContaining({ status: "cancelled" }),
    );
  });
});

 it.each(["primary","image-field-refs"])("snapshots the chained %s image for provider and worker hydration over an empty gallery",async port=>{
   const state=setup(), model=mappedReferenceImageModelFixture;
   cinemaCatalogMock.mockResolvedValue([model]);
   const preset={key:"multi-camera-nine-grid",revision:1,builtinRevision:1,requiredInputs:{referenceImageCount:1},recommendedParameters:{imageCount:1}};
   const relay={id:"relay",kind:"input.image",configVersion:1,config:{assetId:null},selectedOutputAssetId:null};
   const target={...storedNode(),config:{prompt:"nine views",modelKey:model.key,parameters:{"hf:refs":[]},promptPreset:preset},incomingEdges:[
     {id:"use",sourceNodeId:"relay",sourceNode:relay,sourcePortId:"image",targetPortId:port,sortOrder:0,createdAt:new Date()},
   ]};
   const upstream={...relay,graph:target.graph,incomingEdges:[{id:"pass",hasPause:false,sourceNodeId:"root",sourceNode:{id:"root",kind:"input.image",configVersion:1,config:{assetId:"root-asset"},selectedOutputAssetId:null},sourcePortId:"image",targetPortId:"reference",sortOrder:0,createdAt:new Date()}]};
   vi.mocked(state.repository.getOwnedNode).mockImplementation(async(_o,_g,id)=>id==="relay"?upstream:target);
   vi.mocked(state.repository.getAssets).mockResolvedValue([{id:"root-asset",ownerEmail:"owner@example.com",type:"image",status:"completed",mimeType:"image/png"}]);
   state.resolveAsset.mockResolvedValue({url:"https://signed.example/root.png",type:"image",mimeType:"image/png"});
   state.validateImage.mockImplementation(async payload=>{
     const mapped=generationPayload(model,payload) as Record<string,unknown>;
     expect(gradioInputValues(getGradioContract(model)!,mapped).refs).toEqual(["https://signed.example/root.png"]);
     return {success:true,data:mapped};
   });
   await state.service.execute("owner@example.com","graph-1","node-1",{expectedGraphVersion:4});
   expect(state.submitImage.mock.calls[0][0]).toMatchObject({payload:{dynamicParams:{refs:["https://signed.example/root.png"]}},
     requestSnapshot:{inputAssets:[{assetId:"root-asset",portId:"image-field-refs",sortOrder:0}]},
     inputAssetRefs:[{assetId:"root-asset",field:"image-field-refs",sortOrder:0,generationType:"image"}]});
   expect(state.submitImage.mock.calls[0][0].requestSnapshot.nodeRepeat.payload.dynamicParams).not.toHaveProperty("refs");
   expect(upstream.incomingEdges[0].targetPortId).toBe("reference");expect(target.incomingEdges[0].targetPortId).toBe(port);
   upstream.incomingEdges[0].hasPause=true;
   await expect(state.service.execute("owner@example.com","graph-1","node-1",{expectedGraphVersion:4})).rejects.toThrow("NODE_INPUT_SELECTION_REQUIRED");
   expect(state.submitImage).toHaveBeenCalledTimes(1);
 });
