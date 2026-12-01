import { queueKnownErrorResponse } from "@/server/job-queue/job-queue-http";
import { getSession } from "@/server/auth/session";
import { prepareCinemaSubmission, cinemaSubmissionError } from "@/server/cinema/cinema-submission";
import { assertSessionMutationOrigin } from "@/server/http/request-origin";
import { enforceRateLimit } from "@/server/rate-limit/enforce";
import { RATE_LIMITS } from "@/server/rate-limit/policies";
import { submitImageGeneration } from "@/server/image-generation/image-generation-submission";
import { getGeneration, getImageGenerationBatch } from "@/server/image-generation/image-generation-store";
import { findRegisteredImageBatch, registerImageGenerationBatch } from "@/server/image-generation/image-generation-batch";
import { admitSubmission, readIdempotencyKey } from "@/server/generation-admission/admitted-submission";
import { isGenerationRepeatCount } from "@/shared/generation/generation-repeat";
import { finalizeSubmission } from "@/server/generation-admission/submission-ledger";
import {
  BodyLimitError,
  GENERATION_BODY_LIMIT_BYTES,
  readRouteJsonBody,
  withHeavyBodyPermit,
} from "@/server/http/bounded-body";
import {
  buildErrorResponse,
  buildGenerationSuccessResponse,
  buildInvalidRequestResponse,
  buildQueueFullResponse,
  jsonWithNoStore,
} from "@/server/http/response";
import { validateImageGenerationPayload } from "@/server/model-catalog/generation-validation";
import {
  INPUT_IMAGE_INVALID,
  INPUT_IMAGE_STORAGE_REQUIRED,
  resolveInputImageErrorCode,
} from "@/server/shared/input-image-uploader";
import {
  INPUT_MEDIA_FETCH_FAILED,
  INPUT_MEDIA_INVALID,
  INPUT_MEDIA_STORAGE_REQUIRED,
  INPUT_MEDIA_TOO_LARGE,
  resolveInputMediaErrorCode,
} from "@/server/shared/input-media-uploader";
import {
  logSafeError,
  withRequestObservability,
} from "@/server/observability/request-observability";

export const dynamic = "force-dynamic";
export const revalidate = 0;

