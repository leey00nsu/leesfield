import type { QueueJob } from "@prisma/client";

export const MODAL_IMAGE_BATCH_JOB_PREFIX = "modal-image-batch:";

export function modalImageBatchDispatchId(job: Pick<QueueJob, "kind" | "snapshotRef">) {
  return job.kind === "generate_image" && job.snapshotRef.startsWith(MODAL_IMAGE_BATCH_JOB_PREFIX)
    ? job.snapshotRef.slice(MODAL_IMAGE_BATCH_JOB_PREFIX.length) : null;
}
