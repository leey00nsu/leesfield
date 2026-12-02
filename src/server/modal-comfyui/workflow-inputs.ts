import { modalExecutionLimits, type ModalManagedConfig } from "@/shared/model-catalog/modal-comfyui-contract";
import type { GradioContract, gradioInputValues } from "@/shared/model-catalog/gradio-contract";
import { gradioSchemaValidator } from "@/shared/model-catalog/gradio-json-schema";
import { ModalApiError } from "./client";

export async function prepareModalWorkflowInputs(
  config: ModalManagedConfig,
  contract: GradioContract,
  values: ReturnType<typeof gradioInputValues>,
  upload: (source: string, media: "image" | "video" | "audio", field: string, index: number) => Promise<string>,
) {
  const mapped = { ...values };
  const fileFields = contract.inputs.filter(field => field.kind === "file" || field.kind === "files");
  const fileCount = fileFields.reduce((count, field) => {
    const value = mapped[field.name];
    return count + (Array.isArray(value) ? value.filter(entry => entry !== null).length : value == null ? 0 : 1);
  }, 0);
  if (fileCount > modalExecutionLimits(config).max_input_files) throw new ModalApiError("MODAL_INPUT_COUNT_LIMIT");
  for (const field of fileFields) {
    const value = mapped[field.name];
    if (value == null) continue;
    const sources = field.kind === "files" ? value as (string | null)[] : [value as string];
    const defaults = Array.isArray(field.default) ? field.default : [field.default];
    const uploaded: (string | null)[] = [];
    for (const source of sources) {
      // A declared default names an input on Modal; submitted filenames must be uploaded.
      if (source === null || (defaults.includes(source) && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,159}$/.test(source))) {
        uploaded.push(source);
      } else {
        uploaded.push(await upload(source, field.media ?? "image", field.name, uploaded.length));
      }
    }
    mapped[field.name] = field.kind === "files" ? uploaded : uploaded[0]!;
  }
  const inputs: Record<string, unknown> = {};
  const advanced: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(mapped)) {
    if (key.startsWith("advanced__")) advanced[key.slice(10)] = value;
    else inputs[key] = value;
  }
  if (!gradioSchemaValidator(config.workflow.input_schema)(inputs) || !gradioSchemaValidator(config.workflow.advanced_schema)(advanced)) {
    throw new ModalApiError("MODAL_WIRE_INPUT_INVALID");
  }
  return { inputs, advanced };
}
