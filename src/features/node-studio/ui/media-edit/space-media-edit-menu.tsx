"use client";
import { Crop, MoreHorizontal, Scissors, Wrench } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { editingCapabilities, editingToolDefinitions, editingToolLabels, selectEditingTool, type EditingCapability } from "@/shared/editing-tools/tool-contract";
import { editingToolApi } from "../../api/editing-tool-api";
import { useSpaceEditingTool } from "../space-editing-tool-provider";
import { AppDialog, AppDialogContent, AppDialogTitle, AppDialogDescription, AppDialogHeader, AppDialogFooter } from "@/shared/ui/app-dialog";
import { AppButton } from "@/shared/ui/app-button";
import { AppSelect } from "@/shared/ui/app-form-control";
import { useLocale } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useMediaAsset } from "@/features/media-assets/hook/use-media-assets";
import { AppDropdownMenu, AppDropdownMenuContent, AppDropdownMenuItem, AppDropdownMenuTrigger } from "@/shared/ui/app-dropdown-menu";
import { spaceOutputSource } from "../../model/space-editor-output";
import { useSpaceEditor, useSpaceResolvedInput, useSpaceSelector, useSpaceViewSelector } from "../space-editor-provider";
import { ToolbarButton } from "../space-editor-toolbar";
import { useSpaceMediaEdit } from "../space-media-edit-provider";
import toolbarStyles from "../space-editor-tools.module.css";

