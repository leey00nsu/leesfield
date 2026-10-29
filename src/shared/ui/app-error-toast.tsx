"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { appToast } from "./app-toast";

/** Notifications and recovery actions never render inside the content surface. */
export function AppErrorToast({ message, retryLabel, onRetry }: { message: ReactNode; retryLabel?: string; onRetry?(): unknown }) {
  const notified = useRef(false), mounted = useRef(false), retry = useRef(onRetry);
  useEffect(() => { retry.current = onRetry; }, [onRetry]);
  useEffect(() => {
    mounted.current = true;
    if (!notified.current) {
      notified.current = true;
      appToast.error(message, onRetry && retryLabel ? { action: { label: retryLabel, onClick: () => {
        if (!mounted.current) return;
        try { void Promise.resolve(retry.current?.()).catch(() => { if (mounted.current) appToast.error(message); }); }
        catch { appToast.error(message); }
      } } } : undefined);
    }
    return () => { mounted.current = false; };
  }, [message, onRetry, retryLabel]);
  return null;
}
