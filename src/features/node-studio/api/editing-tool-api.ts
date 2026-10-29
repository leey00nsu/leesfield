import { GenerationGraphApiError } from "./generation-graph-api";
import type { ToolOperationDto, ToolOperationRequest } from "@/shared/editing-tools/tool-operation-contract";
import type { EditingToolSummary } from "@/shared/editing-tools/tool-contract";
const base = (graph: string, node: string) => `/api/generation-graphs/${encodeURIComponent(graph)}/nodes/${encodeURIComponent(node)}/editing-tools`;
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new GenerationGraphApiError(response.status, body.message ?? "TOOL_REQUEST_FAILED");
  return body;
}
export const editingToolApi = {
  list: async (): Promise<EditingToolSummary[]> => (await request<{ items: EditingToolSummary[] }>("/api/editing-tools")).items,
  start: async (graph: string, node: string, input: ToolOperationRequest) => (await request<{ operation: ToolOperationDto }>(base(graph, node), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(90_000),
  })).operation,
  get: async (graph: string, node: string, id: string, signal?: AbortSignal) => (await request<{ operation: ToolOperationDto }>(base(graph, node) + "/" + encodeURIComponent(id), { signal })).operation,
  cancel: async (graph: string, node: string, id: string) => (await request<{ operation: ToolOperationDto }>(base(graph, node) + "/" + encodeURIComponent(id), { method: "DELETE", signal: AbortSignal.timeout(10_000) })).operation,
};
