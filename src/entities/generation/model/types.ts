import type { ImageVariants } from "@/shared/media-assets/image-variants";
import type { GenerationBatchRef } from "@/shared/generation/history-detail";
export type GenerationHistoryType = "image" | "video" | "audio" | "text" | "assistant" | "all";
export type GenerationHistorySort = "date_desc" | "date_asc";
export type GenerationHistoryStatus =
  | "pending"
  | "processing"
  | "uploading"
  | "completed"
  | "failed"
  | "cancelled";

export interface GenerationHistoryItem {
  batch?: GenerationBatchRef;
  batchGroup?: { id: string; matchingRuns: number; total: number };
  assistantSettings?: { outputMode: "text" | "list" | null };
  hidden?: boolean;
  outputText?: string | null;
  inputText?: string | null;
  imageVariants?: ImageVariants | null;
  id: string;
  type: "image" | "video" | "audio" | "text" | "assistant";
  origin?: "generation" | "edit";
  assetId?: string | null;
  graphId?: string | null;
  graphNodeId?: string | null;
  sourceAssetIds?: string[];
  operation?: {
    id: string;
    type: string;
    configVersion: number;
    parameters: unknown;
  } | null;
  status: GenerationHistoryStatus;
  prompt: string;
  model: string | null;
  createdAt: string;
  finishedAt?: string | null;
  updatedAt?: string | null;
  durationMs?: number | null;
  progress?: number | null;
  resultUrl: string | null;
  thumbnailUrl: string | null;
  inputImages?: string[];
  inputAudios?: string[];
  inputVideos?: string[];
  referenceText?: string | null;
  errorMessage: string | null;
}

export interface GenerationHistoryResponse {
  items: GenerationHistoryItem[];
  total: number | null;
  limit: number;
  offset: number;
  nextCursor?: string | null;
}
