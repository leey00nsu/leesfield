export type HistoryInputMedia = {
  assetId: string | null;
  type: "image" | "video" | "audio";
  role: string;
  sortOrder: number;
  url: string;
};

export type HistoryGpuCost = {
  status: "estimated" | "no_gpu" | "pending" | "unknown";
  usd: number | null;
  gpuType: string | null;
  gpuCount: number | null;
  seconds: number | null;
  rateUsdPerSecond: number | null;
  rateVersion: string | null;
  modalJobId: string | null;
  batch: { comboKey: string; modalBatchId: string | null; modalItemId: string } | null;
};
export type GenerationBatchRef = { batchId: string; comboKey: string; position: number; total: number; ordinal: number };
