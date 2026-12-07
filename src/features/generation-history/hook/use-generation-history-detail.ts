"use client";
import { useQuery } from "@tanstack/react-query";
import type { MonitoringRequestDetail } from "@/features/monitoring-dashboard/model/types";
import type { GenerationBatchRef, HistoryGpuCost } from "@/shared/generation/history-detail";

export function useGenerationHistoryDetail(type: "image" | "video" | "audio", id: string, enabled: boolean, origin: "generation" | "edit") {
  return useQuery({
    queryKey: ["history", "detail", type, origin, id], enabled, staleTime: 30_000, retry: 1,
    refetchInterval: query => query.state.data?.gpuCost?.status === "pending" ? 5_000 : false,
    queryFn: async (): Promise<MonitoringRequestDetail & { gpuCost?: HistoryGpuCost; batch?: GenerationBatchRef }> => {
      const response = await fetch(`/api/history/${encodeURIComponent(id)}?type=${type}&origin=${origin}&view=detail`, { cache: "no-store" });
      if (!response.ok) throw new Error("HISTORY_DETAIL_UNAVAILABLE");
      return response.json();
    },
  });
}
