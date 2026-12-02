ALTER TABLE "ExternalImageBatch" ADD COLUMN "modalConfig" JSONB;

CREATE TABLE "ModalImageBatchDispatch" (
    "id" TEXT NOT NULL PRIMARY KEY REFERENCES "ImageGenerationBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "batchId" TEXT NOT NULL REFERENCES "ExternalImageBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "idempotencyKey" TEXT NOT NULL,
    "origin" TEXT,
    "principalHash" TEXT,
    "body" TEXT,
    "firstPostAt" TIMESTAMP(3),
    "remoteId" TEXT,
    "statusPath" TEXT,
    "remoteVersion" TEXT,
    "endedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "ModalImageBatchDispatch_remoteId_key" ON "ModalImageBatchDispatch"("remoteId");
CREATE UNIQUE INDEX "ModalImageBatchDispatch_idempotencyKey_key" ON "ModalImageBatchDispatch"("idempotencyKey");
CREATE INDEX "ModalImageBatchDispatch_batchId_idx" ON "ModalImageBatchDispatch"("batchId");

ALTER TABLE "ExternalImageBatchAttempt"
    ADD COLUMN "modalDispatchId" TEXT REFERENCES "ModalImageBatchDispatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD COLUMN "modalAssetId" TEXT,
    ADD COLUMN "modalDownloadPath" TEXT,
    ADD COLUMN "modalRetryable" BOOLEAN,
    ADD COLUMN "modalCollectAt" TIMESTAMP(3),
    ADD COLUMN "modalCollectToken" TEXT,
    ADD COLUMN "modalCollectUntil" TIMESTAMP(3),
    ADD COLUMN "modalCollectFailures" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "modalCollectedAt" TIMESTAMP(3);
CREATE INDEX "ExternalImageBatchAttempt_modalDispatchId_idx" ON "ExternalImageBatchAttempt"("modalDispatchId");
CREATE INDEX "ExternalImageBatchAttempt_modalCollectAt_id_idx" ON "ExternalImageBatchAttempt"("modalCollectAt", "id");

CREATE TABLE "ModalBatchRateLimit" (
    "connectionHash" TEXT NOT NULL PRIMARY KEY,
    "retryAt" TIMESTAMP(3) NOT NULL
);
