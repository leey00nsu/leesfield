import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { MediaAssetDto } from "@/shared/media-assets/media-asset-contract";
import { renderWithIntl } from "@/test-utils/intl";
import { MediaAssetDetail } from "./media-asset-detail";

const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZWQAAAAASUVORK5CYII=";
const asset: MediaAssetDto = {
  id: "foodle-result", version: 1, displayName: "Foodle 결과", type: "image", origin: "generation",
  status: "completed", url: imageUrl, mimeType: "image/png", bytes: "68", width: 256, height: 256,
  durationMs: null, sourceOperationId: null, createdAt: "2026-12-05T10:24:00Z", updatedAt: "2026-12-05T10:24:00Z",
};
const item = {
  id: "request-foodle-001", type: "image", status: "completed", model: "Z-Image Turbo", prompt: "Foodle",
  createdAt: "2026-12-05T10:24:00Z", updatedAt: "2026-12-05T10:24:23Z", finishedAt: "2026-12-05T10:24:23Z",
  durationMs: 23100, resultUrl: imageUrl, thumbnailUrl: imageUrl, errorMessage: null,
};
const batchId = "b588f853-051e-4aaf-b590-d2351b7dcb65";

afterEach(() => vi.unstubAllGlobals());

test.each([1280, 390])("shows the selected asset's GPU cost and keyboard-expandable details at %dpx", async width => {
  await page.viewport(width, 844);
  vi.stubGlobal("fetch", async (input: string) => {
    const { pathname, searchParams } = new URL(input, location.origin);
    if (pathname === "/api/media-assets/projects") return Response.json({ projects: [] });
    if (pathname === "/api/media-assets/foodle-result") return Response.json({ asset });
    if (pathname === "/api/media-assets/foodle-result/usage")
      return Response.json({ inUse: false, provenance: [{ type: "image", requestId: item.id }] });
    if (pathname === "/api/history/" + item.id) {
      if (searchParams.get("view") === "item") return Response.json({ item });
      if (searchParams.get("view") === "authoring") return Response.json({ prompt: item.prompt, model: item.model });
      if (searchParams.get("view") === "detail") return Response.json({
        ...item, assets: [], batch: { batchId, comboKey: "foodle-001", position: 0, total: 220, ordinal: 1 }, gpuCost: {
          status: "estimated", usd: 0.01030792, gpuType: "L40S", gpuCount: 1, seconds: 18.64, rateUsdPerSecond: 0.000553,
          rateVersion: "modal-public-gpu-2026-12-05", modalJobId: null,
          batch: { comboKey: "foodle-001", modalBatchId: "batch-foodle-fixture", modalItemId: item.id },
        },
      });
    }
    throw new Error("Unexpected detail request: " + pathname);
  });

  renderWithIntl(<MediaAssetDetail asset={asset} writable={false} onClose={() => {}} />);
  await page.getByRole("tab", { name: "메타데이터" }).click();
  const metadata = page.getByRole("tabpanel", { name: "메타데이터" });
  await expect.element(metadata.getByText("$0.0103 USD", { exact: true })).toBeVisible();
  await expect.element(metadata.getByText("L40S × 1 · 18.64초", { exact: true })).toBeVisible();
  await expect.element(metadata.getByText("foodle-001", { exact: true })).toBeVisible();
  await expect.element(metadata.getByText(batchId, { exact: true })).toBeVisible();
  await expect.element(metadata.getByRole("link", { name: "이 배치의 에셋 보기" })).toHaveAttribute("href", "/assets?batchId=" + batchId);
  const exact = metadata.getByText("$0.01030792 USD", { exact: true });
  await expect.element(exact).not.toBeVisible();
  await metadata.getByText("계산 근거", { exact: true }).click();
  await expect.element(exact).toBeVisible();
  await expect.element(metadata.getByText("batch-foodle-fixture", { exact: true })).toBeVisible();
  await page.screenshot({ path: `../../../../.next/browser-components/screenshots/modal-gpu-cost-detail-${width}.png` });
  await userEvent.keyboard("{Enter}");
  await expect.element(exact).not.toBeVisible();
});
