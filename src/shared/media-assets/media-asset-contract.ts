import type { ImageVariants } from "@/shared/media-assets/image-variants";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

extendZodWithOpenApi(z);

export const mediaTypeSchema = z.enum(["image", "audio", "video"]);
export type MediaType = z.infer<typeof mediaTypeSchema>;

export const allowedMediaMimeTypes = {
  image: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"],
  audio: ["audio/wav", "audio/mpeg", "audio/ogg", "audio/flac", "audio/aac", "audio/mp4"],
  video: ["video/mp4", "video/webm", "video/quicktime"],
} as const satisfies Record<MediaType, readonly string[]>;

export const mediaAssetIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const assetProjectIdsSchema = z.array(mediaAssetIdSchema).max(100)
  .refine(ids => new Set(ids).size === ids.length, "DUPLICATE_PROJECT_IDS");

const fileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((value) => !/[\\/\0]/.test(value), "INVALID_FILE_NAME");

export const createMediaUploadSchema = z
  .object({
    intendedType: mediaTypeSchema,
    fileName: fileNameSchema,
    declaredMimeType: z.string().trim().toLowerCase().max(120),
    declaredBytes: z.number().int().positive(),
    projectIds: assetProjectIdsSchema.optional(),
    operationId: mediaAssetIdSchema.optional(),
    outputPortId: mediaAssetIdSchema.optional(),
    sortOrder: z.number().int().nonnegative().default(0),
    videoCapture: z.object({
      graphId: mediaAssetIdSchema,
      sourceAssetId: mediaAssetIdSchema,
      timestampMs: z.number().int().min(0).max(600_000),
    }).strict().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.videoCapture && (value.intendedType !== "image" || value.declaredMimeType !== "image/png"
      || value.operationId || value.outputPortId || value.sortOrder !== 0)) {
      context.addIssue({ code: "custom", message: "Invalid video capture output", path: ["videoCapture"] });
    }
    if (Boolean(value.operationId) !== Boolean(value.outputPortId)) {
      context.addIssue({
        code: "custom",
        message: "operationId and outputPortId must be provided together",
        path: [value.operationId ? "outputPortId" : "operationId"],
      });
    }
  });

export const confirmMediaUploadSchema = z.object({}).strict();

export type MediaAssetCategory = "uploads" | "generated" | "edited";

export const listMediaAssetsSchema = z
  .object({
    type: mediaTypeSchema.optional(),
    category: z.enum(["uploads", "generated", "edited"]).optional(),
    classification: z.enum(["none", "character", "location", "prop"]).optional(),
    managementStatus: z.enum(["none", "draft", "active", "archived"]).optional(),
    dateFrom: z.iso.datetime().optional(),
    dateTo: z.iso.datetime().optional(),
    model: z.string().trim().min(1).max(255).optional(),
    cursor: z.string().trim().min(1).max(4096).regex(/^[A-Za-z0-9_.-]+$/).optional(),
    query: z.string().trim().max(255).optional(),
    folderId: z.union([z.literal("root"), mediaAssetIdSchema]).optional(),
    projectId: z.union([z.literal("root"), mediaAssetIdSchema]).optional(),
    batchId: z.uuid().optional(),
    starred: z.preprocess((value) => value === "true" ? true : value === "false" ? false : value, z.boolean()).optional(),
    tagIds: z.array(mediaAssetIdSchema).max(100).optional(),
    sort: z.enum(["latest", "oldest", "name"]).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(24),
  })
  .strict().refine(value => !value.dateFrom || !value.dateTo || Date.parse(value.dateFrom) < Date.parse(value.dateTo),
    { message: "dateFrom must precede the exclusive dateTo boundary", path: ["dateTo"] });

const mediaOperationInputSchema = z
  .object({
    assetId: mediaAssetIdSchema,
    portId: mediaAssetIdSchema,
    sortOrder: z.number().int().nonnegative(),
  })
  .strict();

export const createMediaOperationSchema = z
  .object({
    graphId: mediaAssetIdSchema,
    graphNodeId: mediaAssetIdSchema,
    type: z.string().trim().min(1).max(128).refine(
      (kind) => kind !== "edit.audio.basic",
      "Audio Edit is no longer supported",
    ),
    configVersion: z.number().int().positive(),
    parameters: z.record(z.string(), z.json()),
    expectedOutputCount: z.number().int().min(1).max(100).default(1),
    inputs: z.array(mediaOperationInputSchema).min(1).max(100),
  })
  .strict();

export const updateMediaOperationSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("processing"),
    progress: z.number().min(1).max(89),
  }).strict(),
  z.object({
    status: z.literal("failed"),
    errorCode: z.enum(["PROCESSOR_FAILED", "PROCESSOR_UNAVAILABLE", "MEDIA_UPLOAD_FAILED"]),
  }).strict(),
]);

export type CreateMediaUploadInput = z.infer<typeof createMediaUploadSchema>;
export type CreateMediaOperationInput = z.infer<typeof createMediaOperationSchema>;
export type UpdateMediaOperationInput = z.infer<typeof updateMediaOperationSchema>;
export type ListMediaAssetsInput = z.infer<typeof listMediaAssetsSchema>;

export type MediaAssetDto = {
  classification?: "character" | "location" | "prop" | null;
  referenceId?: string | null;
  displayVersion?: string | null;
  description?: string | null;
  managementStatus?: "draft" | "active" | "archived" | null;
  displayName?: string | null;
  originalFileName?: string | null;
  name?: string;
  /** Original authoring text for generated audio; absent on other media/origins. */
  inputPrompt?: string | null;
  folderId?: string | null;
  projectIds?: string[];
  starred?: boolean;
  tags?: Array<{ id: string; name: string; version: number }>;
  imageVariants?: ImageVariants | null;
  id: string;
  version: number;
  type: MediaType;
  status: "completed" | "deleting" | "failed";
  origin: "upload" | "generation" | "media_operation" | "legacy_generation";
  mimeType: string;
  bytes: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  sourceOperationId: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
};

export type MediaAssetListDto = {
  items: MediaAssetDto[];
  nextCursor: string | null;
};

export type ResolvedNodeAssetGroupDto = {
  portId: string;
  assets: MediaAssetDto[];
};

export type ResolvedNodeAssetsDto = {
  nodeId: string;
  kind: "output.single" | "output.gallery" | "inspect.imageCompare";
  mediaType: MediaType | null;
  groups: ResolvedNodeAssetGroupDto[];
};

export type MediaUploadSessionDto = {
  id: string;
  intendedType: MediaType;
  status: "pending" | "confirming" | "completed" | "expired" | "failed";
  upload: {
    method: "PUT";
    url: string;
    headers: { "Content-Type": string };
  };
  expiresAt: string;
};

export type MediaOperationDto = {
  id: string;
  graphId: string | null;
  graphNodeId: string | null;
  type: string;
  configVersion: number;
  parameters: unknown;
  status: "pending" | "processing" | "uploading" | "completed" | "failed" | "cancelled";
  progress: number;
  expectedOutputCount: number;
  errorCode: string | null;
  outputAssetIds: string[];
  outputBindings?: Array<{ portId: string; sortOrder: number; assetId: string | null }>;
  outputText?: string | null;
  inputs: Array<{
    assetId: string;
    portId: string;
    sortOrder: number;
  }>;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

export function isAllowedMediaMimeType(type: MediaType, mimeType: string) {
  return (allowedMediaMimeTypes[type] as readonly string[]).includes(mimeType.toLowerCase());
}
