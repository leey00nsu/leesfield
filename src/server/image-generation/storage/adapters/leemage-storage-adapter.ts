import { logSafeError } from "@/server/observability/request-observability";
import { imageUploadOptions, mapUploadedImage, detectImageAnimation } from "@/server/media-assets/image-upload-policy";
import { mediaInspectionInternals } from "@/server/media-assets/media-inspection";
import { readFile } from "fs/promises";
import { leemageFileName } from "@/server/shared/leemage-file-name";
import path from "path";
import { LeemageClient, type FileResponse, type UploadableFile } from "leemage-sdk";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import type { ImageGenerationResponse } from "@/features/image-generation/model/image-generation-types";
import type {
  ImageStorageAdapter,
  ImageStorageAvailability,
  ImageStorageResult,
} from "@/server/image-generation/storage/storage-adapter";
import type { GeneratedMediaArtifact } from "@/server/media-assets/generated-media-artifact";
import {
  assertOutputCount,
  decodeBase64DataUrl,
  GENERATION_OUTPUT_LIMITS,
  GENERATION_OUTPUT_MAX_TOTAL_BYTES,
  mapBoundedMediaOutputs,
  OUTBOUND_CONCURRENCY,
} from "@/server/http/bounded-io";
import { mapWithConcurrency } from "@/server/http/bounded-body";
import { uploadLeemageFile } from "@/server/shared/leemage-bounded-upload";
import { uploadLeemageFilesInBulk } from "@/server/shared/leemage-bulk-upload";
import type { BinaryMediaOutput } from "@/server/media-assets/binary-media-output";

const PLACEHOLDER_FILE = "sample-image.png";
const MISSING_LEEMAGE_MESSAGE =
  "Leemage 저장소 설정이 없어 결과가 히스토리에 저장되지 않습니다.";

let cachedClient: LeemageClient | null = null;
let cachedConfig:
  | {
      apiKey: string;
      baseUrl?: string;
      projectId: string;
    }
  | null = null;

function getMissingLeemageEnv() {
  const requiredLeemageEnv = [
    ["LEEMAGE_API_KEY", process.env.LEEMAGE_API_KEY],
    ["LEEMAGE_PROJECT_ID", process.env.LEEMAGE_PROJECT_ID],
  ] as const;

  return requiredLeemageEnv
    .filter(([, value]) => !value)
    .map(([key]) => key);
}

function checkLeemageAvailability(): ImageStorageAvailability {
  const missing = getMissingLeemageEnv();
  if (missing.length === 0) {
    return { isAvailable: true };
  }
  return { isAvailable: false, warningMessage: MISSING_LEEMAGE_MESSAGE };
}

function getLeemageConfig() {
  const missingLeemageEnv = getMissingLeemageEnv();

  if (missingLeemageEnv.length > 0) {
    throw new Error(
      `LEEMAGE 설정이 필요합니다: ${missingLeemageEnv.join(", ")}`,
    );
  }

  return {
    apiKey: process.env.LEEMAGE_API_KEY as string,
    baseUrl: process.env.LEEMAGE_BASE_URL,
    projectId: process.env.LEEMAGE_PROJECT_ID as string,
  };
}

function getLeemageClient() {
  const config = getLeemageConfig();
  if (
    !cachedClient ||
    !cachedConfig ||
    cachedConfig.apiKey !== config.apiKey ||
    cachedConfig.baseUrl !== config.baseUrl ||
    cachedConfig.projectId !== config.projectId
  ) {
    cachedClient = new LeemageClient({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl ?? "https://leemage.leey00nsu.com",
      timeout: 20_000,
    });
    cachedConfig = config;
  }

  return cachedClient;
}

function resolveContentType(fileName: string) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".gif") return "image/gif";
  if (ext === ".avif") return "image/avif";
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "application/octet-stream";
}

function resolveExtension(contentType: string) {
  if (contentType === "image/gif") return "gif";
  if (contentType === "image/avif") return "avif";
  if (contentType === "image/png") return "png";
  if (contentType === "image/webp") return "webp";
  if (contentType === "image/jpeg") return "jpg";
  return "bin";
}