export function SpaceMediaEditMenu({ nodeId }: { nodeId: string }) {
  const controller = useSpaceMediaEdit(), tools = useSpaceEditingTool();
  return controller || tools ? <SpaceMediaEditMenuContent nodeId={nodeId} /> : null;
}
function SpaceMediaEditMenuContent({ nodeId }: { nodeId: string }) {
  const scope = useSpaceEditor(), { session } = scope, controller = useSpaceMediaEdit(), tools = useSpaceEditingTool(), ko = useLocale() === "ko";
  const node = useSpaceSelector(state => state.nodeById.get(nodeId));
  const writable = useSpaceSelector(state => state.writable && !state.disposed);
  const busy = useSpaceSelector(state => Boolean(state.runtimeByNode.get(nodeId)?.submissionPending || state.runtimeByNode.get(nodeId)?.uploadProgress !== undefined));
  const assetId = useSpaceResolvedInput(nodeId, inputs => {
    const node = session.getSnapshot().nodeById.get(nodeId);
    return node?.kind === "output.single" ? spaceOutputSource(node, inputs)?.assetId ?? null
      : node?.kind === "input.image" || node?.kind === "input.video" || node?.kind === "input.audio" ? inputs.sourceAssetIds(nodeId, node.kind.slice(6))[0] ?? null : null;
  });
  const { data: asset } = useMediaAsset(assetId);
  const preview = useSpaceViewSelector(state => state.videoPreviewByNode.get(nodeId));
  const [open, setOpen] = useState(false);
  const choice = useRef<{ node: string; asset: string; version: number; revision: number; epoch: number } | null>(null);
  const [choosing, setChoosing] = useState<EditingCapability | null>(null), [toolKey, setToolKey] = useState("");
  const catalog = useQuery({ queryKey: ["editing-tools"], queryFn: editingToolApi.list, enabled: Boolean(tools && (open || choosing)), staleTime: 15_000 });
  const items = catalog.data ?? [];
  const [metadata, setMetadata] = useState<{ id: string; width: number; height: number; durationMs: number } | null>(null);
  useEffect(() => {
    if (!open || !asset || asset.type !== "video") return;
    const video = preview?.getVideo();
    if (!video) return;
    const update = () => {
      if (video.readyState >= 1 && video.videoWidth && video.videoHeight && Number.isFinite(video.duration) && video.duration > 0)
        setMetadata({ id: asset.id, width: video.videoWidth, height: video.videoHeight, durationMs: Math.round(video.duration * 1000) });
    };
    update(); video.addEventListener("loadedmetadata", update);
    return () => video.removeEventListener("loadedmetadata", update);
  }, [open, asset, preview]);
  const source = asset && metadata?.id === asset.id && asset.type === "video" ? { ...asset, ...metadata, id: asset.id } : asset;
  if (!node || !["input.image", "input.video", "input.audio", "output.single"].includes(node.kind)) return null;
  const disabled = !writable || busy || !asset || asset.status !== "completed" || asset.type === "image" && (!asset.width || !asset.height) || !["image", "video", "audio"].includes(asset.type);
  const ready = source && source.width && source.height;
  const run = (capability: EditingCapability, key?: string) => {
    if (!asset || !tools) return;
    void tools.execute(nodeId, asset, capability, key).catch(error => session.getSnapshot().writable && scopeError(error));
  };
  const scopeError = (error: Error) => { scope.view.getState().services.onError?.(error); };
  return <><AppDropdownMenu onOpenChange={setOpen}>
    <AppDropdownMenuTrigger asChild disabled={Boolean(disabled)}><ToolbarButton className={toolbarStyles.toolButton} help={ko ? "더보기" : "More"} aria-label={ko ? "더보기" : "More"}
      disabled={Boolean(disabled)} onPointerDown={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}><MoreHorizontal size={16} /></ToolbarButton></AppDropdownMenuTrigger>
    <AppDropdownMenuContent align="end" data-app-overlay-scope="canvas" finalFocus={false}
      onPointerDown={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      {controller && source?.type === "video" && <AppDropdownMenuItem disabled={!ready || !source.durationMs} onClick={() => controller.begin(nodeId, source, "video.trim")}><Scissors size={16} />{ko ? "구간 잘라내기" : "Trim video"}</AppDropdownMenuItem>}
      {controller && source && source.type !== "audio" && <AppDropdownMenuItem disabled={!ready} onClick={() => controller.begin(nodeId, source, source.type === "image" ? "image.crop" : "video.crop")}><Crop size={16} />{ko ? source.type === "image" ? "자르기" : "화면 자르기" : source.type === "image" ? "Crop image" : "Crop video"}</AppDropdownMenuItem>}
      {tools && editingCapabilities.filter(capability => editingToolDefinitions[capability].input === asset?.type && items.some(item => item.capability === capability)).map(capability => <AppDropdownMenuItem key={capability} disabled={Boolean(disabled)} onClick={() => {
        const selected = selectEditingTool(items, capability);
        if (selected) run(capability, selected.key);
        else { choice.current = asset ? { node: nodeId, asset: asset.id, version: asset.version, revision: scope.inputs.inputRevision(nodeId), epoch: scope.view.getState().epoch } : null; setToolKey(""); setChoosing(capability); }
      }}><Wrench size={16} />{editingToolLabels[capability][ko ? "ko" : "en"]}</AppDropdownMenuItem>)}
    </AppDropdownMenuContent>
  </AppDropdownMenu>
    <AppDialog open={Boolean(choosing)} onOpenChange={value => { if (!value) setChoosing(null); }}><AppDialogContent>
      <AppDialogHeader><AppDialogTitle>{ko ? "편집 도구 선택" : "Choose editing tool"}</AppDialogTitle><AppDialogDescription>{ko ? "이 기능에 사용할 도구를 선택해 주세요." : "Choose a tool for this capability."}</AppDialogDescription></AppDialogHeader>
      <AppSelect ariaLabel={ko ? "편집 도구" : "Editing tool"} value={toolKey} onValueChange={setToolKey} options={items.filter(item => item.capability === choosing).map(item => ({ value: item.key, label: item.label }))} />
      <AppDialogFooter><AppButton variant="surface" onClick={() => setChoosing(null)}>{ko ? "취소" : "Cancel"}</AppButton><AppButton disabled={!choosing || !items.some(item => item.key === toolKey && item.capability === choosing) || Boolean(disabled)} onClick={() => { const expected = choice.current; if (choosing && expected?.node === nodeId && expected.asset === asset?.id && expected.version === asset.version && expected.revision === scope.inputs.inputRevision(nodeId) && expected.epoch === scope.view.getState().epoch) run(choosing, toolKey); setChoosing(null); }}>{ko ? "실행" : "Run"}</AppButton></AppDialogFooter>
    </AppDialogContent></AppDialog></>;
}
