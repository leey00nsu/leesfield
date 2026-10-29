import type { MediaAssetDto } from "@/shared/media-assets/media-asset-contract";
import { editingToolDefinitions, TOOL_TEXT_MAX_LENGTH, type EditingCapability } from "@/shared/editing-tools/tool-contract";
import { isToolOutputPort, toolOutputPort, type ToolOperationDto, type ToolOperationRequest } from "@/shared/editing-tools/tool-operation-contract";
import type { editingToolApi } from "../api/editing-tool-api";
import type { SpaceEditorSession } from "./space-editor-store";
import type { SpaceEditorDocument } from "./space-editor-types";
import { SpaceInputResolver } from "./space-editor-inputs";
import { spaceOutputSource } from "./space-editor-output";
import { resultSource } from "./generation-result-nodes";

type Options = {
  session: SpaceEditorSession; api: Pick<typeof editingToolApi, "start" | "get" | "cancel">; prepare(): Promise<number>;
  epoch(): number; revision(node: string): number; asset(id: string): MediaAssetDto | undefined;
  onError?(error: Error): void; onComplete?(): void; pollMs?: number;
  outputLabel?(name: string): string;
};
type Job = { id: string; graph: string; source: string; asset: string; sourceVersion?: number; capability: EditingCapability;
  results: ToolOperationRequest["results"]; epoch: number; revision: number; controller: AbortController; starting: boolean;
  timer?: ReturnType<typeof setTimeout> };