function parseDataUrl(dataUrl: string) {
  return decodeBase64DataUrl(dataUrl, {
    maxBytes: GENERATION_OUTPUT_LIMITS.image,
    invalidCode: "지원하지 않는 이미지 포맷입니다.",
    tooLargeCode: "이미지 결과가 허용된 크기를 초과했습니다.",
  });
}

function buildUploadFile(buffer: Buffer, name: string): UploadableFile {
  const arrayBuffer = Uint8Array.from(buffer).buffer;

  return {
    name: leemageFileName(name),
    type: resolveContentType(name),
    size: buffer.byteLength,
    arrayBuffer: async () => arrayBuffer,
  };
}

function buildFallbackResult(
  payload: ImageGenerationFormValues,
  buffer: Buffer,
  contentType: string
): NonNullable<ImageGenerationResponse["result"]> {
  const base64 = buffer.toString("base64");
  const dataUrl = `data:${contentType};base64,${base64}`;
  const { width, height } = payload;

  return {
    images: Array.from({ length: payload.imageCount }, () => ({
      url: dataUrl,
      width,
      height,
    })),
  };
}

function buildResultFromDataUrls(
  payload: ImageGenerationFormValues,
  dataUrls: string[]
): NonNullable<ImageGenerationResponse["result"]> {
  const { width, height } = payload;
  return {
    images: dataUrls.map((url) => ({
      url,
      width,
      height,
    })),
  };
}

function mapFileToImage(file: FileResponse, width: number, height: number) {
  const mapped = mapUploadedImage(file, { width, height });
  return { url: mapped.url, width: mapped.width ?? width, height: mapped.height ?? height };
}

function mapFileToArtifact(file: FileResponse, width: number, height: number, isAnimated: boolean | null = null): GeneratedMediaArtifact {
  const { url, ...metadata } = mapUploadedImage(file, { width, height, isAnimated });
  return { type: "image", storageProvider: "leemage", storageObjectId: file.id, storageUrl: url, ...metadata, durationMs: null };
}

export async function uploadModalBatchImages(images: Array<{
  requestId: string;
  output: BinaryMediaOutput;
  width: number;
  height: number;
  protect: (fileId: string, expiresAt?: string) => Promise<void>;
}>) {
  const client = getLeemageClient();
  const { projectId } = getLeemageConfig();
  const uploads = images.map(({ requestId, output, width, height, protect }) => ({
    itemId: requestId,
    fileName: leemageFileName(requestId + "-1." + resolveExtension(output.contentType)),
    ...output,
    ...(mediaInspectionInternals.imageDimensions(output.buffer, output.contentType) ?? { width, height }),
    ...imageUploadOptions(output.contentType),
    protect,
  }));
  const files = await uploadLeemageFilesInBulk(client, projectId, uploads);
  return new Map(uploads.map((upload): [string, PromiseSettledResult<GeneratedMediaArtifact>] => {
    const file = files.get(upload.itemId);
    if (!file) throw new Error("LEEMAGE_BULK_RESULT_MISSING");
    if (file.status === "rejected") return [upload.itemId, file];
    try {
      return [upload.itemId, { status: "fulfilled", value: mapFileToArtifact(
        file.value, upload.width, upload.height, detectImageAnimation(upload.buffer, upload.contentType),
      ) }];
    } catch (reason) {
      return [upload.itemId, { status: "rejected", reason }];
    }
  }));
}

export async function uploadGeneratedImages(
  payload: ImageGenerationFormValues,
  requestId: string,
  dataUrls: string[]
): Promise<ImageStorageResult> {
  const client = getLeemageClient();
  const { projectId } = getLeemageConfig();
  const { width, height } = payload;

  try {
    const boundedDataUrls = await mapBoundedMediaOutputs(
      dataUrls,
      "image",
      async (dataUrl) => dataUrl,
    );
    const uploads = await mapWithConcurrency(
      boundedDataUrls,
      OUTBOUND_CONCURRENCY,
      async (dataUrl, index) => {
        const { contentType, buffer } = parseDataUrl(dataUrl);
        const extension = resolveExtension(contentType);
        const name = `${requestId}-${index + 1}.${extension}`;
        const file = buildUploadFile(buffer, name);
        return uploadLeemageFile(client, projectId, file, {
          ...imageUploadOptions(contentType),
          cleanup: { requestId, reason: "generation_output" },
        });
      },
    );

    return {
      status: "completed",
      result: {
        images: uploads.map((file, index) => {
          const source = parseDataUrl(dataUrls[index]);
          const size = mediaInspectionInternals.imageDimensions(source.buffer, source.contentType) ?? {width, height};
          return mapFileToImage(file, size.width, size.height);
        }),
      },
      artifacts: uploads.map((file, index) => {
        const source = parseDataUrl(dataUrls[index]);
        const size = mediaInspectionInternals.imageDimensions(source.buffer, source.contentType) ?? {width, height};
        return mapFileToArtifact(file, size.width, size.height, detectImageAnimation(source.buffer, source.contentType));
      }),
    };
  } catch (error) {
    logSafeError("storage.upload.failed", error, { requestId, kind: "image", provider: "leemage", phase: "storage.upload" });
    return {
      status: "completed",
      result: buildResultFromDataUrls(payload, dataUrls),
      errorMessage:
        error instanceof Error ? error.message : "저장에 실패했습니다.",
    };
  }
}

