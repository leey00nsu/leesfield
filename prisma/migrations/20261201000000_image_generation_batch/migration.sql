CREATE TABLE "ImageGenerationBatch" (
    "id" TEXT NOT NULL,
    "ownerEmail" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ImageGenerationBatch_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "ImageGeneration"
ADD COLUMN "batchId" TEXT,
ADD COLUMN "batchIndex" INTEGER,
ADD CONSTRAINT "ImageGeneration_batch_pair_check" CHECK (
    ("batchId" IS NULL AND "batchIndex" IS NULL)
    OR ("batchId" IS NOT NULL AND "batchIndex" IS NOT NULL AND "batchIndex" >= 0)
);

CREATE UNIQUE INDEX "ImageGeneration_batchId_batchIndex_key" ON "ImageGeneration"("batchId", "batchIndex");
ALTER TABLE "ImageGeneration" ADD CONSTRAINT "ImageGeneration_batchId_fkey"
FOREIGN KEY ("batchId") REFERENCES "ImageGenerationBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
