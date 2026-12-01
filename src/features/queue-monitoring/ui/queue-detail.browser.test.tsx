import { createRef } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { renderWithIntl } from "@/test-utils/intl";
import { fixtureCapabilities, fixtureDetail, fixtureFailure } from "../model/queue-console-fixtures";
import { QueueDetail } from "./queue-detail";

afterEach(() => vi.unstubAllGlobals());

async function openAbandonmentConfirmation() {
  const detail = {
    ...fixtureDetail(),
    status: "dead_letter",
    currentDeadLetter: fixtureFailure,
  };
  const abandon = vi.fn();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === `/api/internal/job-queue/jobs/${detail.id}`) return Response.json(detail);
    const failurePath = `/api/internal/job-queue/dead-letters/${fixtureFailure.id}`;
    if (path === `${failurePath}/capabilities`) return Response.json(fixtureCapabilities);
    if (path === `${failurePath}/abandon` && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      abandon(body);
      return Response.json({ requestId: body.requestId, outcome: "succeeded" });
    }
    throw new Error(`Unexpected queue request: ${path}`);
  });

  renderWithIntl(
    <QueueDetail jobId={detail.id} entryId={fixtureFailure.id} onClose={() => {}} returnFocus={createRef()} />,
  );

  await page.getByRole("button", { name: "작업 포기", exact: true }).click();
  return { abandon, confirmation: page.getByRole("dialog", { name: "작업 포기" }) };
}

test("submits abandonment from the confirmation above the full-screen job detail", async () => {
  const { abandon, confirmation } = await openAbandonmentConfirmation();
  const reason = confirmation.getByRole("combobox", { name: "조치 사유" });
  await reason.click();
  await page.getByRole("option", { name: "관리자 판단으로 포기합니다" }).click();
  await confirmation.getByRole("button", { name: "확인하고 실행" }).click();
  await expect.element(confirmation.getByRole("status")).toHaveTextContent("포기를 기록했습니다.");
  expect(abandon).toHaveBeenCalledExactlyOnceWith({
    requestId: expect.any(String),
    expectedVersion: fixtureCapabilities.entryVersion,
    reason: "OPERATOR_ABANDON",
  });
});

test.each(["close", "escape"])("keeps the job detail open after %s cancels abandonment", async (dismissal) => {
  const { abandon, confirmation } = await openAbandonmentConfirmation();
  await expect.element(confirmation).toBeVisible();

  if (dismissal === "close") {
    const close = confirmation.getByRole("button", { name: "닫기", exact: true });
    await close.and(confirmation.getByText("닫기", { exact: true })).click();
  } else {
    await userEvent.keyboard("{Escape}");
  }

  await expect.element(confirmation).not.toBeInTheDocument();
  await expect.element(page.getByRole("dialog", { name: "작업 상세" })).toBeVisible();
  expect(abandon).not.toHaveBeenCalled();
});
