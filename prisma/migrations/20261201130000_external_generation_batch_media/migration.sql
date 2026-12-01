ALTER TABLE "ExternalImageBatch" ADD COLUMN "mediaType" "MediaType" NOT NULL DEFAULT 'image';
ALTER TABLE "ExternalImageBatchItem"
    ADD COLUMN "pendingInputFiles" JSONB,
    ADD COLUMN "inputPreparationToken" TEXT,
    ADD COLUMN "inputPreparationUntil" TIMESTAMP(3);
