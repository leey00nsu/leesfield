import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import Link from "next/link";
import { AppButton } from "./app-button";
describe("AppButton", () => {
  it("renders a lazy link delivered across the server component boundary", () => {
    const link = <Link href="/spaces">Open Space</Link>;
    const serverChild = { $$typeof: Symbol.for("react.lazy"), _payload: link, _init: (value: typeof link) => value } as unknown as ReactNode;
    render(<AppButton asChild className="server-link">{serverChild}</AppButton>);
    expect(screen.getByRole("link", { name: "Open Space" })).toHaveAttribute("href", "/spaces");
    expect(screen.getByRole("link", { name: "Open Space" })).toHaveClass("server-link");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
  it("still rejects multiple elements in asChild mode", () => {
    expect(() => render(<AppButton asChild><Link href="/spaces">Space</Link><Link href="/model">Model</Link></AppButton>)).toThrow("React.Children.only");
  });
  it("preserves link semantics and prevents duplicate actions while loading", async () => {
    const user = userEvent.setup(),
      onClick = vi.fn();
    render(
      <>
        <AppButton asChild>
          <a href="/generate">Create</a>
        </AppButton>
        <AppButton isLoading onClick={onClick} loadingText="Running">
          Generate
        </AppButton>
      </>,
    );
    expect(screen.getByRole("link", { name: "Create" })).toHaveAttribute(
      "href",
      "/generate",
    );
    const action = screen.getByRole("button", { name: "Running" });
    expect(action).toBeDisabled();
    expect(action).toHaveAttribute("aria-busy", "true");
    await user.click(action);
    expect(onClick).not.toHaveBeenCalled();
  });
});
