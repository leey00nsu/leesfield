import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryList } from "@/features/generation-history/ui/history-list";
import { renderWithIntl } from "@/test-utils/intl";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
  }),
}));

vi.mock("@/features/generation-history/hook/use-generation-history-detail", () => ({
  useGenerationHistoryDetail: () => ({
    data: null,
    isLoading: false,
    error: null,
  }),
}));

const originalMatchMedia = window.matchMedia;

function mockMatchMedia({
  isMdUp,
  isXlUp,
}: {
  isMdUp: boolean;
  isXlUp: boolean;
}) {
  window.matchMedia = vi.fn((query: string) => {
    const matches =
      query === "(min-width: 1280px)"
        ? isXlUp
        : query === "(min-width: 768px)"
          ? isMdUp
          : false;

    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as typeof window.matchMedia;
}

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  vi.restoreAllMocks();
});

describe("HistoryList", () => {
  it("loads a collapsed batch's runs on expansion with the parent filters", async () => {
    const id = "b588f853-051e-4aaf-b590-d2351b7dcb65";
    const row = { id: "one", type: "image" as const, status: "completed" as const, prompt: "Foodle cat",
      model: "foodle", createdAt: "2026-12-07T00:00:00Z", resultUrl: null, thumbnailUrl: null, errorMessage: null };
    const requests = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      items: [{ ...row, batch: { batchId: id, comboKey: "one", position: 0, total: 220, ordinal: 1 } }],
      total: 1, nextCursor: null,
    }));
    renderWithIntl(<HistoryList items={[{ ...row, id: "batch:" + id, batchGroup: { id, matchingRuns: 1, total: 220 } }]}
      groupFilters={{ sort: "date_asc", prompt: "cat", status: "completed" }} onSelectItem={vi.fn()}/>);
    expect(requests).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText("생성 배치 · 220건"));
    expect(await screen.findByText("배치 · 1 / 220")).toBeInTheDocument();
    const url = new URL(String(requests.mock.calls[0]?.[0]), location.origin);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ batchId: id, sort: "date_asc", prompt: "cat", status: "completed" });
  });
  it("renders every result in one uniform grid tile", () => {
    mockMatchMedia({ isMdUp: true, isXlUp: false });

    const items = Array.from({ length: 3 }, (_, index) => ({
      id: `item-${index + 1}`,
      type: "video" as const,
      status: "completed" as const,
      prompt: `prompt-${index + 1}`,
      model: null,
      createdAt: "2026-02-03T00:00:00.000Z",
      resultUrl: "https://example.com/video.mp4",
      thumbnailUrl: null,
      errorMessage: null,
    }));

    renderWithIntl(<HistoryList items={items} />);
    const wrapper = screen.getByTestId("history-gallery-grid");

    expect(wrapper.children).toHaveLength(items.length);
    for (const tile of wrapper.children) {
      expect(tile).toHaveClass("aspect-square");
      expect(tile).not.toHaveClass("md:col-span-2");
    }
  });

  it("renders all statuses in one gallery grid without separate activity sections", () => {
    mockMatchMedia({ isMdUp: false, isXlUp: false });

    renderWithIntl(
      <HistoryList
        items={[
          {
            id: "failed-1",
            type: "image",
            status: "failed",
            prompt: "failed prompt",
            model: null,
            createdAt: "2026-02-03T00:00:00.000Z",
            resultUrl: null,
            thumbnailUrl: null,
            errorMessage: "boom",
          },
          {
            id: "completed-1",
            type: "image",
            status: "completed",
            prompt: "completed prompt",
            model: null,
            createdAt: "2026-02-03T00:00:00.000Z",
            resultUrl: "https://example.com/result.png",
            thumbnailUrl: "https://example.com/thumb.png",
            errorMessage: null,
          },
          {
            id: "processing-1",
            type: "video",
            status: "processing",
            prompt: "processing prompt",
            model: null,
            createdAt: "2026-02-03T00:00:00.000Z",
            resultUrl: null,
            thumbnailUrl: null,
            errorMessage: null,
          },
        ]}
      />,
    );

    const gallery = screen.getByTestId("history-gallery-grid");

    expect(gallery).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "결과 갤러리" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "상태 활동" })).not.toBeInTheDocument();
    expect(screen.getAllByText("이미지").length).toBeGreaterThan(0);
    expect(screen.getAllByText("실패").length).toBeGreaterThan(0);
    expect(screen.getAllByText("처리중").length).toBeGreaterThan(0);
  });

  it("notifies the parent when a completed result preview is selected", async () => {
    mockMatchMedia({ isMdUp: false, isXlUp: false });
    const onSelectItem = vi.fn();
    const user = userEvent.setup();

    renderWithIntl(
      <HistoryList
        items={[
          {
            id: "completed-1",
            type: "image",
            status: "completed",
            prompt: "detail prompt",
            model: "flux2-klein-9b",
            createdAt: "2026-02-03T00:00:00.000Z",
            resultUrl: "https://example.com/result.png",
            thumbnailUrl: "https://example.com/thumb.png",
            errorMessage: null,
          },
        ]}
        onSelectItem={onSelectItem}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /결과 상세 보기: detail prompt/ }),
    );

    expect(onSelectItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: "completed-1" }),
    );
  });

  it.each([
    {
      name: "small viewport",
      media: { isMdUp: false, isXlUp: false },
    },
    {
      name: "medium viewport",
      media: { isMdUp: true, isXlUp: false },
    },
    {
      name: "xl viewport",
      media: { isMdUp: true, isXlUp: true },
    },
  ])("uses the same uniform grid for skeletons in $name", ({ media }) => {
    mockMatchMedia(media);

    const { container } = renderWithIntl(<HistoryList items={[]} isLoading />);

    const wrapper = container.firstElementChild;
    expect(wrapper).toBeTruthy();
    expect(wrapper).toHaveClass("grid");
    expect(wrapper).toHaveClass("grid-cols-2");
    expect(wrapper).toHaveClass("lg:grid-cols-4");
    expect(wrapper).toHaveClass("xl:grid-cols-5");
    expect(wrapper).not.toHaveClass("columns-1");

    expect(wrapper?.children.length).toBe(12);
    for (const tile of wrapper!.children) expect(tile).toHaveClass("aspect-square");
  });
});
