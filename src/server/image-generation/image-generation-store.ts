import type {
  ImageGenerationResponse,
  ImageGenerationStatus,
} from "@/features/image-generation/model/image-generation-types";
import { getImageGenerationBatchRecords, getImageGenerationByRequestId } from "@/server/image-generation/image-generation-repository";

export type ImageGenerationRecord = {
  id: string;
  status: ImageGenerationStatus;
  progress: number;
  createdAt?: string;
  finishedAt?: string | null;
  result?: ImageGenerationResponse["result"];
  errorMessage?: string;
};

function mapRecord(
  record: Awaited<ReturnType<typeof getImageGenerationByRequestId>>,
): ImageGenerationRecord | null {
  if (!record) return null;
  const images = (record.images ?? []).filter((output) => Boolean(output.url));
  const result = images.length
    ? {
        images: images.map((image) => ({
          url: image.url,
          ...(image.assetId ? { assetId: image.assetId } : {}),
          width: image.width ?? undefined,
          height: image.height ?? undefined,
        })),
      }
    : undefined;

  return {
    id: record.requestId,
    status: record.status,
    progress: record.progress,
    createdAt: record.createdAt?.toISOString(),
    finishedAt: record.finishedAt?.toISOString() ?? null,
    result,
    errorMessage: record.errorMessage ?? undefined,
  };
}

export async function getGeneration(
  id: string,
  ownerEmail: string,
  apiKeyId?: string | null,
) {
  const record = await getImageGenerationByRequestId(id, ownerEmail, apiKeyId);
  return mapRecord(record);
}

export async function getImageGenerationBatch(batchId: string, ownerEmail: string) {
  const records = await getImageGenerationBatchRecords(batchId, ownerEmail);
  if (!records) return null;
  return { batchId, items: records.flatMap((record) => {
    const mapped = mapRecord(record);
    if (!mapped) return [];
    const { id, ...rest } = mapped;
    return [{ requestId: id, ...rest }];
  }) };
}
