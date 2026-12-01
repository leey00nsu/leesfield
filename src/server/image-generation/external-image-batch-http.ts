import { z } from "zod";
import {
  externalImageBatchReceiptSchema,
  externalImageBatchRetryReceiptSchema,
  externalImageBatchRetrySchema,
  externalBatchSubmitSchema,
} from "@/shared/api/external-image-batch-contract";
import { withExternalApi } from "@/server/external-api/route-handler";
import { readIdempotencyKey } from "@/server/generation-admission/admitted-submission";
import { BodyLimitError, readRouteJsonBody, requestMediaType, withHeavyBodyPermit, JSON_BODY_LIMIT_BYTES } from "@/server/http/bounded-body";
import { buildErrorResponse, jsonWithNoStore } from "@/server/http/response";
import { AssetOrganizationNotFoundError } from "@/server/media-assets/media-asset-errors";
import { enforceRateLimit } from "@/server/rate-limit/enforce";
import { RATE_LIMITS } from "@/server/rate-limit/policies";
import { getExternalImageBatch, retryExternalImageBatch, submitExternalImageBatch } from "./external-image-batch";
import { ExternalImageBatchError } from "./external-image-batch-input";

function knownError(error: unknown) {
  if (error instanceof AssetOrganizationNotFoundError)
    return buildErrorResponse("ASSET_ORGANIZATION_NOT_FOUND", 404);
  if (error instanceof ExternalImageBatchError && error.status === 429)
    return jsonWithNoStore({ message: error.code }, { status: 429, headers: { "Retry-After": "30" } });
  if (error instanceof ExternalImageBatchError || error instanceof BodyLimitError)
    return buildErrorResponse(error.code, error.status);
  throw error;
}

export function postExternalImageBatch(request: Request, batchId?: string) {
  return withExternalApi(request, async auth => {
    if (batchId !== undefined && !z.uuid().safeParse(batchId).success) return buildErrorResponse("NOT_FOUND", 404);
    const limited = await enforceRateLimit(RATE_LIMITS.generationKey, auth.apiKeyId);
    if (limited) return limited;
    const key = readIdempotencyKey(request);
    if (!key) return buildErrorResponse("IMAGE_BATCH_IDEMPOTENCY_KEY_REQUIRED", 400);
    if (requestMediaType(request) !== "application/json") return buildErrorResponse("UNSUPPORTED_MEDIA_TYPE", 415);
    try {
      return await withHeavyBodyPermit(async () => {
        const body = await readRouteJsonBody(request, JSON_BODY_LIMIT_BYTES, false);
        if (!body.ok) return buildErrorResponse(body.code, body.status);
        if (batchId !== undefined) {
          const input = externalImageBatchRetrySchema.safeParse(body.body);
          if (!input.success) return buildErrorResponse("INVALID_REQUEST", 400);
          const result = await retryExternalImageBatch(auth, batchId, key, input.data.comboKeys);
          return jsonWithNoStore(externalImageBatchRetryReceiptSchema.parse(result), { status: 202 });
        }
        const input = externalBatchSubmitSchema.safeParse(body.body);
        if (!input.success) return buildErrorResponse("INVALID_REQUEST", 400);
        const result = await submitExternalImageBatch(auth, key, input.data);
        return jsonWithNoStore(externalImageBatchReceiptSchema.parse(result), { status: 202 });
      });
    } catch (error) {
      return knownError(error);
    }
  }, "generations:create");
}

export function readExternalImageBatch(request: Request, batchId: string) {
  return withExternalApi(request, async auth => {
    if (!z.uuid().safeParse(batchId).success) return buildErrorResponse("NOT_FOUND", 404);
    const limited = await enforceRateLimit(RATE_LIMITS.readOwner, auth.ownerEmail);
    if (limited) return limited;
    try {
      return jsonWithNoStore(await getExternalImageBatch(auth, batchId));
    } catch (error) {
      return knownError(error);
    }
  }, "generations:read");
}
