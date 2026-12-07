import { z } from "zod";
import { consoleChildQuerySchema } from "./job-queue-console-contract";

export const consoleBatchListSchema = consoleChildQuerySchema.extend({ batchId: z.uuid().optional() });
export const consoleBatchItemsSchema = consoleChildQuerySchema.extend({ q: z.string().trim().min(1).max(200).optional() });

export const consoleBatchStatuses = [
  "waiting", "queued", "running", "saving", "completed", "failed", "cancelled", "reconciliation_required",
] as const;
export type ConsoleBatchStatus = typeof consoleBatchStatuses[number];
export type ConsoleBatchMedia = "image" | "video" | "audio";
export type ConsoleBatchInput = Record<string, string | number | boolean>;
export type ConsoleBatchListItem = {
  id: string;
  mediaType: ConsoleBatchMedia;
  model: string;
  acceptedAt: string;
  itemCount: number;
};
export type ConsoleBatchDetail = ConsoleBatchListItem & {
  counts: Record<ConsoleBatchStatus, number>;
  resultCount: number;
  executionEndedAt: string | null;
  resultsFinalizedAt: string | null;
  commonInput: ConsoleBatchInput;
  cost?: ConsoleBatchCost;
};
export type ConsoleBatchCost = {
  usd: number | null;
  measured: number;
  total: number;
  pending: number;
  unknown: number;
  noGpu: number;
};
export type ConsoleBatchCostAttempt = {
  ordinal: number;
  requestId: string;
  status: "estimated" | "no_gpu" | "pending" | "unknown" | "not_applicable";
  usd: number | null;
  reused: boolean;
};
export type ConsoleBatchItem = {
  id: string;
  position: number;
  comboKey: string;
  prompt: string | null;
  input: ConsoleBatchInput;
  status: ConsoleBatchStatus;
  failureCode: string | null;
  requestId: string | null;
  jobId: string | null;
  attempt: number | null;
  costAttempts?: ConsoleBatchCostAttempt[];
  outputs: Array<{ assetId: string; url: string; imageVariants?: unknown }>;
};
