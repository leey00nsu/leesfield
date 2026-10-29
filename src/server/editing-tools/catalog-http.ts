import { getSession } from "@/server/auth/session";
import { assertSessionMutationOrigin } from "@/server/http/request-origin";
import { JSON_BODY_LIMIT_BYTES, readRouteJsonBody } from "@/server/http/bounded-body";
import { buildErrorResponse, jsonWithNoStore } from "@/server/http/response";
import { logSafeError } from "@/server/observability/request-observability";
import { deleteEditingTool, listEditingTools, saveEditingTool } from "./catalog-service";
import { EditingToolError } from "./provider-registry";
import { editingToolProviders } from "./providers";
import { toolIdentifier } from "@/shared/editing-tools/tool-contract";

export async function editingToolCatalogHttp(request: Request, options: { key?: string; discovery?: boolean; providerId?:string; public?: boolean } = {}) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.adminEmail) return buildErrorResponse("UNAUTHORIZED", 401);
  if (request.method !== "GET") { const denied = assertSessionMutationOrigin(request); if (denied) return denied; }
  try {
    if (options.key && !toolIdentifier.safeParse(options.key).success) return buildErrorResponse("NOT_FOUND", 404);
    if (options.public) {
      const items = (await listEditingTools(true)).filter(tool => editingToolProviders.list().some(provider => provider.id === tool.provider && provider.available !== false))
        .map(({ key, label, capability, isDefault }) => ({ key, label, capability, isDefault }));
      return jsonWithNoStore({ items });
    }
    if (options.discovery) {
      const provider = editingToolProviders.get(options.providerId??"modal_comfyui");
      if (request.method === "GET") return jsonWithNoStore({ items: await provider.discover?.() ?? [] });
      const body = await readRouteJsonBody(request, JSON_BODY_LIMIT_BYTES);
      if (!body.ok) return buildErrorResponse(body.code, body.status);
      const input = body.body as { workflowId?: unknown; capability?: unknown };
      if (!input || !toolIdentifier.safeParse(input.workflowId).success || typeof input.workflowId !== "string") throw new EditingToolError("INVALID_REQUEST", 400);
      const draft = await provider.importDraft?.(input.workflowId, typeof input.capability === "string" ? input.capability : undefined);
      return jsonWithNoStore({ draft, ...(draft && provider.form ? { form: provider.form(draft) } : {}) });
    }
    if (request.method === "GET") {
      const items = await listEditingTools();
      const forms = Object.fromEntries(items.flatMap(tool => {
        try { const form = editingToolProviders.get(tool.provider).form?.(tool); return form ? [[tool.key, form]] : []; }
        catch { return []; }
      }));
      return jsonWithNoStore({ items, providers: editingToolProviders.list(), forms });
    }
    if (request.method === "DELETE" && options.key) { await deleteEditingTool(options.key); return jsonWithNoStore({ deleted: true }); }
    const body = await readRouteJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body.ok) return buildErrorResponse(body.code, body.status);
    const tool = await saveEditingTool(body.body, options.key);
    return jsonWithNoStore({ tool }, { status: options.key ? 200 : 201 });
  } catch (error) {
    if (error instanceof EditingToolError) return buildErrorResponse(error.code, error.status);
    logSafeError("editing_tool.catalog_failed", error);
    return buildErrorResponse("TOOL_REQUEST_FAILED", 500);
  }
}
