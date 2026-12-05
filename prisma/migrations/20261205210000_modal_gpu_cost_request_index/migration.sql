CREATE INDEX "ModalGpuCostEvent_requestId_idx"
ON "ModalGpuCostEvent" (("payload" ->> 'requestId'));
