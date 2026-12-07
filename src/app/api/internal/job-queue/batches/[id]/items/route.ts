import { queueConsoleRead } from "@/server/job-queue/job-queue-console-http";

export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return queueConsoleRead(request, "batch-items", (await context.params).id);
}
