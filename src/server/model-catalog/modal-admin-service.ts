import { z } from "zod";
import { createModalClient, ModalApiError } from "@/server/modal-comfyui/client";
import { buildModalModelDraft } from "@/server/modal-comfyui/importer";
import { modalDiscoveredWorkflowSchema, modalExecutionLimitsSchema, modalExecutionLimits } from "@/shared/model-catalog/modal-comfyui-contract";
import { externalAdminModalImportSchema } from "@/shared/api/platform-admin-contract";

// Workflow discovery can outlast the execution transport's default budget.
const workflowDiscoveryClient = () => createModalClient(60_000, { request_timeout_ms: 60_000 });

export async function listModalAdminWorkflows() {
  const data = z.object({ workflows: z.array(z.unknown()).max(100) }).parse(await workflowDiscoveryClient().json("/api/workflows"));
  return { items: data.workflows.flatMap<{ id: string; name: string; type: string; supported: boolean; message: string | null; limits?: z.infer<typeof modalExecutionLimitsSchema> }>((raw) => {
    const id = (raw as { id?: unknown })?.id;
    try {
      const workflow = modalDiscoveredWorkflowSchema.parse(raw);
      if (workflow.capability !== null || workflow.category === "audio") return [];
      const draft = buildModalModelDraft(workflow);
      return [{ id: String(id), name: draft.label, type: draft.type, supported: true, message: null,
        limits: draft.provider === "modal_comfyui" ? modalExecutionLimits(draft.providerConfig) : undefined }];
    } catch { return [{ id: String(id), name: String(id), type: "unknown", supported: false, message: "MODAL_CONTRACT_INVALID" }]; }
  }) };
}
export async function importModalAdminWorkflow(body: unknown) {
  const { workflowId, limits, timeoutMs } = externalAdminModalImportSchema.parse(body);
  const workflow = modalDiscoveredWorkflowSchema.parse(await workflowDiscoveryClient().json("/api/workflows/" + workflowId));
  const draft = buildModalModelDraft(workflow);
  if (draft.provider !== "modal_comfyui" || draft.providerConfig.workflow_id !== workflowId) throw new ModalApiError("MODAL_WORKFLOW_MISMATCH");
  draft.providerConfig = { ...draft.providerConfig, ...(limits ? { limits } : {}), ...(timeoutMs ? { timeout_ms: timeoutMs } : {}) };
  return { draft };
}
