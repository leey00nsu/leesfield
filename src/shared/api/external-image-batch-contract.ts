import { z } from "zod";
import { externalGenerationRequestSchema } from "@/shared/api/external-contract";
import { assetProjectIdsSchema } from "@/shared/media-assets/media-asset-contract";

export const defaultExternalImageBatchMaxItems = 500;
export const externalImageBatchPaths = {
  submit: "/api/external/generations/batches",
  status: "/api/external/generations/batches/{batchId}",
  retry: "/api/external/generations/batches/{batchId}/retry",
};

const comboKey = z.string().trim().min(1).max(200);
const seed = z.union([z.number().int().nonnegative(), z.string().regex(/^\d{1,20}$/)]);
const batchId = z.uuid();
export const externalImageBatchSubmitSchema = z.strictObject({
  model: z.string().trim().min(1).max(200),
  seed,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  projectIds: assetProjectIdsSchema.optional(),
  items: z.array(z.strictObject({
    comboKey,
    prompt: z.string().min(1).refine(value => value.trim().length > 0),
  })).min(1).describe("Default maximum 500 items (EXTERNAL_IMAGE_BATCH_MAX_ITEMS). A batch-capable Modal model can advertise a lower limit."),
});

export const externalGenerationBatchSubmitSchema = externalGenerationRequestSchema.pick({
  type: true, model: true, projectIds: true,
}).extend({
  items: z.array(z.strictObject({
    comboKey,
    dynamicParams: externalGenerationRequestSchema.shape.dynamicParams,
  })).min(1).describe("Default maximum 500 items (EXTERNAL_IMAGE_BATCH_MAX_ITEMS). A batch-capable Modal model can advertise a lower limit."),
});

export const externalBatchSubmitSchema = z.union([
  externalGenerationBatchSubmitSchema,
  externalImageBatchSubmitSchema,
]);

export const externalImageBatchRetrySchema = z.strictObject({
  comboKeys: z.array(comboKey).min(1),
});

export const externalImageBatchReceiptSchema = z.object({ batchId });
export const externalImageBatchItemStatusSchema = z.enum([
  "waiting", "queued", "running", "completed", "failed", "reconciliation_required",
]);
export const externalImageBatchStatusSchema = z.object({
  batchId,
  summary: z.record(externalImageBatchItemStatusSchema, z.number().int().nonnegative()),
  items: z.array(z.object({
    comboKey,
    status: externalImageBatchItemStatusSchema,
    attempt: z.number().int().positive(),
    requestId: z.string().optional(),
    images: z.array(z.object({ url: z.string() })).optional(),
    videos: z.array(z.object({ url: z.string() })).optional(),
    audios: z.array(z.object({ url: z.string() })).optional(),
    failureCode: z.string().optional(),
    retryable: z.boolean(),
  })),
});
export const externalImageBatchRetryReceiptSchema = z.object({
  batchId,
  results: z.array(z.object({
    comboKey,
    status: z.enum(["accepted", "rejected"]),
    reason: z.string().optional(),
  })),
});

export type ExternalImageBatchSubmit = z.infer<typeof externalImageBatchSubmitSchema>;
export type ExternalBatchSubmit = z.infer<typeof externalBatchSubmitSchema>;
export type ExternalImageBatchStatus = z.infer<typeof externalImageBatchStatusSchema>;
export type ExternalImageBatchRetryReceipt = z.infer<typeof externalImageBatchRetryReceiptSchema>;
