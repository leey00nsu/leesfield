import { afterEach, describe, expect, it, vi } from "vitest";
import { createSpaceEditingToolController } from "./space-editing-tool-controller";
import { createSpaceEditorSession } from "./space-editor-store";
import { createSpaceEditorScope } from "../ui/space-editor-provider";
import { SpaceInputResolver } from "./space-editor-inputs";
import { resolveGraphText } from "@/shared/generation-graph/prompt-constructor";
import { copySpaceEditorSelection, prepareSpaceEditorPaste } from "./space-editor-clipboard";
import type { MediaAssetDto } from "@/shared/media-assets/media-asset-contract";
import type { ToolOperationDto } from "@/shared/editing-tools/tool-operation-contract";
import type { SpaceEditorDocument } from "./space-editor-types";
const asset: MediaAssetDto = { id: "original", version: 1, type: "audio", status: "completed", origin: "upload", mimeType: "audio/wav", bytes: "1000", width: null, height: null,
  durationMs: 1000, sourceOperationId: null, url: "/source.wav", createdAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:00Z" };
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
const releases: Array<() => void> = [];
function setup(saved?: SpaceEditorDocument) {
  const session = createSpaceEditorSession({ id: "space", version: 1, document: saved ?? { schemaVersion: 3, title: "Tools", groups: [], edges: [], nodes: [
    { id: "source", kind: "input.audio", configVersion: 1, config: { assetId: asset.id }, position: { x: 0, y: 0 }, selectedOutputAssetId: null },
  ] } });
  const scope = createSpaceEditorScope(session), stop = scope.start();
  const api = { start: vi.fn(), get: vi.fn(), cancel: vi.fn().mockResolvedValue({}) }, prepare = vi.fn().mockResolvedValue(2), complete = vi.fn(), error = vi.fn();
  const controller = createSpaceEditingToolController({ session, api, prepare, epoch: () => scope.view.getState().epoch,
    revision: id => scope.inputs.inputRevision(id), asset: id => id === asset.id ? asset : undefined, onComplete: complete, onError: error, pollMs: 5 });
  controller.start(); releases.push(() => { controller.dispose(); stop(); });
  const operation = (status: ToolOperationDto["status"] = "processing", text = ""): ToolOperationDto => {
    const request = api.start.mock.calls[0][2];
    return { id: request.requestId, capability: request.capability, toolKey: "configured", status, progress: status === "completed" ? 100 : 10,
      sourceNodeId: "source", sourceAssetId: asset.id, errorCode: null, createdAt: "2026-10-28T00:00:00Z", finishedAt: status === "completed" ? "2026-10-28T00:00:02Z" : null,
      results: [...request.results].reverse().map(r => ({ name: r.name, nodeId: r.nodeId, assetId: status === "completed" && r.name !== "transcript" ? r.name + "-asset" : null,
        ...(status === "completed" && r.name === "transcript" ? { text } : {}) })) };
  };
  api.start.mockImplementation(async () => operation()); api.get.mockImplementation(async () => operation("completed"));
  return { session, scope, api, prepare, controller, complete, error, operation };
}
afterEach(() => releases.splice(0).forEach(fn => fn()));
describe("editing tool result lifecycle", () => {
  it("reserves two audio nodes once, binds reversed named outputs and preserves source and selection changes", async () => {
    const c = setup(), pending = deferred<ToolOperationDto>(); c.api.start.mockReturnValue(pending.promise);
    const original = c.session.getDocument().nodes[0], submitted = c.controller.execute("source", asset, "vocal_separation", "configured");
    expect(await c.controller.execute("source", asset, "vocal_separation")).toBe(false);
    await vi.waitFor(() => expect(c.api.start).toHaveBeenCalledOnce()); c.session.select([]);
    expect(c.session.getDocument().nodes.map(n => n.kind)).toEqual(["input.audio", "input.audio", "input.audio"]);
    pending.resolve(c.operation("completed")); expect(await submitted).toBe(true);
    expect(c.session.getDocument().nodes[0]).toBe(original);
    expect(c.session.getDocument().nodes.slice(1).map(n => n.config)).toMatchObject([
      { assetId: "vocals-asset", resultSource: { portId: "tool_vocals", state: "completed" } },
      { assetId: "instrumental-asset", resultSource: { portId: "tool_instrumental", state: "completed" } },
    ]);
    c.session.undo(); expect(c.session.getDocument().nodes).toHaveLength(1); c.session.redo();
    expect(c.session.getDocument().nodes[1].config).toMatchObject({ assetId: "vocals-asset" }); expect(c.api.start).toHaveBeenCalledOnce();
  });
  it.each(["", "안녕하세요"])("preserves transcript %j as reusable editable text and detached copies", async text => {
    const c = setup(); c.api.start.mockImplementation(async () => c.operation("completed", text));
    expect(await c.controller.execute("source", asset, "transcription")).toBe(true);
    const result = c.session.getDocument().nodes.at(-1)!;
    expect(result).toMatchObject({ kind: "input.prompt", config: { text, resultSource: { state: "completed" } } });
    expect(resolveGraphText(c.session.getDocument(), result.id)).toBe(text);
    expect(new SpaceInputResolver(c.session.getDocument()).promptInput(result.id)).toEqual({ connected: false, text: null });
    const copied = prepareSpaceEditorPaste(copySpaceEditorSelection(c.session.getDocument(), [result.id]), { offset: { x: 100, y: 100 } });
    expect(copied.fragment.nodes[0].config).toMatchObject({ text, resultSource: { executionId: null, state: "completed" } });
    c.session.dispatch({ type: "node.config.patch", nodeId: result.id, patch: { text: "사용자 수정" } });
    expect(c.session.getDocument().nodes.at(-1)?.config).toMatchObject({ text: "사용자 수정", resultSource: { executionId: null, state: "completed" } });
  });
  it("blocks late output after A→B→A source changes", async () => {
    const c = setup(), pending = deferred<ToolOperationDto>(); c.api.start.mockReturnValue(pending.promise);
    const submitted = c.controller.execute("source", asset, "transcription"); await vi.waitFor(() => expect(c.api.start).toHaveBeenCalledOnce());
    for (const id of ["other", asset.id]) c.session.dispatch({ type: "node.config.patch", nodeId: "source", patch: { assetId: id } });
    pending.resolve(c.operation("completed", "late")); expect(await submitted).toBe(false);
    expect(c.session.getDocument().nodes.at(-1)?.config).toMatchObject({ text: "", resultSource: { state: "cancelled" } }); expect(c.complete).not.toHaveBeenCalled();
  });
  it("cancels both audio reservations if one is deleted and never publishes a partial result", async () => {
    const c = setup(), pending = deferred<ToolOperationDto>(); c.api.start.mockReturnValue(pending.promise);
    const submitted = c.controller.execute("source", asset, "vocal_separation"); await vi.waitFor(() => expect(c.api.start).toHaveBeenCalledOnce());
    const id = c.session.getDocument().nodes[1].id;
    c.session.transact(d => ({ ...d, nodes: d.nodes.filter(n => n.id !== id), edges: d.edges.filter(e => e.targetNodeId !== id) }));
    pending.resolve(c.operation("completed")); await submitted;
    expect(c.session.getDocument().nodes.at(-1)?.config).toMatchObject({ assetId: null, resultSource: { state: "cancelled" } }); expect(c.api.cancel).toHaveBeenCalled();
  });
  it("detaches a manually edited pending transcript before a late server completion", async () => {
    const c = setup(), pending = deferred<ToolOperationDto>(); c.api.start.mockReturnValue(pending.promise);
    const submitted = c.controller.execute("source", asset, "transcription"); await vi.waitFor(() => expect(c.api.start).toHaveBeenCalledOnce());
    c.session.dispatch({ type: "node.config.patch", nodeId: c.session.getDocument().nodes.at(-1)!.id, patch: { text: "keep this" } });
    pending.resolve(c.operation("completed", "late")); await submitted;
    expect(c.session.getDocument().nodes.at(-1)?.config).toMatchObject({ text: "keep this", resultSource: { executionId: null } });
  });
  it("unmount stops observation without cancelling and re-entry restores only with GET", async () => {
    const c = setup(); await c.controller.execute("source", asset, "transcription");
    c.controller.dispose(); expect(c.api.cancel).not.toHaveBeenCalled();
    const restored = setup(structuredClone(c.session.getDocument())); restored.api.get.mockResolvedValue(c.operation("completed", "restored"));
    await vi.waitFor(() => expect(restored.session.getDocument().nodes.at(-1)?.config).toMatchObject({ text: "restored", resultSource: { state: "completed" } }));
    expect(restored.api.start).not.toHaveBeenCalled();
  });
  it("observes an ambiguous POST once instead of automatically resubmitting", async () => {
    const c = setup(); c.api.start.mockRejectedValue(new TypeError("network"));
    expect(await c.controller.execute("source", asset, "transcription")).toBe(true);
    await vi.waitFor(() => expect(c.session.getDocument().nodes.at(-1)?.config).toMatchObject({ resultSource: { state: "completed" } }));
    expect(c.api.start).toHaveBeenCalledOnce(); expect(c.api.get).toHaveBeenCalled();
  });
  it("rejects read-only, unfinished and mismatched media without reserving or submitting", async () => {
    const c = setup(), original = c.session.getDocument();
    expect(await c.controller.execute("source", asset, "background_removal")).toBe(false);
    expect(await c.controller.execute("source", { ...asset, status: "failed" }, "transcription")).toBe(false);
    c.session.setAccess(false, "READ_ONLY"); expect(await c.controller.execute("source", asset, "transcription")).toBe(false);
    expect(c.session.getDocument()).toBe(original); expect(c.api.start).not.toHaveBeenCalled();
  });
});

it("notifies a terminal remote failure once without submitting again", async () => {
  const c = setup();
  c.api.start.mockImplementation(async () => ({ ...c.operation("failed"), errorCode: "PROVIDER_FAILED" }));
  await c.controller.execute("source", asset, "vocal_separation");
  expect(c.error).toHaveBeenCalledOnce();
  expect(c.api.start).toHaveBeenCalledOnce();
  expect(c.api.get).not.toHaveBeenCalled();
  expect(c.session.getDocument().nodes.at(-1)?.config).toMatchObject({ resultSource: { state: "failed" } });
});
