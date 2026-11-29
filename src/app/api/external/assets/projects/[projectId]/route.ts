import { withSpaceApi } from "@/server/external-api/spaces-http";
import { assetProjectService } from "@/server/media-assets/asset-project-service";
import { externalAssetProjectResponseSchema } from "@/shared/api/assets-contract";
import { readExternalJsonBody } from "@/server/http/bounded-body";
import { buildErrorResponse, jsonWithNoStore } from "@/server/http/response";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ projectId: string }> };

export async function PATCH(request: Request, context: Context) {
  return withSpaceApi(request, async ({ ownerEmail }) => {
    const body = await readExternalJsonBody(request);
    if (!body.ok) return buildErrorResponse(body.code, body.status);
    const project = await assetProjectService.update(ownerEmail, (await context.params).projectId, body.body);
    return jsonWithNoStore(externalAssetProjectResponseSchema.parse({ project }));
  }, "write");
}

export async function DELETE(request: Request, context: Context) {
  return withSpaceApi(request, async ({ ownerEmail }) => {
    const body = await readExternalJsonBody(request);
    if (!body.ok) return buildErrorResponse(body.code, body.status);
    await assetProjectService.delete(ownerEmail, (await context.params).projectId, body.body);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }, "write");
}
