import { z } from "zod";
import { editingCapabilitySchema, editingToolDefinitions, editingToolInputSchema, TOOL_MAX_AUDIO_DURATION_MS, type EditingCapability, type EditingToolInput } from "@/shared/editing-tools/tool-contract";
import { modalManagedConfigSchema, modalDiscoveredWorkflowSchema, modalManagedInputContract, modalWorkflowIdSchema, type ModalManagedWorkflow } from "@/shared/model-catalog/modal-comfyui-contract";
import { gradioInputValues } from "@/shared/model-catalog/gradio-contract";
import { createModalClient, modalConnection, ModalApiError } from "@/server/modal-comfyui/client";
import { executeModalJob } from "@/server/modal-comfyui/executor";
import { modalJobRepository } from "@/server/modal-comfyui/job-repository";
import { mediaInspectionInternals } from "@/server/media-assets/media-inspection";
import { audioOutputMetadata } from "@/server/media-assets/audio-output-metadata";
import { EditingToolError, validateToolOutputs, type EditingToolOutput, type EditingToolProvider } from "./provider-registry";

const sampleUrl = "https://example.com/input";
function supportedCapability(workflow: ModalManagedWorkflow, capability: EditingCapability) {
  const definition = editingToolDefinitions[capability];
  const contract = modalManagedInputContract(workflow);
  const files = contract.inputs.filter(field => field.kind === "file" || field.kind === "files");
  const names = Object.values(workflow.outputs ?? {}).filter(output => output.role === "result").map(output => output.output_name);
  return files.length === 1 && files[0].kind === "file" && files[0].media === definition.input
    && workflow.output_media[0] === Object.values(definition.outputs)[0]
    && Object.keys(definition.outputs).every(name => names.includes(name) && workflow.required_outputs?.includes(name));
}
export function validateModalTool(tool: EditingToolInput): EditingToolInput {
  tool = editingToolInputSchema.parse(tool);
  if(tool.isActive&&!modalAvailable())throw new EditingToolError("TOOL_PROVIDER_UNAVAILABLE",503);
  const config = modalManagedConfigSchema.parse(tool.providerConfig), workflow = config.workflow;
  if (!workflow.version || (workflow.capability !== undefined && workflow.capability !== tool.capability) || !supportedCapability(workflow, tool.capability)) throw new EditingToolError("TOOL_WORKFLOW_INCOMPATIBLE");
  const contract = modalManagedInputContract(workflow), definition = editingToolDefinitions[tool.capability];
  const file = contract.inputs.find(field => field.name === tool.inputBinding);
  if (!file || file.kind !== "file" || file.media !== definition.input || Object.hasOwn(tool.defaults, tool.inputBinding)) throw new EditingToolError("TOOL_INPUT_BINDING_INVALID");
  if (Object.entries(tool.outputBindings).some(([name, remote]) => name !== remote)) throw new EditingToolError("TOOL_OUTPUT_BINDINGS_INVALID");
  for (const name of Object.keys(tool.defaults)) if (contract.inputs.find(field => field.name === name)?.kind === "file") throw new EditingToolError("TOOL_DEFAULT_FILE_INVALID");
  gradioInputValues(contract, { dynamicParams: { ...tool.defaults, [tool.inputBinding]: sampleUrl } });
  // 서버에서 허용한 config만 보존한다. 원격 workflow는 비밀값을 선언할 수 없다.
  return { ...tool, providerConfig: config };
}
export function buildModalToolDraft(raw: unknown, capabilityInput?: string): EditingToolInput {
  const workflow = modalDiscoveredWorkflowSchema.parse(raw);
  const capability = workflow.capability;
  if (capabilityInput && editingCapabilitySchema.parse(capabilityInput) !== capability) throw new EditingToolError("TOOL_WORKFLOW_INCOMPATIBLE");
  if (!capability || !supportedCapability(workflow, capability)) throw new EditingToolError("TOOL_WORKFLOW_INCOMPATIBLE");
  const contract = modalManagedInputContract(workflow);
  const input = contract.inputs.find(field => field.kind === "file")!;
  return validateModalTool(editingToolInputSchema.parse({ key: "tool-" + workflow.id, label: workflow.name, capability,
    provider: "modal_comfyui", providerConfig: { connection_id: "default", workflow_id: workflow.id, timeout_ms: 900_000, workflow },
    inputBinding: input.name, outputBindings: Object.fromEntries(Object.keys(editingToolDefinitions[capability].outputs).map(name => [name, name])),
    defaults: Object.fromEntries(contract.inputs.filter(field => field.default !== undefined && field.kind !== "file" && field.kind !== "files").map(field => [field.name, field.default])), isActive: false, isDefault: false }));
}
const discoveryClient = () => createModalClient(60_000, { request_timeout_ms: 60_000 });
function modalAvailable(){try{modalConnection();return true;}catch{return false;}}
export const modalEditingToolProvider: EditingToolProvider = {
  id: "modal_comfyui", label: "Modal ComfyUI", available:modalAvailable, validate: validateModalTool,
  form(tool) { return modalManagedInputContract(modalManagedConfigSchema.parse(tool.providerConfig).workflow); },
  inputLimits(tool) {
    const config=modalManagedConfigSchema.parse(tool.providerConfig);
    return {maxBytes:Math.min(config.workflow.limits?.max_input_bytes??52_428_800,config.limits?.max_input_bytes??52_428_800),
      maxDurationMs:Math.min(TOOL_MAX_AUDIO_DURATION_MS,(config.workflow.limits?.max_audio_duration_seconds??1200)*1000,(config.limits?.max_audio_duration_seconds??1200)*1000)};
  },
  async discover() {
    const response = z.object({ workflows: z.array(z.unknown()).max(100) }).parse(await discoveryClient().json("/api/workflows"));
    return response.workflows.flatMap(raw => {
      try { const tool = buildModalToolDraft(raw); const config = modalManagedConfigSchema.parse(tool.providerConfig);
        return [{ id: config.workflow_id, name: tool.label, capability: tool.capability }]; } catch { return []; }
    });
  },
  async importDraft(id, capability) {
    modalWorkflowIdSchema.parse(id);
    const workflow = await discoveryClient().json("/api/workflows/" + id);
    const draft = buildModalToolDraft(workflow, capability);
    if (modalManagedConfigSchema.parse(draft.providerConfig).workflow_id !== id) throw new EditingToolError("TOOL_WORKFLOW_MISMATCH");
    return draft;
  },
  async execute({ tool: raw, sourceUrl, requestId, signal }) {
    const tool = validateModalTool(raw);
    let collected=false;
    try {
      const result = await executeModalJob(tool.providerConfig, { dynamicParams: { ...tool.defaults, [tool.inputBinding]: sourceUrl } }, requestId, modalJobRepository,
        { signal, ...(tool.capability === "background_removal" ? { outputNames: ["foreground"] } : {}) });
      collected=true;
      const outputs: EditingToolOutput[] = [];
      for (const [name, remote] of Object.entries(tool.outputBindings)) {
        const matches = result.outputs.filter(output => output.outputName === remote);
        if (matches.length !== 1) throw new EditingToolError("TOOL_OUTPUT_INVALID");
        const output = matches[0];
        if (output.mediaType === "text") {
          outputs.push({ name, kind: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(output.buffer) });
        } else if (output.mediaType === "image") {
          const dimensions = mediaInspectionInternals.imageDimensions(output.buffer, output.contentType);
          if (output.contentType !== "image/png" || !dimensions || dimensions.width < 1 || dimensions.height < 1 || dimensions.width > 8192 || dimensions.height > 8192
            || dimensions.width * dimensions.height > 32 * 1024 * 1024 || name === "foreground" && ![4, 6].includes(output.buffer[25])) throw new EditingToolError("TOOL_OUTPUT_IMAGE_INVALID");
          outputs.push({ name, kind: "image", buffer: output.buffer, contentType: output.contentType });
        } else if (output.mediaType === "audio") {
          const [duration] = await audioOutputMetadata(["data:" + output.contentType + ";base64," + output.buffer.toString("base64")]);
          if (!duration || duration * 1000 > TOOL_MAX_AUDIO_DURATION_MS) throw new EditingToolError("TOOL_OUTPUT_AUDIO_INVALID");
          outputs.push({ name, kind: "audio", buffer: output.buffer, contentType: output.contentType });
        } else throw new EditingToolError("TOOL_OUTPUT_MEDIA");
      }
      return validateToolOutputs(tool, outputs);
    } catch (error) {
      if (error instanceof EditingToolError) throw error;
      if (error instanceof ModalApiError) throw new EditingToolError(error.code, 502, error.remoteStopped === true);
      throw new EditingToolError("TOOL_EXECUTION_FAILED", 502, collected);
    }
  },
};
