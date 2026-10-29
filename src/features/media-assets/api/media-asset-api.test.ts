import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deleteMediaAsset,
  listMediaAssets,
  MediaAssetApiError,
  resolveNodeAssets,
  uploadMediaAsset,
} from "./media-asset-api";

describe("media asset API", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("encodes cursor list and Graph output routes", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [], nextCursor: null })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ output: { groups: [] } })));
    vi.stubGlobal("fetch", fetchMock);

    await listMediaAssets("audio", "asset/1");
    await resolveNodeAssets("graph/1", "node/1");

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/media-assets?type=audio&limit=24&cursor=asset%2F1",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/generation-graphs/graph%2F1/nodes/node%2F1/outputs",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("performs presign, direct PUT, then confirm without persisting the signed URL", async () => {
    const confirmedAsset = { id: "asset-1", type: "image" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        upload: {
          id: "upload-1",
          upload: { method: "PUT", url: "https://upload.example/signed", headers: { "Content-Type": "image/png" } },
        },
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ asset: confirmedAsset })));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File(["png"], "frame.png", { type: "image/png" });
    const signal = new AbortController().signal;

    await expect(uploadMediaAsset(file, "image", {
      operationId: "operation-1",
      outputPortId: "images",
      sortOrder: 2,
    }, signal)).resolves.toEqual(confirmedAsset);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toMatchObject({
      operationId: "operation-1",
      outputPortId: "images",
      sortOrder: 2,
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "https://upload.example/signed", {
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      body: file,
      signal,
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/media-assets/uploads/upload-1/confirm",
      expect.objectContaining({ method: "POST", body: "{}", signal }),
    );
  });

  it("keeps affected Graph ids on a blocked delete error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      message: "MEDIA_ASSET_IN_USE",
      graphIds: ["graph-1"],
    }), { status: 409 })));

    await expect(deleteMediaAsset("asset-1")).rejects.toEqual(
      new MediaAssetApiError(409, "MEDIA_ASSET_IN_USE", {
        message: "MEDIA_ASSET_IN_USE",
        graphIds: ["graph-1"],
      }),
    );
  });
});

const uploadFile = () => new File(["png"], "frame.png", { type: "image/png" });
const uploadJson = (body: unknown, status = 200, headers?: Record<string, string>) => Response.json(body, { status, headers });
function successfulTransfer() {
  return [uploadJson({ upload: { id: "accepted", upload: { url: "/binary", method: "PUT" } } }, 201),
    new Response(null, { status: 200 }), uploadJson({ asset: { id: "durable" } })];
}

describe("upload admission backpressure", () => {
  it.each(["6", "Thu, 29 Oct 2026 00:00:06 GMT"])("waits for Retry-After %s and sends binary/confirm only once", async retryAfter => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-29T00:00:00Z"));
    const responses = [uploadJson({ message: "RATE_LIMITED" }, 429, { "Retry-After": retryAfter }), ...successfulTransfer()];
    const fetcher = vi.fn(async () => responses.shift()!); vi.stubGlobal("fetch", fetcher);
    const result = uploadMediaAsset(uploadFile(), "image");
    await vi.advanceTimersByTimeAsync(5999); expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); await expect(result).resolves.toMatchObject({ id: "durable" });
    expect(fetcher.mock.calls).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cancels a waiting admission without sending another request", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => uploadJson({ message: "RATE_LIMITED" }, 429, { "Retry-After": "6" }));
    vi.stubGlobal("fetch", fetcher); const abort = new AbortController();
    const result = uploadMediaAsset(uploadFile(), "image", undefined, abort.signal).catch(error => error);
    await vi.advanceTimersByTimeAsync(0); abort.abort();
    expect(await result).toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(60_000); expect(fetcher).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
  it.each([undefined, "garbage", "999999999999999999999", "61"])("preserves a non-retryable Retry-After %s", async retryAfter => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => uploadJson({ message: "RATE_LIMITED" }, 429, retryAfter ? { "Retry-After": retryAfter } : undefined));
    vi.stubGlobal("fetch", fetcher);
    await expect(uploadMediaAsset(uploadFile(), "image")).rejects.toMatchObject({ status: 429, code: "RATE_LIMITED" });
    expect(fetcher).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
  it("bounds repeated rate limits by retry count and retains the final error", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => uploadJson({ message: "RATE_LIMITED" }, 429, { "Retry-After": "0" }));
    vi.stubGlobal("fetch", fetcher);
    const result = uploadMediaAsset(uploadFile(), "image").catch(error => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ status: 429, code: "RATE_LIMITED" });
    expect(fetcher).toHaveBeenCalledTimes(6); expect(vi.getTimerCount()).toBe(0);
  });
  it("bounds cumulative Retry-After waiting", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => uploadJson({ message: "RATE_LIMITED" }, 429, { "Retry-After": "40" }));
    vi.stubGlobal("fetch", fetcher);
    const result = uploadMediaAsset(uploadFile(), "image").catch(error => error);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await result).toMatchObject({ status: 429 }); expect(fetcher).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
  });
  it.each([401, 403, 500])("does not replay an admission with status %i", async status => {
    const fetcher = vi.fn(async () => uploadJson({ message: "FAILED" }, status, { "Retry-After": "1" }));
    vi.stubGlobal("fetch", fetcher);
    await expect(uploadMediaAsset(uploadFile(), "image")).rejects.toMatchObject({ status }); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["binary", "confirm"])("does not replay an accepted session after %s rate limiting", async stage => {
    const responses = successfulTransfer(); responses[stage === "binary" ? 1 : 2] = uploadJson({ message: "RATE_LIMITED" }, 429, { "Retry-After": "1" });
    const fetcher = vi.fn(async () => responses.shift()!); vi.stubGlobal("fetch", fetcher);
    await expect(uploadMediaAsset(uploadFile(), "image")).rejects.toMatchObject({ status: 429 });
    expect(fetcher).toHaveBeenCalledTimes(stage === "binary" ? 2 : 3);
  });
  it("does not replay a network failure with uncertain admission", async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError("Network error")); vi.stubGlobal("fetch", fetcher);
    await expect(uploadMediaAsset(uploadFile(), "image")).rejects.toThrow("Network error"); expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