const terminal = (status: string) => ["completed", "failed", "cancelled"].includes(status);
export function createSpaceEditingToolController(options: Options) {
  const { session } = options, jobs = new Map<string, Job>(), retired = new Set<string>();
  let disposed = false, synchronizing = false, stop: (() => void) | undefined;
  const sourceAsset = (id: string) => {
    const state = session.getSnapshot(), node = state.nodeById.get(id), inputs = new SpaceInputResolver(state.document);
    return node?.kind === "output.single" ? spaceOutputSource(node, inputs)?.assetId ?? null
      : node?.kind === "input.image" || node?.kind === "input.audio" ? inputs.sourceAssetIds(id, node.kind.slice(6))[0] ?? null : null;
  };
  const valid = (j: Job) => {
    const state = session.getSnapshot(), asset = options.asset(j.asset);
    return !disposed && !state.disposed && state.writable && state.id === j.graph && options.epoch() === j.epoch
      && sourceAsset(j.source) === j.asset && options.revision(j.source) === j.revision
      && (!asset || !j.sourceVersion || asset.version === j.sourceVersion)
      && j.results.every(r => {
        const node = state.nodeById.get(r.nodeId), binding = resultSource(node?.config), config = node?.config as { assetId?: string | null; text?: string } | undefined;
        return binding?.nodeId === j.source && binding.executionId === j.id && binding.portId === toolOutputPort(r.name) && binding.state === "pending"
          && !config?.assetId && !config?.text && state.document.edges.some(e => e.id === r.edgeId && e.sourceNodeId === j.source
            && e.targetNodeId === r.nodeId && e.sourcePortId === binding.portId && !e.hasPause);
      });
  };
  const update = (j: Job, status: "completed" | "failed" | "cancelled", outputs?: ToolOperationDto["results"]) => {
    const state = session.getSnapshot();
    if (state.disposed || state.id !== j.graph) return;
    const before = j.starting; j.starting = true;
    session.applySystemTransaction(document => ({ ...document, nodes: document.nodes.map(node => {
      const r = j.results.find(r => r.nodeId === node.id), binding = resultSource(node.config);
      if (!r || binding?.executionId !== j.id || binding.state !== "pending") return node;
      const output = outputs?.find(o => o.name === r.name), config = node.config as Record<string, never>;
      return { ...node, config: { ...config, ...(status === "completed" && output ? node.kind === "input.prompt" ? { text: output.text! } : { assetId: output.assetId } : {}),
        resultSource: { ...binding, state: status } } };
    }) }));
    j.starting = before;
  };
  const release = (j: Job) => {
    jobs.delete(j.id); retired.add(j.id); clearTimeout(j.timer); j.controller.abort();
    if (!session.getSnapshot().disposed) {
      for (const r of j.results) session.patchRuntime(r.nodeId, { submissionPending: false });
      if (session.getSnapshot().runtimeByNode.get(j.source)?.resultReservationIds?.some(id => j.results.some(r => r.nodeId === id)))
        session.patchRuntime(j.source, { submissionPending: false, resultReservationIds: undefined });
    }
  };
  const cancel = (j: Job) => {
    if (jobs.get(j.id) !== j) return;
    update(j, "cancelled"); release(j);
    void options.api.cancel(j.graph, j.source, j.id).catch(() => undefined);
  };
  function schedule(j: Job) {
    if (jobs.get(j.id) !== j || disposed) return;
    clearTimeout(j.timer); j.timer = setTimeout(() => { void observe(j); }, options.pollMs ?? 1000);
  }
  const apply = (j: Job, operation: ToolOperationDto) => {
    if (!valid(j) || operation.id !== j.id || operation.capability !== j.capability || operation.sourceAssetId !== j.asset || operation.sourceNodeId !== j.source) { cancel(j); return false; }
    if (operation.status === "completed" && !j.results.every(r => {
      const outputs = operation.results.filter(o => o.name === r.name && o.nodeId === r.nodeId);
      return outputs.length === 1 && (r.name === "transcript" ? typeof outputs[0].text === "string" && outputs[0].text.length <= TOOL_TEXT_MAX_LENGTH : Boolean(outputs[0].assetId));
    })) { update(j, "failed"); release(j); options.onError?.(new Error("TOOL_RESULT_INVALID")); return false; }
    j.starting = true;
    for (const r of j.results) session.patchRuntime(r.nodeId, { submissionPending: false, execution: {
      executionId: j.id, executionKind: "media_operation", graphNodeId: r.nodeId, mediaType: r.name === "transcript" ? "text" : j.capability === "background_removal" ? "image" : "audio",
      status: operation.status, progress: operation.progress, errorCode: operation.errorCode, modelKey: null,
      outputAssetIds: operation.results.filter(o => o.name === r.name && o.assetId).map(o => o.assetId!),
      ...(r.name === "transcript" ? { outputText: operation.results.find(o => o.name === r.name)?.text } : {}), createdAt: operation.createdAt, finishedAt: operation.finishedAt,
    } });
    j.starting = false;
    if (terminal(operation.status)) {
      update(j, operation.status as "completed" | "failed" | "cancelled", operation.results); release(j);
      if (operation.status === "completed") options.onComplete?.();
      if (operation.status === "failed") options.onError?.(new Error(operation.errorCode ?? "TOOL_REQUEST_FAILED"));
    } else schedule(j);
    return true;
  };
  async function observe(j: Job) {
    if (!valid(j)) { cancel(j); return; }
    try { const operation = await options.api.get(j.graph, j.source, j.id, j.controller.signal); if (jobs.get(j.id) === j) apply(j, operation); }
    catch (error) {
      if (jobs.get(j.id) !== j) return;
      if ((error as { status?: number }).status === 404) cancel(j);
      else schedule(j);
    }
  }
  const synchronize = () => {
    if (synchronizing || disposed) return;
    synchronizing = true;
    try {
      const state = session.getSnapshot();
      for (const j of [...jobs.values()]) if (!j.starting && !valid(j)) {
        if (j.results.every(r => { const b = resultSource(state.nodeById.get(r.nodeId)?.config); return b?.executionId === j.id && terminal(b.state); })) {
          release(j); options.onComplete?.();
        } else cancel(j);
      }
      if (!state.writable || state.disposed) return;
      for (const node of state.document.nodes) {
        const b = resultSource(node.config);
        if (!b?.executionId || b.state !== "pending" || !isToolOutputPort(b.portId) || jobs.has(b.executionId)) continue;
        const capability: EditingCapability = b.portId === "tool_transcript" ? "transcription" : b.portId === "tool_foreground" ? "background_removal" : "vocal_separation";
        const results = editingToolDefinitions[capability].visible.map(name => {
          const result = state.document.nodes.find(n => { const binding = resultSource(n.config); return binding?.executionId === b.executionId && binding.nodeId === b.nodeId && binding.portId === toolOutputPort(name); });
          const edge = state.document.edges.find(e => e.targetNodeId === result?.id && e.sourceNodeId === b.nodeId && e.sourcePortId === toolOutputPort(name));
          return { name, nodeId: result?.id ?? "", edgeId: edge?.id ?? "" };
        });
        const j: Job = { id: b.executionId, graph: state.id, source: b.nodeId, asset: sourceAsset(b.nodeId) ?? "", capability, results,
          epoch: options.epoch(), revision: options.revision(b.nodeId), controller: new AbortController(), starting: false };
        jobs.set(j.id, j);
        if (retired.has(j.id) || !valid(j)) cancel(j); else schedule(j);
      }
    } finally { synchronizing = false; }
  };
  return {
    async execute(source: string, asset: MediaAssetDto, capability: EditingCapability, toolKey?: string) {
      const state = session.getSnapshot(), definition = editingToolDefinitions[capability];
      if (disposed || state.disposed || !state.writable || sourceAsset(source) !== asset.id || asset.type !== definition.input || asset.status !== "completed"
        || state.runtimeByNode.get(source)?.submissionPending || state.runtimeByNode.get(source)?.uploadProgress !== undefined) return false;
      const id = crypto.randomUUID(), results: Job["results"] = [], draft: SpaceEditorDocument = { ...state.document, nodes: [...state.document.nodes], edges: [...state.document.edges] };
      if (draft.nodes.length + definition.visible.length > 500 || draft.edges.length + definition.visible.length > 2000) throw new Error("RESULT_NODE_LIMIT_EXCEEDED");
      const origin = state.nodeById.get(source)!.position;
      for (const name of definition.visible) {
        const type = name === "transcript" ? "text" : capability === "background_removal" ? "image" : "audio", nodeId = crypto.randomUUID(), edgeId = crypto.randomUUID();
        const position = { x: origin.x + 620, y: origin.y };
        while (draft.nodes.some(n => Math.abs(n.position.x - position.x) < 400 && Math.abs(n.position.y - position.y) < 400)) position.y += 440;
        draft.nodes.push({ id: nodeId, kind: type === "text" ? "input.prompt" : `input.${type}`, configVersion: 1, position, selectedOutputAssetId: null,
          config: { ...(type === "text" ? { text: "" } : { assetId: null }), presentation: { customTitle: options.outputLabel?.(name) ?? name }, resultSource: { nodeId: source, executionId: id, portId: toolOutputPort(name), index: 0, state: "pending" } } });
        draft.edges.push({ id: edgeId, sourceNodeId: source, sourcePortId: toolOutputPort(name), targetNodeId: nodeId, targetPortId: type === "image" ? "reference" : type, sortOrder: 0 });
        results.push({ name, nodeId, edgeId });
      }
      const j: Job = { id, graph: state.id, source, asset: asset.id, sourceVersion: asset.version, capability, results, epoch: options.epoch(), revision: options.revision(source), controller: new AbortController(), starting: true };
      jobs.set(id, j);
      const reserved = session.transact(() => draft, { origin: "user", label: "editing.tool", selectionNodeIds: results.map(r => r.nodeId) });
      if (!reserved.ok) { release(j); throw new Error(reserved.message); }
      j.revision = options.revision(source);
      session.patchRuntime(source, { submissionPending: true, resultReservationIds: results.map(r => r.nodeId) });
      for (const r of results) session.patchRuntime(r.nodeId, { submissionPending: true });
      j.starting = false;
      let submitted = false;
      try {
        const version = await options.prepare();
        if (!valid(j)) { if (!disposed) cancel(j); return false; }
        submitted = true;
        const operation = await options.api.start(j.graph, source, { requestId: id, expectedGraphVersion: version, sourceAssetId: asset.id, sourceVersion: asset.version, capability, ...(toolKey ? { toolKey } : {}), results });
        if (disposed) return false;
        if (jobs.get(id) !== j) { void options.api.cancel(j.graph, source, id).catch(() => undefined); return false; }
        return apply(j, operation);
      } catch (error) {
        if (jobs.get(id) !== j || disposed) return false;
        if (submitted && !(error as { status?: number }).status) { schedule(j); return true; }
        update(j, "failed"); release(j); options.onError?.(error as Error); return false;
      }
    },
    cancelResult(id: string) { for (const j of [...jobs.values()]) if (j.results.some(r => r.nodeId === id)) cancel(j); },
    start() { disposed = false; if (!stop) stop = session.store.subscribe(synchronize); synchronize(); },
    dispose() { disposed = true; stop?.(); stop = undefined; for (const j of [...jobs.values()]) { clearTimeout(j.timer); j.controller.abort(); } jobs.clear(); },
  };
}
export type SpaceEditingToolController = ReturnType<typeof createSpaceEditingToolController>;
