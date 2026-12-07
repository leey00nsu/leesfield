import { createRef } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { renderWithIntl } from "@/test-utils/intl";
import type { ConsoleBatchDetail } from "@/shared/api/job-queue-batch-contract";
import { fixtureDetail, fixtureId, fixtureTime } from "../model/queue-console-fixtures";
import { QueueDetail } from "./queue-detail";
import { QueueJobFlow } from "./queue-execution-summary";

afterEach(() => vi.unstubAllGlobals());

function expectTimelineLayout(timeline: Element, steps: number) {
  const { left, width } = timeline.getBoundingClientRect();
  const points = [...timeline.querySelectorAll("[data-timeline-point]")].map((point) => {
    const bounds = point.getBoundingClientRect();
    return bounds.left + bounds.width / 2;
  });
  const connectors = [...timeline.querySelectorAll("[data-timeline-connector]")];
  expect(points).toHaveLength(steps);
  expect(connectors).toHaveLength(steps - 1);
  points.forEach((point, index) => {
    expect(Math.abs(point - (left + width * index / (steps - 1)))).toBeLessThanOrEqual(1);
  });
  connectors.forEach((connector, index) => {
    const bounds = connector.getBoundingClientRect();
    expect(Math.abs(bounds.left - points[index])).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.right - points[index + 1])).toBeLessThanOrEqual(1);
  });
}

test.each([
  { width: 1280, complete: false }, { width: 390, complete: false },
  { width: 1280, complete: true }, { width: 390, complete: true },
])("lays out the batch timeline at $width px (complete: $complete)", async ({ width, complete }) => {
  await page.viewport(width, 820);
  const job = fixtureDetail();
  const id = "b588f853-051e-4aaf-b590-d2351b7dcb65";
  const batch: ConsoleBatchDetail = {
    id, mediaType: "image", model: "z-image-turbo", acceptedAt: "2026-12-07T01:00:23Z", itemCount: 220,
    counts: { waiting: 0, queued: 0, running: 0, saving: complete ? 0 : 44, completed: complete ? 220 : 176, failed: 0, cancelled: 0, reconciliation_required: 0 },
    resultCount: complete ? 220 : 176, executionEndedAt: "2026-12-07T01:06:10Z",
    resultsFinalizedAt: complete ? "2026-12-07T01:07:57Z" : null, commonInput: { width: 256 },
    cost: { usd: 0.13950147, measured: complete ? 220 : 176, total: 220, pending: complete ? 0 : 10, unknown: complete ? 0 : 34, noGpu: 0 },
  };
  const searches: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    if (input.endsWith("/jobs/" + job.id)) return Response.json({ ...job, batchId: id });
    if (input.endsWith("/batches/" + id)) return Response.json(batch);
    if (input.includes("/batches/" + id + "/items")) {
      searches.push(input);
      return Response.json({ items: [{
        id, position: 0, comboKey: "foodle-001", prompt: "Stored prompt", input: {},
        status: complete ? "completed" : "saving", failureCode: null, attempt: 1, jobId: job.id, requestId: null, outputs: [],
      }], nextCursor: null });
    }
    throw new Error("Unexpected request " + input);
  });
  renderWithIntl(<QueueDetail jobId={job.id} entryId={null} onClose={() => {}} returnFocus={createRef()}/>);
  await expect.element(page.getByRole("heading", { name: "이미지 배치 · 220건" })).toBeVisible();
  await expect.element(page.getByRole("heading", { name: complete ? "GPU 추정 비용 합계" : "확인된 GPU 추정 비용 소계" })).toBeVisible();
  const costs = page.getByRole("region", { name: "GPU 추정 비용 합계" });
  await expect.element(costs.getByText("$0.1395 USD", { exact: true })).toBeVisible();
  const timeline = page.getByRole("list", { name: "처리 흐름" });
  expectTimelineLayout(timeline.element(), 3);
  const dashed = timeline.element().querySelectorAll("[data-timeline-connector].border-dashed");
  expect(dashed).toHaveLength(complete ? 0 : 1);

  if (complete) {
    await expect.element(costs.getByText("비용 확인 220 / 220 실행", { exact: true })).toBeVisible();
    await page.screenshot({
      element: timeline.element().parentElement!,
      path: `../../../../.next/browser-components/screenshots/batch-timeline-completed-${width}.png`,
    });
  } else {
    expect(dashed[0]).toBe(timeline.element().querySelector("li:nth-last-child(2) [data-timeline-connector]"));
    await expect.element(costs.getByText(/비용 확인 176 \/ 220 실행.*미확인 34건/)).toBeVisible();
    const search = page.getByRole("searchbox", { name: "프롬프트 또는 항목 키" });
    await search.fill("foodle-001");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => searches.at(-1)).toContain("q=foodle-001");
  }
});

test.each([1280, 390])("distributes the five steps of a rerun at %dpx", async (width) => {
  await page.viewport(width, 820);
  renderWithIntl(<QueueJobFlow job={{
    ...fixtureDetail(), status: "succeeded", cycle: 2, cycleStartedAt: "2026-10-25T02:56:00Z",
    attempt: {
      id: fixtureId(601), ordinal: 2, cycle: 2, phase: "ended", workerInstanceId: fixtureId(700),
      startedAt: "2026-10-25T02:57:00Z", finishedAt: fixtureTime, heartbeatAt: fixtureTime, leaseUntil: fixtureTime,
    },
  }}/>);
  const timeline = page.getByRole("list", { name: "처리 흐름" });
  expectTimelineLayout(timeline.element(), 5);
  expect(timeline.element().querySelectorAll("[data-timeline-connector].border-dashed")).toHaveLength(0);
});
