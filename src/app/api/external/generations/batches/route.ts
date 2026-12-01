import { postExternalImageBatch } from "@/server/image-generation/external-image-batch-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = (request: Request) => postExternalImageBatch(request);
