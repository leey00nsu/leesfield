import { toolOperationHttp } from "@/server/editing-tools/tool-operation-http";
type Context = { params: Promise<{ graphId: string; nodeId: string; operationId: string }> };
export async function GET(request: Request, context: Context) { return toolOperationHttp(request, await context.params); }
export const DELETE = GET;
