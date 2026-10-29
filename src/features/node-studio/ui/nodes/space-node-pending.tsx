"use client";

import type { ComponentProps } from "react";
import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { GenerationPending } from "@/shared/ui/generation-canvas";
import { AppButton } from "@/shared/ui/app-button";
import { useCanvasTranslation } from "@/shared/i18n/use-canvas-translation";
import { useSpaceOperationError } from "../../hook/use-space-operation-error";
import type { SpaceNodeExecutionState } from "./space-node-execution-status";
import styles from "./space-node-pending.module.css";

/** One full-content pending surface for media and text result nodes. */
export function SpaceNodePending({ state, onCancel, disabled, editor = false, ...props }: Omit<ComponentProps<"div">, "children"> & {
  state: SpaceNodeExecutionState; onCancel?(): unknown; disabled?: boolean; editor?: boolean;
}) {
  const tc = useCanvasTranslation();
  const t = useTranslations("generation.canvas");
  const reportError = useSpaceOperationError();
  const cancel = () => {
    try { void Promise.resolve(onCancel?.()).catch(error => reportError(error instanceof Error ? error : new Error("CANCEL_FAILED"))); }
    catch (error) { reportError(error instanceof Error ? error : new Error("CANCEL_FAILED")); }
  };
  return <div {...props} className={styles.surface} data-space-node-pending="" data-editor={editor || undefined}>
    {editor ? <div className={styles.editor} role="status" aria-live="polite" aria-label={t("generating")}><Loader2 className="size-6 animate-spin motion-reduce:animate-none" aria-hidden="true" /><span>{t("generating")}</span></div>
      : <GenerationPending status={state.execution?.status ?? "processing"} />}
    {onCancel && <div className={styles.actions}><AppButton type="button" size="sm" variant="surface" className="nodrag nopan" disabled={disabled}
      onPointerDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()} onClick={cancel}>{tc("Cancel")}</AppButton></div>}
  </div>;
}
