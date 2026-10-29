import { act } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mountSpace, node } from "@/test-utils/space-browser";
import { mediaAssetKeys } from "@/features/media-assets/hook/use-media-assets";
import { editingToolApi } from "../api/editing-tool-api";
import { editingToolDefinitions, type EditingCapability } from "@/shared/editing-tools/tool-contract";
import type { ToolOperationDto, ToolOperationRequest } from "@/shared/editing-tools/tool-operation-contract";

for (const width of [390, 1440]) for (const capability of ["background_removal", "vocal_separation", "transcription"] as const) {
  test(`${capability} creates named results through More at ${width}px`, async () => {
    await page.viewport(width, 844);
    const type = capability === "background_removal" ? "image" : "audio", id = type === "image" ? "image-a" : "audio";
    const prepare = vi.fn(async () => 2);
    const c = await mountSpace({ locale: "ko", selected: "source", nodes: [node("source", `input.${type}`, { assetId: id })], services: { prepareNodeExecution: prepare } });
    const before = c.session.getDocument().nodes[0];
    vi.spyOn(editingToolApi, "list").mockResolvedValue([{ key: "configured", label: "준비된 도구", capability, isDefault: true }]);
    const createdAt = new Date().toISOString();
    let finish!: () => void, finished = false, completed!: ToolOperationDto;
    vi.spyOn(editingToolApi, "get").mockImplementation(async () => ({ ...completed, status: finished ? "completed" : "processing" }));
    const start = vi.spyOn(editingToolApi, "start").mockImplementation(async (_graph, _node, request) => {
      const results = [...request.results].reverse().map(r => ({ name: r.name, nodeId: r.nodeId, assetId: r.name === "transcript" ? null : r.name + "-asset", ...(r.name === "transcript" ? { text: "" } : {}) }));
      for (const r of results) if (r.assetId) {
        const output = { ...c.assets.find(a => a.id === id)!, id: r.assetId, origin: "media_operation" as const, sourceOperationId: request.requestId };
        c.assets.push(output); c.client.setQueryData(mediaAssetKeys.detail(output.id), output);
      }
      finish = () => { finished = true; };
      completed = { id: request.requestId, capability, toolKey: "configured", sourceNodeId: "source", sourceAssetId: id, status: "completed", progress: 100,
        errorCode: null, createdAt, finishedAt: createdAt, results };
      return { ...completed, status: "processing", progress: 10, finishedAt: null, results: results.map(r => ({ name: r.name, nodeId: r.nodeId, assetId: null })) };
    });
    await page.getByRole("button", { name: "더보기", exact: true }).click();
    const labels = { background_removal: "배경 제거", vocal_separation: "보컬 분리", transcription: "전사" };
    if (type === "image") await expect.element(page.getByRole("menuitem", { name: "자르기", exact: true })).toBeVisible();
    await page.getByRole("menuitem", { name: labels[capability], exact: true }).click();
    await expect.poll(() => start.mock.calls.length).toBe(1);
    expect(prepare).toHaveBeenCalledOnce();
    const resultNodes = c.session.getDocument().nodes.slice(1);
    expect(resultNodes.map(n => n.kind)).toEqual(capability === "transcription" ? ["input.prompt"] : editingToolDefinitions[capability].visible.map(() => `input.${type}`));
    await page.getByRole("button", { name: /^(Fit View|화면에 맞추기|전체 보기)$/ }).click();
    await expect.poll(() => document.querySelectorAll(".react-flow__edge [stroke-dasharray]").length).toBe(resultNodes.length);
    for (const result of resultNodes) {
      const frame = document.querySelector(`[data-space-node-id="${result.id}"] [data-space-node-body]`)!;
      const pending = frame.querySelector<HTMLElement>("[data-space-node-pending]")!;
      await expect.element(page.elementLocator(pending)).toBeVisible();
      const skeleton = pending.querySelector<HTMLElement>("[data-testid='generation-skeleton']")!;
      const a = frame.getBoundingClientRect(), b = skeleton.getBoundingClientRect();
      expect(Math.abs(a.width - b.width)).toBeLessThanOrEqual(3);
      expect(Math.abs(a.height - b.height)).toBeLessThanOrEqual(3);
      expect(Math.abs(a.x - b.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(a.y - b.y)).toBeLessThanOrEqual(2);
      const cancel = pending.querySelector<HTMLButtonElement>("button")!;
      await expect.element(page.elementLocator(cancel)).toBeVisible();
      await page.elementLocator(frame).click({ position: { x: 10, y: 10 } });
      const cancelBox = cancel.getBoundingClientRect();
      expect(document.elementFromPoint(cancelBox.x + cancelBox.width / 2, cancelBox.y + cancelBox.height / 2)?.closest("button")).toBe(cancel);
    }
    await page.screenshot({ path: `../../../../.next/browser-components/screenshots/editing-tool-pending-${capability}-${width}.png` });
    if (capability === "transcription") {
      await page.getByRole("button", { name: /^(Fit View|화면에 맞추기|전체 보기)$/ }).click();
      await expect.element(page.elementLocator(document.querySelector("[data-space-tool-text-pending]")!)).toBeVisible();
    }
    await act(async () => finish());
    await expect.poll(() => (c.session.getDocument().nodes.at(-1)?.config as { resultSource: { state: string } }).resultSource.state).toBe("completed");
    await expect.poll(() => document.querySelectorAll(".react-flow__edge [stroke-dasharray]").length).toBe(0);
    expect(document.querySelectorAll("[data-space-node-pending]")).toHaveLength(0);
    expect(c.session.getDocument().nodes[0]).toEqual(before);
    expect(c.session.getDocument().edges.map(e => e.sourcePortId)).toEqual(editingToolDefinitions[capability].visible.map(name => "tool_" + name));
    for (const result of c.session.getDocument().nodes.slice(1)) {
      const config = result.config as { assetId?: string; text?: string; resultSource: { portId: string } };
      expect(config.resultSource.portId === "tool_transcript" ? config.text : config.assetId).toBe(config.resultSource.portId === "tool_transcript" ? "" : config.resultSource.portId.slice(5) + "-asset");
    }
    await page.getByRole("button", { name: /^(Fit View|화면에 맞추기|전체 보기)$/ }).click();
    await page.screenshot();
  });
}

test("pending transcript Cancel is clickable and stops the shared node surface and edge pulse", async () => {
  await page.viewport(1440, 844);
  const c = await mountSpace({ selected: "source", nodes: [node("source", "input.audio", { assetId: "audio" })], services: { prepareNodeExecution: async () => 2 } });
  vi.spyOn(editingToolApi, "list").mockResolvedValue([{ key: "configured", label: "Transcript", capability: "transcription", isDefault: true }]);
  let operation!: ToolOperationDto;
  const start = vi.spyOn(editingToolApi, "start").mockImplementation(async (_g, _n, r) => operation = {
    id: r.requestId, capability: "transcription", toolKey: "configured", sourceNodeId: "source", sourceAssetId: "audio", status: "processing", progress: 0,
    errorCode: null, createdAt: new Date().toISOString(), finishedAt: null, results: r.results.map(result => ({ name: result.name, nodeId: result.nodeId, assetId: null })),
  });
  vi.spyOn(editingToolApi, "get").mockImplementation(async () => operation);
  const cancel = vi.spyOn(editingToolApi, "cancel").mockImplementation(async () => ({ ...operation, status: "cancelled" }));
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Transcribe", exact: true }).click();
  await expect.poll(() => start.mock.calls.length).toBe(1);
  await page.getByRole("button", { name: /^(Fit View|화면에 맞추기|전체 보기)$/ }).click();
  const result = c.session.getDocument().nodes.at(-1)!;
  await page.elementLocator(document.querySelector(`[data-space-node-id="${result.id}"] [data-space-node-body]`)!).click({ position: { x: 10, y: 10 } });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => cancel.mock.calls.length).toBe(1);
  expect(document.querySelectorAll("[data-space-node-pending], .react-flow__edge [stroke-dasharray]")).toHaveLength(0);
  expect(c.session.getDocument().nodes[0].config).toEqual({ assetId: "audio" });
});

