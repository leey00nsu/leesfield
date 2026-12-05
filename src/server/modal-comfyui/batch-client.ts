import { z } from "zod";
import { modalWorkflowIdSchema } from "@/shared/model-catalog/modal-comfyui-contract";
import { isAllowedMediaMimeType } from "@/shared/media-assets/media-asset-contract";
import { normalizeMimeType } from "@/server/media-assets/media-inspection";
import { createModalClient, ModalApiError } from "./client";

const batchIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const itemIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const assetIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const countSchema = z.number().int().nonnegative();
const batchSchema = z.object({
  batch_id: batchIdSchema,
  status_path: z.string(),
  workflow_id: modalWorkflowIdSchema,
  workflow_version: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "partial", "failed"]),
  created_at: countSchema,
  started_at: countSchema.optional(),
  finished_at: countSchema.optional(),
  counts: z.object({
    total: countSchema,
    pending: countSchema,
    completed: countSchema,
    failed: countSchema,
  }),
  items: z.array(z.object({
    item_id: itemIdSchema,
    status: z.enum(["pending", "completed", "failed"]),
    usage: z.unknown().optional(),
    error: z.object({
      code: z.string().regex(/^[a-z][a-z0-9_]{0,95}$/),
      retryable: z.boolean().optional(),
    }).optional(),
    assets: z.array(z.object({
      asset_id: assetIdSchema,
      output_name: z.string(),
      content_type: z.string(),
      role: z.enum(["result", "preview"]),
      download_path: z.string(),
    })).optional(),
  })).min(1),
});

function statusPath(batchId: string) {
  return "/api/batches/" + batchIdSchema.parse(batchId);
}

function imagePath(batchId: string, itemId: string, assetId: string) {
  return statusPath(batchId) + "/items/" + itemIdSchema.parse(itemId) + "/assets/" + assetIdSchema.parse(assetId);
}

function readBatch(body: unknown, workflowId: string, batchId?: string) {
  const parsed = batchSchema.safeParse(body);
  if (!parsed.success) throw new ModalApiError("MODAL_BATCH_RESPONSE_INVALID");
  const batch = parsed.data;
  if (batch.workflow_id !== workflowId || (batchId && batch.batch_id !== batchId)
    || batch.status_path !== statusPath(batch.batch_id)) {
    throw new ModalApiError("MODAL_BATCH_RESPONSE_MISMATCH");
  }
  const ids = new Set<string>();
  const counts = { pending: 0, completed: 0, failed: 0 };
  for (const item of batch.items) {
    if (ids.has(item.item_id)) throw new ModalApiError("MODAL_BATCH_ITEM_ID_DUPLICATE");
    ids.add(item.item_id);
    counts[item.status]++;
    if (item.status !== "completed") continue;
    const images = item.assets?.filter(asset => asset.output_name === "image" && asset.role === "result") ?? [];
    if (images.length !== 1 || !isAllowedMediaMimeType("image", normalizeMimeType(images[0]!.content_type))
      || images[0]!.download_path !== imagePath(batch.batch_id, item.item_id, images[0]!.asset_id)) {
      throw new ModalApiError("MODAL_BATCH_IMAGE_INVALID");
    }
    images[0]!.content_type = normalizeMimeType(images[0]!.content_type);
  }
  const terminal = batch.status === "completed" || batch.status === "partial" || batch.status === "failed";
  if (batch.counts.total !== batch.items.length || batch.counts.pending !== counts.pending
    || batch.counts.completed !== counts.completed || batch.counts.failed !== counts.failed
    || terminal !== (counts.pending === 0)
    || (batch.status === "completed" && counts.failed > 0)) {
    throw new ModalApiError("MODAL_BATCH_COUNTS_INVALID");
  }
  return batch;
}

export function createModalBatchClient(options: Parameters<typeof createModalClient>[1], signal?: AbortSignal) {
  const client = createModalClient(options?.request_timeout_ms ?? 30_000, options, signal);
  return {
    origin: client.origin,
    async submit(workflowId: string, path: string, key: string, body: string) {
      if (path !== "/api/workflows/" + modalWorkflowIdSchema.parse(workflowId) + "/batches")
        throw new ModalApiError("MODAL_BATCH_PATH_INVALID");
      const response = await client.jsonResponse(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body,
      });
      if (response.status !== 202 && response.status !== 200) throw new ModalApiError("MODAL_BATCH_RESPONSE_INVALID");
      return readBatch(response.body, workflowId);
    },
    async status(workflowId: string, batchId: string, path: string) {
      if (path !== statusPath(batchId)) throw new ModalApiError("MODAL_BATCH_PATH_INVALID");
      const response = await client.jsonResponse(path);
      if (response.status !== 200) throw new ModalApiError("MODAL_BATCH_RESPONSE_INVALID");
      return readBatch(response.body, workflowId, batchId);
    },
    async download(batchId: string, itemId: string, asset: { asset_id: string; download_path: string; content_type: string }, maxBytes: number) {
      if (asset.download_path !== imagePath(batchId, itemId, asset.asset_id))
        throw new ModalApiError("MODAL_BATCH_PATH_INVALID");
      return client.downloadBatchImage(asset.download_path, asset.content_type, maxBytes);
    },
  };
}
