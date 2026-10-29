// @vitest-environment node
import { describe, expect, it } from "vitest";
import { editingToolInputSchema } from "@/shared/editing-tools/tool-contract";
import { createEditingToolRegistry, validateToolOutputs, type EditingToolProvider } from "./provider-registry";

const tool = editingToolInputSchema.parse({ key: "speech", label: "Speech", provider: "alternate", providerConfig: {},
  capability: "transcription", inputBinding: "audio", outputBindings: { transcript: "transcript" } });
const alternate: EditingToolProvider = { id: "alternate", label: "Other API", validate: input => input,
  execute: async () => [{ name: "transcript", kind: "text", text: "다른 제공자" }] };
describe("provider-independent tool results", () => {
  it("executes the same capability through another adapter without any Modal metadata", async () => {
    const provider = createEditingToolRegistry([alternate]).get(tool.provider);
    const outputs = await provider.execute({ tool, sourceUrl: "https://example.com/speech.wav", requestId: "test", signal: new AbortController().signal });
    expect(validateToolOutputs(tool, outputs)).toEqual([{ name: "transcript", kind: "text", text: "다른 제공자" }]);
  });
  it("accepts silence but rejects absent, duplicated, wrong-media and oversized text results", () => {
    expect(validateToolOutputs(tool, [{ name: "transcript", kind: "text", text: "" }])).toHaveLength(1);
    expect(() => validateToolOutputs(tool, [])).toThrow("TOOL_OUTPUT_INVALID");
    expect(() => validateToolOutputs(tool, [{ name: "transcript", kind: "text", text: "a" }, { name: "transcript", kind: "text", text: "b" }])).toThrow();
    expect(() => validateToolOutputs(tool, [{ name: "transcript", kind: "audio", buffer: Buffer.from("x"), contentType: "audio/wav" }])).toThrow("TOOL_OUTPUT_MEDIA");
    expect(() => validateToolOutputs(tool, [{ name: "transcript", kind: "text", text: "x".repeat(20_001) }])).toThrow("TOOL_TEXT_TOO_LARGE");
  });
  it("fails closed for unknown or duplicated provider registrations", () => {
    expect(() => createEditingToolRegistry([alternate]).get("unknown")).toThrow("TOOL_PROVIDER_UNAVAILABLE");
    expect(() => createEditingToolRegistry([alternate, alternate])).toThrow("TOOL_PROVIDER_DUPLICATE");
  });
});
