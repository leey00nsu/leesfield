CREATE TYPE "ExternalImageBatchAttemptState" AS ENUM ('waiting', 'submitted', 'failed');

CREATE TABLE "ExternalImageBatch" (
    "id" TEXT NOT NULL,
    "ownerEmail" TEXT NOT NULL,
    "apiKeyId" TEXT NOT NULL,
    "idempotencyHash" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "modelKey" TEXT NOT NULL,
    "projectIds" TEXT[] NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextDispatchAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ExternalImageBatch_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ExternalImageBatchItem" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "comboKey" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    CONSTRAINT "ExternalImageBatchItem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ExternalImageBatchItem_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ExternalImageBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "ExternalImageBatchAttempt" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "state" "ExternalImageBatchAttemptState" NOT NULL DEFAULT 'waiting',
    "requestId" TEXT NOT NULL,
    "errorCode" TEXT,
    "collectRequestId" TEXT,
    "collectJobId" TEXT,
    CONSTRAINT "ExternalImageBatchAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ExternalImageBatchAttempt_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "ExternalImageBatchItem"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "ExternalImageBatchRetry" (
    "batchId" TEXT NOT NULL,
    "idempotencyHash" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    CONSTRAINT "ExternalImageBatchRetry_pkey" PRIMARY KEY ("batchId", "idempotencyHash"),
    CONSTRAINT "ExternalImageBatchRetry_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ExternalImageBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ExternalImageBatch_ownerEmail_apiKeyId_idempotencyHash_key" ON "ExternalImageBatch"("ownerEmail", "apiKeyId", "idempotencyHash");
CREATE INDEX "ExternalImageBatch_nextDispatchAt_id_idx" ON "ExternalImageBatch"("nextDispatchAt", "id");
CREATE UNIQUE INDEX "ExternalImageBatchItem_batchId_comboKey_key" ON "ExternalImageBatchItem"("batchId", "comboKey");
CREATE UNIQUE INDEX "ExternalImageBatchItem_batchId_position_key" ON "ExternalImageBatchItem"("batchId", "position");
CREATE UNIQUE INDEX "ExternalImageBatchAttempt_requestId_key" ON "ExternalImageBatchAttempt"("requestId");
CREATE UNIQUE INDEX "ExternalImageBatchAttempt_itemId_ordinal_key" ON "ExternalImageBatchAttempt"("itemId", "ordinal");
CREATE INDEX "ExternalImageBatchAttempt_state_itemId_idx" ON "ExternalImageBatchAttempt"("state", "itemId");
