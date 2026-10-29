CREATE TABLE "EditingTool" (
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "capability" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "providerConfig" JSONB NOT NULL,
  "inputBinding" TEXT NOT NULL,
  "outputBindings" JSONB NOT NULL,
  "defaults" JSONB NOT NULL,
  "concurrentLimit" INTEGER NOT NULL DEFAULT 1,
  "isActive" BOOLEAN NOT NULL DEFAULT false,
  "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EditingTool_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EditingTool_active_default" CHECK (NOT "isDefault" OR "isActive"),
  CONSTRAINT "EditingTool_concurrency" CHECK ("concurrentLimit" BETWEEN 1 AND 16),
  CONSTRAINT "EditingTool_capability" CHECK ("capability" IN ('background_removal', 'vocal_separation', 'transcription'))
);
CREATE UNIQUE INDEX "EditingTool_key_key" ON "EditingTool"("key");
CREATE INDEX "EditingTool_capability_isActive_idx" ON "EditingTool"("capability", "isActive");
CREATE UNIQUE INDEX "EditingTool_active_default_key" ON "EditingTool"("capability") WHERE "isDefault" AND "isActive";
ALTER TABLE "MediaOperation" ADD COLUMN "outputText" TEXT;
