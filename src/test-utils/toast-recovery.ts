import { act, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import { appToast } from "@/shared/ui/app-toast";

export function observeErrorToasts() { vi.spyOn(appToast, "error").mockReturnValue("test-toast"); }
export async function latestToastAction() {
  let action: { onClick(event?: unknown): void } | undefined;
  await waitFor(() => {
    action = [...vi.mocked(appToast.error).mock.calls].reverse().map(call => call[1]?.action).find(value => value && typeof value === "object" && "onClick" in value) as typeof action;
    if (!action) throw new Error("Expected toast recovery action");
  });
  return action!;
}
export async function retryToast() { const action = await latestToastAction(); await act(async () => { action.onClick(); }); }
