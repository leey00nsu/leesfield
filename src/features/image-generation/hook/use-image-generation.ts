import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import type { ImageGenerationResponse, ImageGenerationStatus } from "@/features/image-generation/model/image-generation-types";
import {
  fetchImageGenerationBatchStatus,
  fetchImageGenerationStatus,
  requestImageGeneration,
  requestImageGenerationBatch,
} from "@/features/image-generation/api/image-generation-api";
import type { GenerationPollingState } from "@/shared/lib/hooks/use-generation-polling";
import { isGenerationRepeatCount } from "@/shared/generation/generation-repeat";

type CinemaAuthoringValues = ImageGenerationFormValues & { cinema?: unknown };
const POLL_INTERVAL_MS = 1200;
const configuredTimeoutMs = Number(process.env.NEXT_PUBLIC_IMAGE_TIMEOUT_MS ?? 300_000);
const pollTimeoutMs = (Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0 ? configuredTimeoutMs : 300_000) + 30_000;
type ResultImage = NonNullable<ImageGenerationResponse["result"]>["images"][number] & { requestId?: string; outputIndex?: number };
export type ImageResultSlot = { id: string; status: ImageGenerationStatus; requestId?: string; createdAt?: string; finishedAt?: string | null; images: ResultImage[]; errorMessage?: string };
export type ImageGenerationState = Omit<GenerationPollingState<ImageGenerationStatus, ImageGenerationResponse["result"]>, "result"> & {
  result?: { images: ResultImage[] };
  slots?: ImageResultSlot[];
  batch?: { total: number; finished: number; failed: number };
};

function delay(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, POLL_INTERVAL_MS);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

const isTerminal = (status: ImageGenerationStatus) => status === "completed" || status === "failed" || status === "cancelled";

function observedState(items: ImageGenerationResponse[], slots: ImageResultSlot[], fallbackError: string): ImageGenerationState {
  const updated = slots.map((slot, index): ImageResultSlot => {
    const item = items[index];
    if (!item) return slot;
    const images = item.result?.images.map((image, outputIndex) => ({ ...image, requestId: item.requestId, outputIndex })) ?? [];
    const missingOutput = item.status === "completed" && images.length === 0;
    return {
      ...slot,
      requestId: item.requestId,
      status: missingOutput ? "failed" : item.status,
      createdAt: item.createdAt,
      finishedAt: item.finishedAt,
      errorMessage: missingOutput ? fallbackError : item.errorMessage,
      images,
    };
  });
  const finished = updated.filter(slot => isTerminal(slot.status));
  const failed = finished.filter(slot => slot.status === "failed");
  const images = updated.flatMap(slot => slot.images);
  const terminal = finished.length === slots.length;
  const last = items.at(-1);
  const latestFinish = finished.reduce<string | null>((latest, slot) =>
    slot.finishedAt && (!latest || slot.finishedAt > latest) ? slot.finishedAt : latest, null);
  return {
    status: terminal ? images.length ? "completed" : failed.length ? "failed" : "cancelled" : "processing",
    progress: Math.round(finished.length * 100 / slots.length),
    requestId: last?.requestId,
    createdAt: items[0]?.createdAt,
    finishedAt: terminal ? latestFinish : null,
    slots: updated,
    result: images.length ? { images } : undefined,
    errorMessage: failed.at(-1)?.errorMessage ?? (failed.length ? fallbackError : undefined),
    batch: { total: slots.length, finished: finished.length, failed: failed.length },
  };
}

export function useImageGeneration(modelTimeoutMs?: number) {
  const tErrors = useTranslations("generation.errors");
  const [state, setState] = useState<ImageGenerationState>({ status: "idle", progress: 0 });
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); active.current = null; }, []);
  const reset = useCallback(() => {
    active.current?.abort(); active.current = null;
    setState({ status: "idle", progress: 0 });
  }, []);

  const startGeneration = useCallback(async (values: CinemaAuthoringValues, repetitions = 1) => {
    if (active.current || !isGenerationRepeatCount(repetitions)) return;
    const snapshot = structuredClone(values);
    const controller = new AbortController();
    active.current = controller;
    const valid = () => active.current === controller && !controller.signal.aborted;
    const slotTimeout = modelTimeoutMs ? Math.max(pollTimeoutMs, modelTimeoutMs + 120_000) : pollTimeoutMs;
    const timeoutMs = Math.min(2_147_483_647, slotTimeout * repetitions);
    const expiresAt = Date.now() + timeoutMs;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout.signal]);
    const runId = crypto.randomUUID();
    const slots: ImageResultSlot[] = Array.from({ length: repetitions }, (_, index) => ({
      id: runId + "-" + index, status: "pending", images: [],
    }));
    setState({ slots, status: "pending", progress: 0, batch: { total: repetitions, finished: 0, failed: 0 } });

    void (async () => {
      try {
        let items: ImageGenerationResponse[];
        let poll: () => Promise<ImageGenerationResponse[]>;
        if (repetitions === 1) {
          const item = await requestImageGeneration(snapshot, { idempotencyKey: runId, signal });
          items = [item];
          poll = async () => [await fetchImageGenerationStatus(item.requestId, signal)];
        } else {
          const batch = await requestImageGenerationBatch(snapshot, repetitions);
          items = batch.items;
          poll = async () => (await fetchImageGenerationBatchStatus(batch.batchId, signal)).items;
        }
        let polled = false;
        while (valid()) {
          if (timeout.signal.aborted || Date.now() >= expiresAt) throw new Error(tErrors("timeout"));
          if (items.length !== repetitions) throw new Error(tErrors("requestFailed"));
          setState(observedState(items, slots, tErrors("requestFailed")));
          if (items.every(item => isTerminal(item.status))) break;
          if (polled) await delay(signal);
          if (!valid()) return;
          if (timeout.signal.aborted || Date.now() >= expiresAt) throw new Error(tErrors("timeout"));
          try { items = await poll(); }
          catch { throw new Error(tErrors("pollFailed")); }
          polled = true;
        }
      } catch (error) {
        if (valid()) setState(previous => ({
          ...previous,
          status: "failed",
          errorMessage: timeout.signal.aborted ? tErrors("timeout") : error instanceof Error ? error.message : tErrors("requestFailed"),
        }));
      } finally {
        clearTimeout(timer);
        if (active.current === controller) active.current = null;
      }
    })();
  }, [modelTimeoutMs, tErrors]);
  return { state, startGeneration, reset };
}
