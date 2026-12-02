import { setTimeout } from "node:timers/promises";
import { prisma } from "@/server/db/prisma";
import { hashSubmissionPayload } from "@/server/generation-admission/submission-ledger";
import { ModalApiError, modalConnection } from "./client";

export function modalBatchConnection() {
  const { origin, key } = modalConnection();
  return { origin, principalHash: hashSubmissionPayload({ origin, key }) };
}

export async function waitForModalBatchRateLimit(connectionHash: string, signal?: AbortSignal) {
  while (true) {
    signal?.throwIfAborted();
    const [limit] = await prisma.$queryRaw<Array<{ delay: number }>>`
      SELECT ceil(extract(epoch FROM ("retryAt" - clock_timestamp())) * 1000)::double precision AS delay
      FROM "ModalBatchRateLimit" WHERE "connectionHash" = ${connectionHash}
    `;
    const delay = limit?.delay ?? 0;
    if (delay <= 0) return;
    await setTimeout(Math.min(delay, 10_000), undefined, { signal });
  }
}

export async function recordModalBatchRateLimit(connectionHash: string, error: unknown) {
  if (!(error instanceof ModalApiError) || error.code !== "MODAL_HTTP_429") return false;
  const delay = error.retryAfterMs ?? 60_000;
  await prisma.$executeRaw`
    INSERT INTO "ModalBatchRateLimit" ("connectionHash", "retryAt")
    VALUES (${connectionHash}, clock_timestamp() + (${delay}::bigint * interval '1 millisecond'))
    ON CONFLICT ("connectionHash") DO UPDATE
    SET "retryAt" = GREATEST("ModalBatchRateLimit"."retryAt", EXCLUDED."retryAt")
  `;
  return true;
}
