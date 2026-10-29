import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { QueryClient } from "@tanstack/react-query";
import { canonicalNodeKinds, type CanonicalNodeKind } from "@/shared/generation-graph/node-registry";
import { defaultConfigForKind } from "@/shared/generation-graph/node-default-config";
import { isUnavailableEditNodeKind } from "@/shared/generation-graph/node-availability";
import type { CanonicalNode, CanonicalJsonValue } from "@/shared/generation-graph/canonical-graph";
import { imageModel, videoModel, audioModel, llm } from "@/test-utils/fixtures/space-generation-models";
import { mediaAssetKeys } from "@/features/media-assets/hook/use-media-assets";
import { AppToaster } from "@/shared/ui/app-toast";
import { nodeExecutionKeys } from "../hook/use-node-executions";
import type { NodeExecutionDto } from "../model/node-execution-types";
import type { SpaceEditorDocument } from "../model/space-editor-types";
import { createSpaceEditorSession } from "../model/space-editor-store";
import { NativeStoryProviders, storyMediaAsset } from "./native-story-fixtures";
import { SpaceEditor } from "./space-editor";

export const auditPhases = ["idle", "processing", "completed", "failed", "cancelled", "read-error", "playback-error", "upload-error"] as const;
export type AuditPhase = typeof auditPhases[number];
export const auditCases = [
  ...canonicalNodeKinds.map(kind => ({ id: kind, kind, media: kind.includes("audio") ? "audio" : kind.includes("video") ? "video" : "image" })),
  { id: "unsupported", kind: "unknown.future", media: "image" },
  ...["image", "video", "audio"].map(media => ({ id: "result." + media, kind: "input." + media, media })),
  ...["foreground", "vocals", "instrumental", "transcript"].map(output => ({ id: "tool." + output, kind: output === "transcript" ? "input.prompt" : output === "foreground" ? "input.image" : "input.audio", media: output === "transcript" ? "text" : output === "foreground" ? "image" : "audio" })),
  ...["video", "audio"].map(media => ({ id: "output." + media, kind: "output.single", media })),
];
export function auditStates(id: string): AuditPhase[] {
  const c = auditCases.find(c => c.id === id)!;
  if (isUnavailableEditNodeKind(c.kind) || id === "unsupported") return ["idle", "read-error"];
  if (c.kind.startsWith("generate.") || c.kind === "edit.video.extractFrames") return ["idle", "processing", "completed", "failed", "cancelled", "read-error"];
  if (id.startsWith("result.") || id.startsWith("tool.")) return ["processing", "completed", "failed", "cancelled"];
  if (c.kind === "output.gallery") return ["idle", "processing", "completed", "failed", "cancelled", "read-error"];
  if (c.kind.startsWith("input.") && c.media !== "text" && c.kind !== "input.prompt") return ["idle", "completed", "read-error", "upload-error", ...(c.media !== "image" ? ["playback-error" as const] : [])];
  if (c.kind === "output.single") return ["completed", "read-error", ...(c.media !== "image" ? ["playback-error" as const] : [])];
  if (c.kind === "inspect.imageCompare") return ["completed", "read-error"];
  return ["idle"];
}
export function createAuditFixture(caseId: string, phase: AuditPhase) {
  const c = auditCases.find(c => c.id === caseId)!;
  const graphId = "node-body-audit", client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnMount: false, retryOnMount: false, refetchOnWindowFocus: false } } });
  const media = c.media === "text" ? "audio" : c.media as "image" | "video" | "audio";
  for (const type of ["image", "video", "audio"] as const) client.setQueryData(mediaAssetKeys.detail(type), storyMediaAsset(type, type));
  const make = (id: string, kind: string, config: unknown, x = 0): CanonicalNode => ({ id, kind, configVersion: 1, config: config as CanonicalJsonValue, position: { x, y: 0 }, selectedOutputAssetId: null });
  let config: Record<string, unknown> = c.kind === "unknown.future" ? {} : defaultConfigForKind(c.kind as CanonicalNodeKind);
  const isResult = caseId.startsWith("result.") || caseId.startsWith("tool.");
  const resultState = phase === "processing" ? "pending" : phase === "completed" ? "completed" : phase === "cancelled" ? "cancelled" : "failed";
  if (c.kind.startsWith("input.") && c.kind !== "input.prompt") config = { assetId: media };
  if (c.kind === "input.prompt" || c.kind === "note.memo") config = { text: "보존할 원본 문장" };
  if (c.kind === "process.promptConstructor") config = { template: "사용자 템플릿" };
  if (c.kind.startsWith("generate.")) config = { ...config, modelKey: c.kind === "generate.assistant" ? llm.key : c.kind === "generate.video" ? videoModel.key : c.kind === "generate.audio" ? audioModel.key : imageModel.key, prompt: "보존할 원본 문장" };
  if (isResult) config = { ...(c.media === "text" ? { text: phase === "completed" ? "전사 완료 내용" : "" } : { assetId: phase === "completed" ? media : null }), resultSource: { nodeId: "source", portId: caseId.startsWith("tool.") ? "tool_" + caseId.slice(5) : media, index: 0, executionId: null, state: resultState } };
  const nodes = [make("audit", c.kind, config)], edges: SpaceEditorDocument["edges"] = [];
  const output = c.kind.startsWith("output.") || c.kind === "inspect.imageCompare" || c.kind === "edit.video.extractFrames";
  if (output) { nodes.push(make("source", "input." + media, { assetId: media }, -620)); edges.push({ id: "source-edge", sourceNodeId: "source", sourcePortId: media, targetNodeId: "audit", targetPortId: c.kind === "inspect.imageCompare" ? "before" : media, sortOrder: 0 }); }
  if (c.kind === "inspect.imageCompare") { nodes.push(make("second", "input.image", { assetId: "image" }, -1240)); edges.push({ id: "after-edge", sourceNodeId: "second", sourcePortId: "image", targetNodeId: "audit", targetPortId: "after", sortOrder: 0 }); }
  if (isUnavailableEditNodeKind(c.kind) || caseId === "unsupported") nodes[0].selectedOutputAssetId = "image";
  if (c.kind === "output.gallery" && ["processing", "failed", "cancelled"].includes(phase)) {
    nodes[1] = make("source", "generate.image", { modelKey: imageModel.key, prompt: "原본", parameters: {} }, -620);
    edges[0] = { ...edges[0], sourcePortId: "image" };
    nodes[0].config = { mediaType: null, resultItems: [{ id: "slot", nodeId: "source", portId: "image", mediaType: "image", executionId: "audit-run", index: 0, state: resultState, assetId: null }] };
  }
  const execution: NodeExecutionDto = { executionId: "audit-run", graphNodeId: "audit", executionKind: c.kind === "generate.assistant" ? "assistant" : isResult || c.kind === "edit.video.extractFrames" ? "media_operation" : "generation", mediaType: c.kind === "generate.assistant" || c.media === "text" ? "text" : media, modelKey: null, status: phase === "processing" ? "processing" : phase === "completed" ? "completed" : phase === "cancelled" ? "cancelled" : "failed", progress: phase === "completed" ? 100 : 35, errorCode: phase === "failed" ? "PRIVATE_PROVIDER_DETAIL" : null, outputAssetIds: phase === "completed" && c.media !== "text" ? [media] : [], ...(c.kind === "generate.assistant" && phase === "completed" ? { outputText: "완료된 결과", outputMode: "text" as const } : {}), createdAt: new Date().toISOString() };
  const session = createSpaceEditorSession({ id: graphId, version: 1, document: { schemaVersion: 3, title: "Node audit", nodes, edges, groups: [] } });
  for (const node of nodes) client.setQueryData(nodeExecutionKeys.list(graphId, node.id), node.id === "audit" && c.kind.startsWith("generate.") && phase !== "idle" && phase !== "read-error" ? [execution] : []);
  if (["processing", "completed", "failed", "cancelled"].includes(phase) && (c.kind.startsWith("generate.") || c.kind === "edit.video.extractFrames" || isResult)) session.patchRuntime("audit", { execution });
  if (phase === "read-error") { const key = c.kind.startsWith("generate.") || c.kind === "edit.video.extractFrames" ? nodeExecutionKeys.list(graphId, "audit") : mediaAssetKeys.detail(isUnavailableEditNodeKind(c.kind) || caseId === "unsupported" ? "image" : media); const query = client.getQueryCache().find({ queryKey: key }); query?.setState({ status: "error", error: new Error("PRIVATE_READ_ERROR"), data: undefined, errorUpdatedAt: Date.now() }); }
  if (phase === "upload-error") session.patchRuntime("audit", { uploadError: "업로드하지 못했습니다." });
  return { session, client, graphId, nodes, execution };
}
const auditCatalog = { imageModels: [imageModel], videoModels: [videoModel], audioModels: [audioModel], llmModels: [llm], isLoading: false, error: null, retry: () => {} };
export function AuditCanvas({ caseId, phase }: { caseId: string; phase: AuditPhase }) {
  const [fixture] = useState(() => createAuditFixture(caseId, phase));
  return <NativeStoryProviders client={fixture.client} graphId={fixture.graphId}><div style={{ height: "100%", width: "100%" }} data-node-audit-case={caseId} data-node-audit-phase={phase}><SpaceEditor session={fixture.session} catalog={auditCatalog} services={{ runNode: () => {}, cancelNode: () => {} }} /><AppToaster /></div></NativeStoryProviders>;
}
function AuditWorkbench() {
  const [caseId, setCase] = useState(auditCases[0].id), [phase, setPhase] = useState<AuditPhase>("idle");
  return <main style={{ height: "100vh", display: "flex", flexDirection: "column", background: "#111", color: "white" }}><div style={{ padding: 8, display: "flex", gap: 12 }}><label>노드 <select aria-label="감사 노드" value={caseId} onChange={e => { setCase(e.target.value); setPhase(auditStates(e.target.value)[0]); }}>{auditCases.map(c => <option key={c.id} value={c.id}>{c.id}</option>)}</select></label><label>상태 <select aria-label="감사 상태" value={phase} onChange={e => setPhase(e.target.value as AuditPhase)}>{auditStates(caseId).map(p => <option key={p}>{p}</option>)}</select></label><span>실제 컴포넌트 · 외부 API 제출 없음</span></div><div style={{ flex: 1, minHeight: 0 }}><AuditCanvas key={caseId + phase} caseId={caseId} phase={phase} /></div></main>;
}
const meta = { title: "Features/Node Studio/Node Body Audit", component: AuditWorkbench, parameters: { layout: "fullscreen", nextjs: { appDirectory: false } } } satisfies Meta<typeof AuditWorkbench>;
export default meta;
type Story = StoryObj<typeof meta>;
export const AllNodes: Story = {};
