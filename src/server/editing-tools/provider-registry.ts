import type { EditingToolInput, ToolOutputKind } from "@/shared/editing-tools/tool-contract";
import type { GradioContract } from "@/shared/model-catalog/gradio-contract";
import { editingToolDefinitions, TOOL_TEXT_MAX_BYTES, TOOL_TEXT_MAX_LENGTH } from "@/shared/editing-tools/tool-contract";
import { GENERATION_OUTPUT_LIMITS, GENERATION_OUTPUT_MAX_TOTAL_BYTES } from "@/server/http/bounded-io";

export type EditingToolOutput = { name: string } & (
  | { kind: "text"; text: string }
  | { kind: "image" | "audio"; buffer: Buffer; contentType: string }
);
export interface EditingToolProvider {
  id: string;
  label: string;
  available?(): boolean;
  validate(tool: EditingToolInput): EditingToolInput;
  inputLimits?(tool: EditingToolInput): { maxBytes: number; maxDurationMs: number };
  discover?(): Promise<unknown[]>;
  importDraft?(workflowId: string, capability?: string): Promise<EditingToolInput>;
  form?(tool: EditingToolInput): GradioContract;
  execute(input: { tool: EditingToolInput; sourceUrl: string; requestId: string; signal: AbortSignal }): Promise<EditingToolOutput[]>;
}
export class EditingToolError extends Error {
  constructor(readonly code: string, readonly status = 422, readonly stopped = true) { super(code); }
}
export function createEditingToolRegistry(providers: readonly EditingToolProvider[]) {
  const entries = new Map(providers.map(provider => [provider.id, provider]));
  if (entries.size !== providers.length) throw new Error("TOOL_PROVIDER_DUPLICATE");
  return {
    list: () => providers.map(({ id, label, available, discover, importDraft }) => ({ id, label, available: available?.() ?? true, canImport:Boolean(discover&&importDraft) })),
    get(id: string) {
      const provider = entries.get(id);
      if (!provider) throw new EditingToolError("TOOL_PROVIDER_UNAVAILABLE", 503);
      return provider;
    },
  };
}
export function validateToolOutputs(tool: EditingToolInput, outputs: EditingToolOutput[]) {
  const expected: Record<string, ToolOutputKind> = editingToolDefinitions[tool.capability].outputs;
  if (outputs.length !== Object.keys(expected).length || outputs.some(output => !Object.hasOwn(expected, output.name))
    || new Set(outputs.map(output => output.name)).size !== outputs.length)
    throw new EditingToolError("TOOL_OUTPUT_INVALID");
  let bytes=0;
  for (const output of outputs) {
    if (expected[output.name] !== output.kind) throw new EditingToolError("TOOL_OUTPUT_MEDIA");
    if (output.kind === "text") {
      if (output.text.length > TOOL_TEXT_MAX_LENGTH || Buffer.byteLength(output.text, "utf8") > TOOL_TEXT_MAX_BYTES)
        throw new EditingToolError("TOOL_TEXT_TOO_LARGE");
    } else {
      if(!Buffer.isBuffer(output.buffer)||!output.buffer.length)throw new EditingToolError("TOOL_OUTPUT_EMPTY");
      bytes+=output.buffer.length;
      if(output.buffer.length>GENERATION_OUTPUT_LIMITS[output.kind]||bytes>GENERATION_OUTPUT_MAX_TOTAL_BYTES)throw new EditingToolError("TOOL_OUTPUT_TOO_LARGE");
      if(!output.contentType.startsWith(output.kind+"/"))throw new EditingToolError("TOOL_OUTPUT_MEDIA");
    }
  }
  return outputs;
}
