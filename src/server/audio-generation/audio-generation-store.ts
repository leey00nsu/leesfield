import type { AudioGenerationFormValues } from "@/features/audio-generation/model/audio-generation-schema";
import type {
  AudioGenerationResponse,
  AudioGenerationStatus,
} from "@/features/audio-generation/model/audio-generation-types";
import { getAudioGenerationByRequestId } from "@/server/audio-generation/audio-generation-repository";
import { submitAudioGeneration } from "@/server/audio-generation/audio-generation-submission";

export type AudioGenerationRecord = {
  id: string;
  status: AudioGenerationStatus;
  progress: number;
  createdAt?: string;
  finishedAt?: string | null;
  result?: AudioGenerationResponse["result"];
  errorMessage?: string;
};

function mapRecord(
  record: Awaited<ReturnType<typeof getAudioGenerationByRequestId>>,
): AudioGenerationRecord | null {
  if (!record) return null;
  const audios = (record.audios ?? []).filter((output) => Boolean(output.url));
  const result = audios.length
    ? {
        audios: audios.map((audio) => ({
          url: audio.url,
          ...(audio.assetId ? { assetId: audio.assetId } : {}),
          durationSec: audio.durationSec ?? undefined,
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

export async function createMockAudioGenerationWithLimit(
  payload: AudioGenerationFormValues,
  ownerEmail: string,
  apiKeyId: string | null = null,
  requestId?: string,
) {
  const { record } = await submitAudioGeneration({
    payload,
    ownerEmail,
    apiKeyId,
    requestId,
  });

  return {
    record: record satisfies AudioGenerationRecord,
    latest: null,
  };
}

export async function getAudioGeneration(
  id: string,
  ownerEmail: string,
  apiKeyId?: string | null,
) {
  const record = await getAudioGenerationByRequestId(id, ownerEmail, apiKeyId);
  return mapRecord(record);
}
