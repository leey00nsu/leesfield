import type {
  GenerationHistoryResponse,
  GenerationHistorySort,
  GenerationHistoryType,
} from "@/entities/generation/model/types";

export interface HistoryQueryParams {
  type: GenerationHistoryType;
  query: string;
  model?: string;
  prompt?: string;
  batchId?: string;
  groupBatches?: boolean;
  hidden?: boolean;
  sort: GenerationHistorySort;
  limit: number;
  offset?: number;
  cursor?: string | null;
  status?: string;
  includeTotal?: boolean;
}

function buildHistoryUrl(params: HistoryQueryParams) {
  const searchParams = new URLSearchParams();
  if (params.type) searchParams.set("type", params.type);
  if (params.model) searchParams.set("model", params.model);
  if (params.prompt) searchParams.set("prompt", params.prompt);
  if (params.batchId) searchParams.set("batchId", params.batchId);
  if (params.groupBatches) searchParams.set("groupBatches", "true");
  if (params.hidden !== undefined) searchParams.set("hidden", String(params.hidden));
  if (params.query) searchParams.set("query", params.query);
  if (params.sort) searchParams.set("sort", params.sort);
  searchParams.set("limit", String(params.limit));
  if (params.offset !== undefined) searchParams.set("offset", String(params.offset));
  if (params.cursor) searchParams.set("cursor", params.cursor);
  if (params.status) searchParams.set("status", params.status);
  if (params.includeTotal !== undefined) searchParams.set("includeTotal", String(params.includeTotal));

  return `/api/history?${searchParams.toString()}`;
}

export async function fetchHistory(
  params: HistoryQueryParams,
  options?: { signal?: AbortSignal },
): Promise<GenerationHistoryResponse> {
  const response = await fetch(buildHistoryUrl(params), {
    method: "GET",
    cache: "no-store",
    signal: options?.signal,
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const message = payload?.message ?? "히스토리 조회에 실패했습니다.";
    throw new Error(message);
  }

  const result = await response.json().catch(() => {
    throw new Error("응답 파싱에 실패했습니다.");
  });

  return result as GenerationHistoryResponse;
}
