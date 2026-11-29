import { withSpaceApi } from "@/server/external-api/spaces-http";
import { mediaAssetService } from "@/server/media-assets/media-asset-service";
import { assetOrganizationService } from "@/server/media-assets/asset-organization-service";
import { updatePublicAssetMetadataSchema } from "@/shared/media-assets/asset-organization-contract";
import { readExternalJsonBody } from "@/server/http/bounded-body";
import { externalAssetResponseSchema } from "@/shared/api/assets-contract";
import { buildErrorResponse, jsonWithNoStore } from "@/server/http/response";

export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ assetId: string }> }) {
  return withSpaceApi(request, async ({ ownerEmail }) => {
    const asset = await mediaAssetService.get(ownerEmail, (await context.params).assetId);
    return asset.status === "completed" ? jsonWithNoStore(externalAssetResponseSchema.parse({ asset })) : buildErrorResponse("MEDIA_ASSET_NOT_FOUND", 404);
  });
}

export async function PATCH(request: Request, context: { params: Promise<{ assetId: string }> }) {
  return withSpaceApi(request, async ({ ownerEmail }) => {
    const body = await readExternalJsonBody(request);
    if (!body.ok) return buildErrorResponse(body.code, body.status);
    const asset = await assetOrganizationService.patch(ownerEmail, (await context.params).assetId, updatePublicAssetMetadataSchema.parse(body.body));
    return jsonWithNoStore(externalAssetResponseSchema.parse({ asset }));
  }, "write");
}