async function postHandler(request: Request) {
  const session = await getSession();

  if (!session.isLoggedIn || !session.adminEmail) {
    return buildErrorResponse("UNAUTHORIZED", 401);
  }

  const ownerEmail = session.adminEmail;
  const originError = assertSessionMutationOrigin(request);
  if (originError) return originError;

  const rateLimited = await enforceRateLimit(
    RATE_LIMITS.generationOwner,
    ownerEmail,
  );
  if (rateLimited) return rateLimited;

  const bounded = await readRouteJsonBody(
    request,
    GENERATION_BODY_LIMIT_BYTES,
    false,
  );
  if (!bounded.ok) return buildErrorResponse(bounded.code, bounded.status);
  const envelope = bounded.body;
  const batch = envelope && typeof envelope === "object" && "batchSize" in envelope
    ? envelope as { batchSize: unknown; generation?: unknown }
    : null;
  const batchSize = batch?.batchSize;
  const batchKey = batch ? readIdempotencyKey(request) : null;
  if (batch && (typeof batchSize !== "number" || !isGenerationRepeatCount(batchSize) || !batchKey)) {
    return buildErrorResponse("INVALID_REQUEST", 400);
  }
  const body = batch ? batch.generation : envelope;
  const batchPayload = batch ? { type: "image.batch", batchSize, generation: body } : null;
  if (batchKey && batchPayload) {
    const prior = await findRegisteredImageBatch(ownerEmail, batchKey, batchPayload);
    if (prior?.kind === "conflict") return buildErrorResponse("IDEMPOTENCY_CONFLICT", 409);
    if (prior?.kind === "reuse") return jsonWithNoStore(prior.batch);
  }
  const prepared = await prepareCinemaSubmission("image", body);
  const parsed = await validateImageGenerationPayload(prepared.payload);

  if (!parsed.success) {
    return buildInvalidRequestResponse(parsed.error.flatten());
  }

  const admitted = await admitSubmission({
    request,
    ownerEmail,
    payload: batchPayload
      ?? { type: "image", payload: parsed.data, ...(prepared.cinema ? { cinema: prepared.cinema } : {}) },
    providerKey: parsed.data.model ?? null,
    modelKey: parsed.data.model ?? null,
    modelType: "image",
  });
  if (admitted.kind === "model-unavailable") {
    return buildErrorResponse("MODEL_NOT_FOUND", 404);
  }
  if (admitted.kind === "conflict") {
    return buildErrorResponse("IDEMPOTENCY_CONFLICT", 409);
  }
  if (admitted.kind === "rejected") {
    return buildQueueFullResponse(admitted.reason);
  }
  if (admitted.kind === "reuse") {
    if (batch) {
      const existingBatch = await getImageGenerationBatch(admitted.requestId, ownerEmail);
      return existingBatch ? jsonWithNoStore(existingBatch) : buildErrorResponse("SUBMISSION_IN_PROGRESS", 409);
    }
    const existing = await getGeneration(admitted.requestId, ownerEmail);
    return existing
      ? buildGenerationSuccessResponse(existing)
      : jsonWithNoStore({
          requestId: admitted.requestId,
          status: "pending",
          progress: 0,
        });
  }

  try {
    if (batch && typeof batchSize === "number") {
      const registered = await registerImageGenerationBatch({
        batchId: admitted.requestId, ownerEmail, repetitions: batchSize,
        payload: parsed.data, cinema: prepared.cinema,
      });
      return jsonWithNoStore(registered, { status: 202 });
    }
    const { record } = await submitImageGeneration({
      payload: parsed.data,
      ownerEmail,
      requestId: admitted.requestId,
      ...(prepared.cinema ? { cinema: prepared.cinema } : {}),
    });
    await finalizeSubmission(admitted.requestId, "submitted");

    return buildGenerationSuccessResponse(record);
  } catch (error) {
    if (batch) await finalizeSubmission(admitted.requestId, "failed", { ifPreparing: true });
    else await finalizeSubmission(admitted.requestId, "failed");
    const queueError = queueKnownErrorResponse(error);
    if (queueError) return queueError;
    logSafeError("generation.create.failure", error, {
      requestId: admitted.requestId,
      kind: "image",

    });
    const code = resolveInputImageErrorCode(error);
    if (code === INPUT_IMAGE_STORAGE_REQUIRED || code === INPUT_IMAGE_INVALID) {
      return buildErrorResponse(code, 400);
    }
    const mediaCode = resolveInputMediaErrorCode(error);
    if ([INPUT_MEDIA_FETCH_FAILED, INPUT_MEDIA_INVALID, INPUT_MEDIA_STORAGE_REQUIRED].includes(mediaCode ?? "")) {
      return buildErrorResponse(mediaCode as string, 400);
    }
    if (mediaCode === INPUT_MEDIA_TOO_LARGE) {
      return buildErrorResponse(mediaCode, 413);
    }
    return buildErrorResponse("DB_SAVE_FAILED", 500);
  }
}

async function guardedPostHandler(request: Request) {
  try {
    return await withHeavyBodyPermit(() => postHandler(request));
  } catch (error) {
    const queueError = queueKnownErrorResponse(error);
    if (queueError) return queueError;
    if (error instanceof BodyLimitError) {
      return buildErrorResponse(error.code, error.status);
    }
    const cinemaCode = cinemaSubmissionError(error);
    if (cinemaCode) return buildErrorResponse(cinemaCode, 400);
    throw error;
  }
}

export const POST = withRequestObservability(
  "/api/image-generation",
  guardedPostHandler,
);
