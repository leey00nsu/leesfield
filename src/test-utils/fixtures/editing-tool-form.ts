import type { GradioContract } from "@/shared/model-catalog/gradio-contract";
/** Declared choices are intentionally independent of the UI implementation. */
export const transcriptionForm: GradioContract = {
  version: 1, apiName: "/run", output: null, diagnostics: [], reviewed: false,
  inputs: [
    { name: "audio", label: "Audio", kind: "file", media: "audio", schema: { type: "string" }, required: true, nullable: false },
    { name: "language", label: "언어", kind: "string", schema: { type: "string", enum: ["ko", "en"] }, choices: ["ko", "en"], default: "ko", required: false, nullable: false },
    { name: "device", label: "실행 장치", kind: "string", schema: { type: "string", enum: ["gpu", "cpu"] }, choices: ["gpu", "cpu"], default: "gpu", required: false, nullable: false },
  ],
};
