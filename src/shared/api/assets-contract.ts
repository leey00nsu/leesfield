import { z } from "zod";
import { externalPageQuerySchema } from "./spaces-contract";
import { assetProjectIdsSchema, listMediaAssetsSchema, mediaTypeSchema } from "@/shared/media-assets/media-asset-contract";
import { assetClassificationSchema, assetManagementStatusSchema } from "@/shared/media-assets/asset-organization-contract";
import { imageVariantsSchema } from "@/shared/media-assets/image-variants";

const filters = listMediaAssetsSchema.shape;
export const externalAssetsQuerySchema = externalPageQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(50).default(20), type: mediaTypeSchema.optional(),
  projectId: filters.projectId.describe("Direct project membership; use root for assets without a project."),
  starred: filters.starred,
  category: filters.category,
  classification: filters.classification,
  managementStatus: filters.managementStatus,
  dateFrom: filters.dateFrom.describe("Inclusive creation time."),
  dateTo: filters.dateTo.describe("Exclusive creation time."),
  model: filters.model,
  sort: filters.sort,
});
export const externalAssetUploadSchema = z.object({
  intendedType: mediaTypeSchema, fileName: z.string().trim().min(1).max(255).refine(v => !/[\\/\0]/.test(v), "INVALID_FILE_NAME"),
  declaredMimeType: z.string().trim().toLowerCase().max(120), declaredBytes: z.number().int().positive(),
  projectIds: assetProjectIdsSchema.optional().describe("Projects to assign when the upload is confirmed."),
}).strict();
export const externalAssetSchema = z.object({
  id: z.string(), version: z.number(), name: z.string().optional(), displayName: z.string().nullable().optional(), originalFileName: z.string().nullable().optional(),
  referenceId: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  classification: assetClassificationSchema.nullable().optional(),
  displayVersion: z.string().nullable().optional(),
  managementStatus: assetManagementStatusSchema.nullable().optional(),
  starred: z.boolean().optional(),
  projectIds: z.array(z.string()).optional(),
  type: mediaTypeSchema, status: z.literal("completed"), origin: z.enum(["upload", "generation", "media_operation", "legacy_generation"]),
  mimeType: z.string(), bytes: z.string().nullable(), width: z.number().nullable(), height: z.number().nullable(), durationMs: z.number().nullable(),
  url: z.string(), createdAt: z.string(), updatedAt: z.string(),
});
export const externalAssetsResponseSchema = z.object({ items: z.array(externalAssetSchema), nextCursor: z.string().nullable() });
export const externalAssetResponseSchema = z.object({ asset: externalAssetSchema });
const externalAssetProjectSchema = z.object({
  id: z.string(), name: z.string(), description: z.string(), parentId: z.string().nullable(),
  version: z.number().int().positive(), coverAssetId: z.string().nullable(),
  cover: z.object({ id: z.string(), url: z.string(), imageVariants: imageVariantsSchema.nullable() }).nullable(),
  createdAt: z.string(), updatedAt: z.string(),
});
export const externalAssetProjectsResponseSchema = z.object({ projects: z.array(externalAssetProjectSchema) });
export const externalAssetProjectResponseSchema = z.object({ project: externalAssetProjectSchema });
export const externalUploadResponseSchema = z.object({ upload: z.object({
  id: z.string(), intendedType: mediaTypeSchema, status: z.string(), expiresAt: z.string(),
  upload: z.object({ method: z.literal("PUT"), url: z.string(), headers: z.object({ "Content-Type": z.string() }) }),
}) });
export const externalUploadConfirmSchema = z.object({}).strict();
export const externalUploadedResponseSchema = z.object({ uploaded: z.literal(true) });