export async function uploadMediaOperationImages(
  requestId: string,
  images: Array<{ dataUrl: string; width: number | null; height: number | null }>,
): Promise<GeneratedMediaArtifact[]> {
  const client = getLeemageClient();
  const { projectId } = getLeemageConfig();
  await mapBoundedMediaOutputs(
    images.map(({ dataUrl }) => dataUrl),
    "image",
    async (dataUrl) => dataUrl,
  );
  const uploads = await mapWithConcurrency(
    images,
    OUTBOUND_CONCURRENCY,
    async ({ dataUrl }, index) => {
      const { contentType, buffer } = parseDataUrl(dataUrl);
      const extension = resolveExtension(contentType);
      return uploadLeemageFile(
        client,
        projectId,
        buildUploadFile(buffer, `${requestId}-${index + 1}.${extension}`),
        {
          ...imageUploadOptions(contentType),
          cleanup: { requestId, reason: "media_operation_output" },
        },
      );
    },
  );
  return uploads.map((file, index) => mapFileToArtifact(
    file,
    images[index]?.width ?? 1,
    images[index]?.height ?? 1,
    detectImageAnimation(parseDataUrl(images[index].dataUrl).buffer, parseDataUrl(images[index].dataUrl).contentType),
  ));
}

export async function resolveGenerationResult(
  payload: ImageGenerationFormValues,
  requestId: string
): Promise<ImageStorageResult> {
  const filePath = path.join(process.cwd(), "public", PLACEHOLDER_FILE);
  const buffer = await readFile(filePath);
  const contentType = resolveContentType(PLACEHOLDER_FILE);
  const fallbackResult = buildFallbackResult(payload, buffer, contentType);

  const client = getLeemageClient();
  const { projectId } = getLeemageConfig();

  try {
    const { width, height } = payload;
    assertOutputCount("image", payload.imageCount);
    const totalBytes = buffer.byteLength * payload.imageCount;
    if (totalBytes > GENERATION_OUTPUT_MAX_TOTAL_BYTES) {
      throw new Error("GENERATION_OUTPUT_TOTAL_LIMIT");
    }
    const uploads = await mapWithConcurrency(
      Array.from({ length: payload.imageCount }),
      OUTBOUND_CONCURRENCY,
      async (_, index) => {
        const name = `${requestId}-${index + 1}${path.extname(
          PLACEHOLDER_FILE
        )}`;
        const file = buildUploadFile(buffer, name);
        return uploadLeemageFile(client, projectId, file, {
          ...imageUploadOptions(contentType),
          cleanup: { requestId, reason: "generation_output" },
        });
      },
    );

    return {
      status: "completed",
      result: {
        images: uploads.map((file) => mapFileToImage(file, width, height)),
      },
      artifacts: uploads.map((file) => mapFileToArtifact(file, width, height)),
    };
  } catch (error) {
    logSafeError("storage.upload.failed", error, { requestId, kind: "image", provider: "leemage", phase: "storage.upload" });
    return {
      status: "completed",
      result: fallbackResult,
      errorMessage:
        error instanceof Error ? error.message : "저장에 실패했습니다.",
    };
  }
}

export const leemageStorageAdapter: ImageStorageAdapter = {
  name: "leemage",
  checkAvailability: checkLeemageAvailability,
  uploadImages: uploadGeneratedImages,
};
