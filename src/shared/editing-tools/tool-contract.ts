import { z } from "zod";

export const editingCapabilities = ["background_removal", "vocal_separation", "transcription"] as const;
export const editingCapabilitySchema = z.enum(editingCapabilities);
export type EditingCapability = z.infer<typeof editingCapabilitySchema>;
export type ToolOutputKind = "image" | "audio" | "text";
export const editingToolDefinitions = {
  background_removal: { input: "image", outputs: { foreground: "image" }, visible: ["foreground"] },
  vocal_separation: { input: "audio", outputs: { vocals: "audio", instrumental: "audio" }, visible: ["vocals", "instrumental"] },
  transcription: { input: "audio", outputs: { transcript: "text" }, visible: ["transcript"] },
} as const;
export const TOOL_TEXT_MAX_BYTES = 80 * 1024;
export const TOOL_TEXT_MAX_LENGTH = 20_000;
export const TOOL_MAX_AUDIO_DURATION_MS = 20 * 60 * 1000;
export const toolIdentifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
export const editingToolInputSchema = z.object({
  key: toolIdentifier, label: z.string().trim().min(1).max(120), capability: editingCapabilitySchema,
  provider: toolIdentifier, providerConfig: z.record(z.string(), z.unknown()),
  inputBinding: z.string().min(1).max(128), outputBindings: z.record(z.string(), z.string().min(1).max(128)),
  defaults: z.record(z.string(), z.unknown()).default({}), concurrentLimit: z.number().int().min(1).max(16).default(1),
  isActive: z.boolean().default(false), isDefault: z.boolean().default(false),
}).strict().superRefine((tool, ctx) => {
  const expected = Object.keys(editingToolDefinitions[tool.capability].outputs);
  const names = Object.keys(tool.outputBindings);
  const legacyMask = tool.capability === "background_removal" && names.length === 2 && names.includes("mask");
  if (names.length !== expected.length + Number(legacyMask) || expected.some(name => !Object.hasOwn(tool.outputBindings, name))
    || new Set(Object.values(tool.outputBindings)).size !== names.length)
    ctx.addIssue({ code: "custom", path: ["outputBindings"], message: "TOOL_OUTPUT_BINDINGS_INVALID" });
  if (tool.isDefault && !tool.isActive) ctx.addIssue({ code: "custom", path: ["isDefault"], message: "TOOL_DEFAULT_INACTIVE" });
}).transform(tool => {
  // Read old registrations and frozen operations without retaining a new mask output.
  if (tool.capability !== "background_removal") return tool;
  return { ...tool, outputBindings: { foreground: tool.outputBindings.foreground } };
});
export type EditingToolInput = z.infer<typeof editingToolInputSchema>;
export type EditingToolRecord = EditingToolInput & { id: string; createdAt: string; updatedAt: string };
export type EditingToolSummary = Pick<EditingToolInput, "key" | "label" | "capability" | "isDefault">;
export function selectEditingTool<T extends EditingToolSummary>(items: readonly T[], capability: EditingCapability, key?: string): T | undefined {
  const candidates = items.filter(item => item.capability === capability);
  return key ? candidates.find(item => item.key === key) : candidates.find(item => item.isDefault) ?? (candidates.length === 1 ? candidates[0] : undefined);
}
export const editingToolLabels: Record<EditingCapability, { ko: string; en: string }> = {
  background_removal: { ko: "배경 제거", en: "Remove background" },
  vocal_separation: { ko: "보컬 분리", en: "Separate vocals" },
  transcription: { ko: "전사", en: "Transcribe" },
};
