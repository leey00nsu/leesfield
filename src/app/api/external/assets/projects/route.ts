import { withSpaceApi } from "@/server/external-api/spaces-http";
import { assetProjectService } from "@/server/media-assets/asset-project-service";
import { externalAssetProjectResponseSchema, externalAssetProjectsResponseSchema } from "@/shared/api/assets-contract";
import { readExternalJsonBody } from "@/server/http/bounded-body";
import { buildErrorResponse, jsonWithNoStore } from "@/server/http/response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withSpaceApi(request, async ({ ownerEmail }) => {
    const projects = await assetProjectService.list(ownerEmail);
    return jsonWithNoStore(externalAssetProjectsResponseSchema.parse({ projects }));
  });
}

export async function POST(request: Request) {
  return withSpaceApi(request, async ({ ownerEmail }) => {
    const body = await readExternalJsonBody(request);
    if (!body.ok) return buildErrorResponse(body.code, body.status);
    const project = await assetProjectService.create(ownerEmail, body.body);
    return jsonWithNoStore(externalAssetProjectResponseSchema.parse({ project }), { status: 201 });
  }, "write");
}
