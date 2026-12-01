import { getSession } from "@/server/auth/session";
import { getImageGenerationBatch } from "@/server/image-generation/image-generation-store";
import { buildErrorResponse, jsonWithNoStore } from "@/server/http/response";
import { withRequestObservability } from "@/server/observability/request-observability";

export const dynamic = "force-dynamic";
export const revalidate = 0;

async function getHandler(_request: Request, { params }: { params: Promise<{ batchId: string }> }) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.adminEmail) return buildErrorResponse("UNAUTHORIZED", 401);
  const { batchId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(batchId)) return buildErrorResponse("NOT_FOUND", 404);
  const batch = await getImageGenerationBatch(batchId, session.adminEmail);
  return batch ? jsonWithNoStore(batch) : buildErrorResponse("NOT_FOUND", 404);
}

export const GET = withRequestObservability("/api/image-generation/batches/[batchId]", getHandler);
