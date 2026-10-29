import type { CreateMediaUploadInput, MediaAssetDto, MediaType, MediaUploadSessionDto } from "@/shared/media-assets/media-asset-contract";

export type VideoCaptureUploadContext = NonNullable<CreateMediaUploadInput["videoCapture"]>;

export class MediaAssetApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = "MediaAssetApiError";
  }
}

export async function parseMediaError(response: Response): Promise<never> {
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  throw new MediaAssetApiError(
    response.status,
    typeof payload?.message === "string" ? payload.message : "MEDIA_ASSET_REQUEST_FAILED",
    { ...payload, requestId: response.headers.get("x-request-id") ?? payload?.requestId },
  );
}

export type MediaOperationUploadBinding = {
  operationId: string;
  outputPortId: string;
  sortOrder: number;
};

// Only a rejected admission is safe to resubmit. Binary/confirm remain single attempts.
const MAX_ADMISSION_RETRIES = 5;
const MAX_ADMISSION_WAIT_MS = 60_000;

function retryAfterMs(response: Response): number | null {
  const raw = response.headers.get("Retry-After")?.trim();
  if (!raw) return null;
  const delay = /^\d+$/.test(raw) ? Number(raw) * 1000
    : /^[A-Za-z]{3}, /.test(raw) ? Date.parse(raw) - Date.now() : NaN;
  return Number.isFinite(delay) ? Math.max(1000, delay) : null;
}

function waitForAdmission(delay: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, delay);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function createUploadSession(body: string, signal?: AbortSignal): Promise<Response> {
  const deadline = Date.now() + MAX_ADMISSION_WAIT_MS;
  for (let retries = 0; ; retries++) {
    signal?.throwIfAborted();
    const response = await fetch("/api/media-assets/uploads", {
      method: "POST", headers: { "Content-Type": "application/json" }, body, signal,
    });
    const delay = response.status === 429 ? retryAfterMs(response) : null;
    if (delay === null || retries >= MAX_ADMISSION_RETRIES || delay > deadline - Date.now()) return response;
    await response.body?.cancel();
    await waitForAdmission(delay, signal);
  }
}

export async function uploadMediaFile(
  file: File,
  intendedType: MediaType,
  binding?: MediaOperationUploadBinding,
  signal?: AbortSignal,
  videoCapture?: VideoCaptureUploadContext,
): Promise<MediaAssetDto> {
  const createResponse = await createUploadSession(JSON.stringify({
    intendedType,
    fileName: file.name,
    declaredMimeType: file.type,
    declaredBytes: file.size,
    ...binding,
    ...(videoCapture ? { videoCapture } : {}),
  }), signal);
  if (!createResponse.ok) return parseMediaError(createResponse);
  const created = await createResponse.json() as { upload: MediaUploadSessionDto };
  const uploadResponse = await fetch(created.upload.upload.url, {
    method: created.upload.upload.method,
    headers: created.upload.upload.headers,
    body: file,
    signal,
  });
  if (!uploadResponse.ok) {
    return parseMediaError(uploadResponse);
  }
  const confirmResponse = await fetch(`/api/media-assets/uploads/${encodeURIComponent(created.upload.id)}/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal,
  });
  if (!confirmResponse.ok) return parseMediaError(confirmResponse);
  const confirmed = await confirmResponse.json() as { asset: MediaAssetDto };
  return confirmed.asset;
}

