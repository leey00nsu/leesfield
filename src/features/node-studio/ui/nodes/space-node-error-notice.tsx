"use client";

import { AppErrorToast } from "@/shared/ui/app-error-toast";
import { useCanvasTranslation } from "@/shared/i18n/use-canvas-translation";

export function SpaceNodeErrorNotice({ message, onRetry }: { message: string; onRetry?(): unknown }) {
  const tc = useCanvasTranslation();
  return <AppErrorToast message={message} retryLabel={tc("Retry")} onRetry={onRetry} />;
}
