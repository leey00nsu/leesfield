// @vitest-environment node
import { imageGenerationDefaults } from "@/features/image-generation/model/image-generation-schema";
import { imageFormatFixtures } from "@/test-utils/image-format-fixtures";

const baseEnv = {
  LEEMAGE_API_KEY: process.env.LEEMAGE_API_KEY,
  LEEMAGE_PROJECT_ID: process.env.LEEMAGE_PROJECT_ID,
  LEEMAGE_BASE_URL: process.env.LEEMAGE_BASE_URL,
};

describe("leemageStorageAdapter", () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unmock("leemage-sdk");
    Object.assign(process.env, baseEnv);
  });

  it("returns immutable storage identity for durable Graph completion", async () => {
    const file = {
      id: "image-file-1",
      url: "https://cdn.example.com/original.png",
      mimeType: "image/png",
      size: 512,
      variants: [{
        url: "https://cdn.example.com/image.webp",
        format: "webp",
        size: 384,
        width: 1024,
        height: 768,
      }],
    };
    const presign = vi.fn().mockResolvedValue({
      presignedUrl: "https://upload.example/signed",
      objectName: "project/image-file-1.png",
      objectUrl: file.url,
      fileId: file.id,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const confirm = vi.fn().mockResolvedValue({ file });
    vi.resetModules();
    vi.doMock("leemage-sdk", () => ({
      LeemageClient: class { files = { presign, confirm }; },
    }));
    vi.doMock("@/server/http/safe-remote", () => ({
      requestRemote: vi.fn().mockResolvedValue({ status: 200, headers: {}, body: Buffer.alloc(0) }),
    }));
    vi.doMock("@/server/media-assets/media-cleanup-repository", () => ({
      cleanupUploadRetryAt: () => new Date(),
      createStorageCleanupIntent: vi.fn().mockResolvedValue({ id: "cleanup" }),
      queueStorageCleanup: vi.fn().mockResolvedValue({ id: "cleanup" }),
    }));
    Object.assign(process.env, {
      LEEMAGE_API_KEY: "test-key",
      LEEMAGE_PROJECT_ID: "project-id",
    });
    const { leemageStorageAdapter, uploadMediaOperationImages, resolveGenerationResult } = await import("./leemage-storage-adapter");
    const result = await leemageStorageAdapter.uploadImages(
      { ...imageGenerationDefaults, prompt: "hello", width: 1024, height: 768, imageCount: 1 },
      "node-banana-한글",
      ["data:image/png;base64,AAAA"],
    );

    expect(presign.mock.calls[0]?.[1].fileName).toMatch(/^leesfield-[a-f0-9]{64}\.png$/);
    expect(result.artifacts).toEqual([
      expect.objectContaining({
        type: "image",
        storageObjectId: "image-file-1",
        storageUrl: "https://cdn.example.com/original.png",
        mimeType: "image/png",
        bytes: 512,
        imageVariants: expect.objectContaining({display: expect.objectContaining({url: "https://cdn.example.com/image.webp", bytes: 384})}),
        width: 1024,
        height: 768,
      }),
    ]);
    await uploadMediaOperationImages("custom-한글", [
      { dataUrl: "data:image/png;base64,AAAA", width: 1, height: 1 },
    ]);
    await resolveGenerationResult(
      { ...imageGenerationDefaults, imageCount: 1 },
      "node-banana-placeholder-한글",
    );
    expect(presign).toHaveBeenCalledTimes(3);
    for (const [, request] of presign.mock.calls) {
      expect(request.fileName).toMatch(/^leesfield-[a-f0-9]{64}\.[a-z0-9]+$/);
    }
    for (const [, request] of confirm.mock.calls) {
      expect(request.variants).toEqual([{sizeLabel: "source", format: "webp"}]);
    }
  });

  it("matches bulk upload results by identity and reuses a confirmed file on replay", async () => {
    const buffer = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZWQAAAAASUVORK5CYII=", "base64");
    const put = vi.fn().mockResolvedValue({ status: 200, headers: {}, body: Buffer.alloc(0) });
    const bulkPresign = vi.fn()
      .mockResolvedValueOnce({ results: [
        { index: 1, item_id: "request-b", status: "error", error: { code: "QUOTA_EXCEEDED" } },
        { index: 0, item_id: "request-a", status: "upload_ready", fileId: "file-a", presignedUrl: "https://upload.example/a" },
      ] })
      .mockResolvedValueOnce({ results: [{ index: 0, item_id: "request-a", status: "already_confirmed", fileId: "file-a" }] });
    const bulkConfirm = vi.fn().mockResolvedValue({ results: [{ index: 0, fileId: "file-a", status: "confirmed" }] });
    const get = vi.fn().mockResolvedValue({
      id: "file-a", url: "https://cdn.example.com/a.png", mimeType: "image/png", size: buffer.length, variants: [],
    });
    vi.doMock("leemage-sdk", () => ({ LeemageClient: class { files = { bulkPresign, bulkConfirm, get }; } }));
    vi.doMock("@/server/http/safe-remote", () => ({ requestRemote: put }));
    Object.assign(process.env, { LEEMAGE_API_KEY: "test-key", LEEMAGE_PROJECT_ID: "project-id" });
    const { uploadModalBatchImages } = await import("./leemage-storage-adapter");
    const protect = vi.fn().mockResolvedValue(undefined);
    const upload = { requestId: "request-a", output: { buffer, contentType: "image/png" }, width: 256, height: 256, protect };

    const first = await uploadModalBatchImages([upload, { ...upload, requestId: "request-b" }]);
    expect(first.get("request-a")).toMatchObject({ status: "fulfilled", value: { storageObjectId: "file-a", width: 1, height: 1 } });
    expect(first.get("request-b")).toEqual({ status: "rejected", reason: new Error("LEEMAGE_BULK_QUOTA_EXCEEDED") });
    expect(bulkConfirm).toHaveBeenCalledWith("project-id", {
      items: [{ fileId: "file-a", variants: [{ sizeLabel: "source", format: "webp" }] }],
    }, { timeout: 45_000 });
    expect(protect).toHaveBeenCalledWith("file-a", undefined);
    expect((await uploadModalBatchImages([upload])).get("request-a")).toEqual(first.get("request-a"));
    expect(bulkPresign.mock.calls[1]?.[1].items[0]).toEqual(bulkPresign.mock.calls[0]?.[1].items[0]);
    expect(bulkConfirm).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledOnce();
  });

  it.each(imageFormatFixtures)("stores $mime with .$extension and the original bytes", async ({ mime, extension, base64 }) => {
    const buffer = Buffer.from(base64, "base64");
    const bulkPresign = vi.fn().mockResolvedValue({ results: [{
      index: 0, item_id: "request", status: "upload_ready", fileId: "file", presignedUrl: "https://upload.example/image",
    }] });
    const bulkConfirm = vi.fn().mockResolvedValue({ results: [{ index: 0, fileId: "file", status: "confirmed" }] });
    const get = vi.fn().mockResolvedValue({
      id: "file", url: "https://cdn.example.com/original." + extension, mimeType: mime, size: buffer.length, variants: [],
    });
    const put = vi.fn().mockResolvedValue({ status: 200, headers: {}, body: Buffer.alloc(0) });
    vi.doMock("leemage-sdk", () => ({ LeemageClient: class { files = { bulkPresign, bulkConfirm, get }; } }));
    vi.doMock("@/server/http/safe-remote", () => ({ requestRemote: put }));
    Object.assign(process.env, { LEEMAGE_API_KEY: "test-key", LEEMAGE_PROJECT_ID: "project-id" });
    const { uploadModalBatchImages } = await import("./leemage-storage-adapter");
    const uploaded = await uploadModalBatchImages([{
      requestId: "request", output: { buffer, contentType: mime }, width: 16, height: 16, protect: vi.fn(),
    }]);

    expect(uploaded.get("request")).toMatchObject({ status: "fulfilled", value: { mimeType: mime, bytes: buffer.length } });
    expect(bulkPresign).toHaveBeenCalledWith("project-id", { items: [expect.objectContaining({
      item_id: "request", fileName: expect.stringMatching(new RegExp("\\." + extension + "$")), contentType: mime,
    })] });
    expect(put).toHaveBeenCalledWith("https://upload.example/image", expect.objectContaining({
      body: buffer, headers: expect.objectContaining({ "Content-Type": mime }),
    }));
  });
});
