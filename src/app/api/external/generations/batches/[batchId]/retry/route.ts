import { postExternalImageBatch } from "@/server/image-generation/external-image-batch-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request, { params }: { params: Promise<{ batchId: string }> }) {
  return postExternalImageBatch(request, (await params).batchId);
}
