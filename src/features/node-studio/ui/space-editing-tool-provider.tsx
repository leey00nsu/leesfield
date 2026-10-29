"use client";
import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale } from "next-intl";
import { mediaAssetKeys } from "@/features/media-assets/hook/use-media-assets";
import { historyKeys } from "@/features/generation-history/hook/use-history-query";
import type { MediaAssetDto } from "@/shared/media-assets/media-asset-contract";
import { editingToolApi } from "../api/editing-tool-api";
import { createSpaceEditingToolController, type SpaceEditingToolController } from "../model/space-editing-tool-controller";
import { useSpaceEditor } from "./space-editor-provider";
const Context = createContext<SpaceEditingToolController | null>(null);
export const useSpaceEditingTool = () => useContext(Context);
export function SpaceEditingToolProvider({ children }: { children: ReactNode }) {
  const scope = useSpaceEditor(), queryClient = useQueryClient(), ko = useLocale() === "ko";
  const controller = useMemo(() => createSpaceEditingToolController({ session: scope.session, api: editingToolApi,
    prepare: () => scope.view.getState().services.prepareNodeExecution?.() ?? Promise.reject(new Error("TOOL_SAVE_UNAVAILABLE")),
    epoch: () => scope.view.getState().epoch, revision: id => scope.inputs.inputRevision(id),
    asset: id => queryClient.getQueryData<MediaAssetDto>(mediaAssetKeys.detail(id)),
    outputLabel: name => ({ foreground: ko ? "배경 제거 결과" : "Foreground", vocals: ko ? "보컬" : "Vocals", instrumental: ko ? "반주" : "Instrumental", transcript: ko ? "전사 결과" : "Transcript" })[name] ?? name,
    onComplete: () => { void queryClient.invalidateQueries({ queryKey: mediaAssetKeys.all }); void queryClient.invalidateQueries({ queryKey: historyKeys.all }); },
    onError: () => scope.view.getState().services.onError?.(new Error(ko ? "편집 도구를 실행하지 못했습니다. 도구 설정과 원본을 확인해 주세요." : "Could not run the editing tool. Check the tool settings and source.")),
  }), [scope, queryClient, ko]);
  const lifetime = useRef<{ controller: SpaceEditingToolController } | null>(null);
  useEffect(() => {
    const ticket = { controller }; lifetime.current = ticket; controller.start();
    return () => { queueMicrotask(() => { if (lifetime.current === ticket || lifetime.current?.controller !== controller) controller.dispose(); }); };
  }, [controller]);
  return <Context.Provider value={controller}>{children}</Context.Provider>;
}
