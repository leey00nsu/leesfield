import { readExternalImageBatch } from "@/server/image-generation/external-image-batch-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ batchId: string }> }) {
  return readExternalImageBatch(request, (await params).batchId);
}
