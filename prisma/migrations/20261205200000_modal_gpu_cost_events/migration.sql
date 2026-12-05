CREATE TABLE "ModalGpuCostEvent" (
    "id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    CONSTRAINT "ModalGpuCostEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ModalGpuCostEvent_publishedAt_createdAt_id_idx"
ON "ModalGpuCostEvent"("publishedAt", "createdAt", "id");
