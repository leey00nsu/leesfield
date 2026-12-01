import { act, renderHook, waitFor } from "@testing-library/react";
import { useImageGeneration } from "@/features/image-generation/hook/use-image-generation";
import { imageGenerationDefaults } from "@/features/image-generation/model/image-generation-schema";
import { createIntlWrapper } from "@/test-utils/intl";

const mockRequestImageGeneration = vi.hoisted(() => vi.fn());
const mockFetchImageGenerationStatus = vi.hoisted(() => vi.fn());
const mockRequestBatch = vi.hoisted(() => vi.fn());
const mockFetchBatch = vi.hoisted(() => vi.fn());

vi.mock("@/features/image-generation/api/image-generation-api", () => ({
  requestImageGeneration: mockRequestImageGeneration,
  fetchImageGenerationStatus: mockFetchImageGenerationStatus,
  requestImageGenerationBatch: mockRequestBatch,
  fetchImageGenerationBatchStatus: mockFetchBatch,
}));

describe("useImageGeneration", () => {
  const payload = {
    ...imageGenerationDefaults,
    prompt: "a test prompt",
  };

  afterEach(() => {
    vi.useRealTimers();
    mockRequestImageGeneration.mockReset();
    mockFetchImageGenerationStatus.mockReset();
    mockRequestBatch.mockReset();
    mockFetchBatch.mockReset();
  });

  it("요청 성공 시 상태를 업데이트하고 폴링 결과를 반영한다", async () => {
    mockRequestImageGeneration.mockResolvedValueOnce({
      requestId: "request-id",
      status: "processing",
      progress: 12, createdAt:"2026-10-15T00:00:00Z",
    });

    mockFetchImageGenerationStatus.mockResolvedValueOnce({
      requestId: "request-id",
      status: "completed",
      progress: 100, createdAt:"2026-10-15T00:00:00Z", finishedAt:"2026-10-15T00:00:08Z",
      result: {
        images: [{ url: "https://example.com/result.png" }],
      },
    });

    const { result } = renderHook(() => useImageGeneration(), {
      wrapper: createIntlWrapper(),
    });

    await act(async () => {
      await result.current.startGeneration(payload);
    });

    expect(mockRequestImageGeneration).toHaveBeenCalledWith(payload, expect.objectContaining({idempotencyKey:expect.any(String),signal:expect.any(AbortSignal)}));

    await waitFor(() =>
      expect(result.current.state.status).toBe("completed"),
    );

    expect(result.current.state.progress).toBe(100);
    expect(result.current.state.createdAt).toBe("2026-10-15T00:00:00Z");
    expect(result.current.state.finishedAt).toBe("2026-10-15T00:00:08Z");
    expect(result.current.state.result?.images).toHaveLength(1);
    expect(mockFetchImageGenerationStatus).toHaveBeenCalled();
  });

  it("요청 실패 시 실패 상태와 메시지를 설정한다", async () => {
    mockRequestImageGeneration.mockRejectedValueOnce(new Error("boom"));

    const { result } = renderHook(() => useImageGeneration(), {
      wrapper: createIntlWrapper(),
    });

    await act(async () => {
      await result.current.startGeneration(payload);
    });

    expect(result.current.state.status).toBe("failed");
    expect(result.current.state.errorMessage).toBe("boom");
    expect(mockFetchImageGenerationStatus).not.toHaveBeenCalled();
  });

  it("폴링 타임아웃이 발생하면 실패 상태로 전환된다", async () => {
    vi.useFakeTimers();
    const startTime = new Date("2024-01-01T00:00:00.000Z");
    const timeoutMs = 300_000 + 30_000;
    vi.setSystemTime(startTime);

    mockRequestImageGeneration.mockResolvedValueOnce({
      requestId: "request-id",
      status: "processing",
      progress: 12,
    });

    mockFetchImageGenerationStatus.mockResolvedValue({
      requestId: "request-id",
      status: "processing",
      progress: 42,
    });

    const { result } = renderHook(() => useImageGeneration(), {
      wrapper: createIntlWrapper(),
    });

    await act(async () => {
      await result.current.startGeneration(payload);
    });

    vi.setSystemTime(new Date(startTime.getTime() + timeoutMs + 1));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });

    expect(result.current.state.status).toBe("failed");
    expect(result.current.state.errorMessage).toBe("응답 시간이 초과되었습니다.");
  });
  const pendingItems = Array.from({ length: 4 }, (_, index) => ({
    requestId: "job-" + index, status: "pending", progress: 0,
  }));
  const accepted = { batchId: "batch", items: pendingItems };

  it("submits every repeat at once and only aborts status observation when the page unmounts", async () => {
    mockRequestBatch.mockResolvedValue(accepted);
    mockFetchBatch.mockReturnValueOnce(new Promise(() => {}));
    const { result, unmount } = renderHook(() => useImageGeneration(), { wrapper: createIntlWrapper() });

    await act(async () => { await result.current.startGeneration(payload, 4); });
    await waitFor(() => expect(mockFetchBatch).toHaveBeenCalledTimes(1));
    expect(mockRequestBatch).toHaveBeenCalledExactlyOnceWith(payload, 4);
    expect(mockRequestImageGeneration).not.toHaveBeenCalled();
    expect(result.current.state.slots?.map(slot => slot.requestId)).toEqual(pendingItems.map(item => item.requestId));
    expect(result.current.state.batch).toEqual({ total: 4, finished: 0, failed: 0 });

    const signal = mockFetchBatch.mock.calls[0][1] as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
    expect(mockRequestBatch).toHaveBeenCalledTimes(1);
  });

  it("keeps partial results and shows failures by stable server request ID", async () => {
    mockRequestBatch.mockResolvedValue(accepted);
    mockFetchBatch.mockResolvedValue({
      batchId: "batch",
      items: [
        { ...pendingItems[0], status: "completed", result: { images: [{ url: "/first.webp" }, { url: "/other.webp" }] } },
        { ...pendingItems[1], status: "failed", errorMessage: "provider failed" },
        { ...pendingItems[2], status: "completed", result: { images: [{ url: "/third.webp" }] } },
        { ...pendingItems[3], status: "cancelled" },
      ],
    });
    const { result } = renderHook(() => useImageGeneration(), { wrapper: createIntlWrapper() });
    await act(async () => { await result.current.startGeneration(payload, 4); });

    await waitFor(() => expect(result.current.state.batch).toEqual({ total: 4, finished: 4, failed: 1 }));
    expect(result.current.state.status).toBe("completed");
    expect(result.current.state.slots?.map(slot => slot.errorMessage)).toEqual([undefined, "provider failed", undefined, undefined]);
    expect(result.current.state.result?.images).toMatchObject([
      { requestId: "job-0", outputIndex: 0 },
      { requestId: "job-0", outputIndex: 1 },
      { requestId: "job-2", outputIndex: 0 },
    ]);
    expect(mockRequestBatch).toHaveBeenCalledTimes(1);
  });

  it("starts a single immutable batch and ignores a late receipt after reset", async () => {
    let resolve!: (value: unknown) => void;
    mockRequestBatch.mockReturnValueOnce(new Promise(result => { resolve = result; }));
    const { result } = renderHook(() => useImageGeneration(), { wrapper: createIntlWrapper() });
    const snapshot = { ...payload, dynamicParams: { strength: 0.5 } };
    await act(async () => {
      await result.current.startGeneration(snapshot, 4);
      await result.current.startGeneration(payload, 2);
    });
    snapshot.dynamicParams.strength = 1;
    expect(mockRequestBatch).toHaveBeenCalledExactlyOnceWith({ ...payload, dynamicParams: { strength: 0.5 } }, 4);
    act(() => result.current.reset());
    await act(async () => { resolve(accepted); });
    expect(result.current.state).toEqual({ status: "idle", progress: 0 });
    expect(mockFetchBatch).not.toHaveBeenCalled();
  });
});
