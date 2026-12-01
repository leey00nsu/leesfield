import { Prisma } from "@prisma/client";

/** A batch has one eligible position at a time, independent of browser polling. */
export function imageBatchBlocked(sourceType: Prisma.Sql, sourceId: Prisma.Sql) {
  return Prisma.sql`(${sourceType} = 'image_generation' AND EXISTS (
    SELECT 1 FROM "ImageGeneration" item
    JOIN "ImageGeneration" sibling ON sibling."batchId" = item."batchId" AND sibling.id <> item.id
    WHERE item.id = ${sourceId}
      AND (sibling.status IN ('processing','uploading')
        OR (sibling.status = 'pending' AND sibling."batchIndex" < item."batchIndex")
        OR EXISTS (
          SELECT 1 FROM "QueueJob" earlier
          JOIN "QueueAttempt" attempt ON attempt."jobId" = earlier.id
          JOIN "QueueReservation" held ON held."attemptId" = attempt.id
          WHERE earlier.kind = 'generate_image' AND earlier."sourceType" = 'image_generation'
            AND earlier."sourceId" = sibling.id AND held."releasedAt" IS NULL
            AND held.disposition = 'uncertain'
        ))
  ))`;
}
