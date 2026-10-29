import { toolOperationHttp } from "@/server/editing-tools/tool-operation-http";
import { withRequestObservability } from "@/server/observability/request-observability";
export const dynamic = "force-dynamic";
export const POST = withRequestObservability("/api/generation-graphs/[graphId]/nodes/[nodeId]/editing-tools",
  async (request: Request, context: { params: Promise<{ graphId: string; nodeId: string }> }) => toolOperationHttp(request, await context.params));
