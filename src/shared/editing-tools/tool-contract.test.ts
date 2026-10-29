import { describe, expect, it } from "vitest";
import { editingToolInputSchema, selectEditingTool } from "./tool-contract";

const draft = { key: "speech", label: "Speech", capability: "transcription", provider: "alternate", providerConfig: {},
  inputBinding: "source", outputBindings: { transcript: "text_result" } };
describe("editing tool contracts", () => {
  it("accepts audio-to-text without enrolling it as an audio generation model", () => {
    expect(editingToolInputSchema.parse(draft)).toMatchObject({ capability: "transcription", isActive: false, isDefault: false });
  });
  it("rejects missing and aliased required outputs and inactive defaults", () => {
    expect(editingToolInputSchema.safeParse({ ...draft, outputBindings: {} }).success).toBe(false);
    expect(editingToolInputSchema.safeParse({ ...draft, capability: "vocal_separation", outputBindings: { vocals: "same", instrumental: "same" } }).success).toBe(false);
    expect(editingToolInputSchema.safeParse({ ...draft, isDefault: true }).success).toBe(false);
  });
  it("normalizes legacy background masks while requiring one unambiguous foreground", () => {
    const background = { ...draft, capability: "background_removal", inputBinding: "image", outputBindings: { foreground: "foreground" } };
    expect(editingToolInputSchema.parse(background).outputBindings).toEqual({ foreground: "foreground" });
    expect(editingToolInputSchema.parse({ ...background, outputBindings: { foreground: "foreground", mask: "mask" } }).outputBindings).toEqual({ foreground: "foreground" });
    for (const outputBindings of [{ mask: "mask" }, { foreground: "foreground", extra: "other" }, { foreground: "same", mask: "same" }])
      expect(editingToolInputSchema.safeParse({ ...background, outputBindings }).success).toBe(false);
  });
  it("requires an explicit choice when several active candidates have no default", () => {
    const a = { key: "a", label: "A", capability: "transcription" as const, isDefault: false };
    const b = { ...a, key: "b" };
    expect(selectEditingTool([a], "transcription")?.key).toBe("a");
    expect(selectEditingTool([a, b], "transcription")).toBeUndefined();
    expect(selectEditingTool([a, b], "transcription", "b")?.key).toBe("b");
    expect(selectEditingTool([a, { ...b, isDefault: true }], "transcription")?.key).toBe("b");
    expect(selectEditingTool([a], "background_removal", "a")).toBeUndefined();
  });
});
