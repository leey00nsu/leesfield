import { withSpaceApi } from "@/server/external-api/spaces-http";
import { mediaAssetService } from "@/server/media-assets/media-asset-service";
import { externalAssetUploadSchema, externalUploadResponseSchema } from "@/shared/api/assets-contract";
import { readExternalJsonBody } from "@/server/http/bounded-body";
import { buildErrorResponse, jsonWithNoStore } from "@/server/http/response";
import { hasPlatformPermission } from "@/shared/api/platform-permissions";

export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  return withSpaceApi(request, async ({ ownerEmail, permissions }) => {
    const body = await readExternalJsonBody(request);
    if (!body.ok) return buildErrorResponse(body.code, body.status);
    const input = externalAssetUploadSchema.parse(body.body);
    if (input.projectIds?.length && !hasPlatformPermission(permissions, "assets:update")) {
      return buildErrorResponse("PLATFORM_PERMISSION_REQUIRED", 403);
    }
    const upload = await mediaAssetService.createUpload(ownerEmail, input);
    upload.upload.url = upload.upload.url.replace(/^\/api\/media-assets\//, "/api/external/assets/");
    return jsonWithNoStore(externalUploadResponseSchema.parse({ upload }), { status: 201 });
  }, "upload");
}