test("multiple tools without a default require explicit choice and read-only Space prevents execution", async () => {
  await page.viewport(1440, 844);
  const prepare = vi.fn(async () => 2), c = await mountSpace({ selected: "source", nodes: [node("source", "input.audio", { assetId: "audio" })], services: { prepareNodeExecution: prepare } });
  vi.spyOn(editingToolApi, "list").mockResolvedValue(["one", "two"].map(key => ({ key, label: key, capability: "transcription" as EditingCapability, isDefault: false })));
  const start = vi.spyOn(editingToolApi, "start").mockImplementation(async (_g, _n, request: ToolOperationRequest): Promise<ToolOperationDto> => ({
    id: request.requestId, capability: "transcription", toolKey: request.toolKey!, sourceNodeId: "source", sourceAssetId: "audio", status: "completed", progress: 100, errorCode: null,
    createdAt: "2026-10-28T00:00:00Z", finishedAt: "2026-10-28T00:00:02Z", results: request.results.map(r => ({ ...r, assetId: null, text: "Hello" })),
  }));
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Transcribe", exact: true }).click();
  await expect.element(page.getByRole("dialog", { name: "Choose editing tool" })).toBeVisible();
  expect(start).not.toHaveBeenCalled(); await expect.element(page.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
  await userEvent.keyboard("{Escape}"); expect(prepare).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Transcribe", exact: true }).click();
  await page.getByRole("combobox", { name: "Editing tool" }).click(); await page.getByRole("option", { name: "two", exact: true }).click();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect.poll(() => start.mock.calls[0]?.[2].toolKey).toBe("two");
  await act(async () => { c.session.setAccess(false, "READ_ONLY"); c.session.select(["source"]); });
  await expect.element(page.getByRole("button", { name: "More", exact: true })).toBeDisabled(); expect(start).toHaveBeenCalledOnce();
});
