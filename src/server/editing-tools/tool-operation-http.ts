import { getSession } from "@/server/auth/session";
import { assertSessionMutationOrigin } from "@/server/http/request-origin";
import { readRouteJsonBody, JSON_BODY_LIMIT_BYTES } from "@/server/http/bounded-body";
import { buildErrorResponse, jsonWithNoStore } from "@/server/http/response";
import { logSafeError } from "@/server/observability/request-observability";
import { startMediaOperationWorker } from "@/server/media-operations/media-operation-worker";
import { startToolOperation, getToolOperation, cancelToolOperation } from "./tool-operation-service";
import { EditingToolError } from "./provider-registry";

export async function toolOperationHttp(request: Request, ids: { graphId: string; nodeId: string; operationId?: string }) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.adminEmail) return buildErrorResponse("UNAUTHORIZED", 401);
  if (request.method !== "GET") { const denied = assertSessionMutationOrigin(request); if (denied) return denied; }
  try {
    if (request.method === "POST") {
      const body = await readRouteJsonBody(request, JSON_BODY_LIMIT_BYTES);
      if (!body.ok) return buildErrorResponse(body.code, body.status);
      const operation = await startToolOperation(session.adminEmail, ids.graphId, ids.nodeId, body.body);
      startMediaOperationWorker(); return jsonWithNoStore({ operation }, { status: 201 });
    }
    if (!ids.operationId) return buildErrorResponse("NOT_FOUND", 404);
    const operation = request.method === "DELETE" ? await cancelToolOperation(session.adminEmail, ids.graphId, ids.nodeId, ids.operationId)
      : await getToolOperation(session.adminEmail, ids.graphId, ids.nodeId, ids.operationId);
    if (request.method === "DELETE") startMediaOperationWorker();
    return jsonWithNoStore({ operation });
  } catch (error) {
    if (error instanceof EditingToolError) return buildErrorResponse(error.code, error.status);
    logSafeError("editing_tool.operation_failed", error); return buildErrorResponse("TOOL_REQUEST_FAILED", 500);
  }
}
