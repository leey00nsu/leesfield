// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { POST } from "@/app/api/image-generation/route";
import { GET } from "@/app/api/image-generation/batches/[batchId]/route";
import { imageGenerationDefaults } from "@/features/image-generation/model/image-generation-schema";
import type { ImageGenerationBatchResponse } from "@/features/image-generation/model/image-generation-types";
import { prisma } from "@/server/db/prisma";
import { countPending, setSubmissionLedgerForTests } from "@/server/generation-admission/submission-ledger";
import { generationQueueHandlers } from "@/server/job-queue/handlers/generation-handler";
import { createQueueRunner } from "@/server/job-queue/job-queue-runner";
import { withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { ModalApiError } from "@/server/modal-comfyui/client";
import { buildModalModelDraft } from "@/server/modal-comfyui/importer";
import { invalidateModelCatalogCache } from "@/server/model-catalog/catalog-service";
import { removeFixtureQueueJobs } from "@/test-utils/job-queue-postgres";
import { postgresIntegrationEnabled } from "@/test-utils/postgres-integration";

const mocks = vi.hoisted(() => ({
  session: vi.fn(), executeModal: vi.fn(), storage: vi.fn(),
}));
vi.mock("@/server/auth/session", () => ({ getSession: mocks.session }));
vi.mock("@/server/generation-worker/generation-worker", () => ({ startGenerationWorker: vi.fn() }));
vi.mock("@/server/modal-comfyui/executor", () => ({ executeModalWorkflow: mocks.executeModal }));
vi.mock("@/server/image-generation/storage/storage-selector", () => ({
  resolveImageStorageProvider: () => ({ provider: "leemage" }),
}));
vi.mock("@/server/image-generation/storage/adapters/leemage-storage-adapter", () => ({
  leemageStorageAdapter: { uploadImages: mocks.storage },
}));

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZWQAAAAASUVORK5CYII=", "base64");
const url = "http://localhost/api/image-generation";
const modalOutput = { jobId: "fixture-modal-job", outputs: [{ buffer: png, contentType: "image/png" }] };

describe.skipIf(!postgresIntegrationEnabled)("durable Classic image batches with PostgreSQL", () => {
  const owner = "image-batch-" + randomUUID() + "@example.com";
  const modelKey = "image-batch-" + randomUUID();
  let runner: ReturnType<typeof createQueueRunner> | undefined;
  let releaseProvider: (() => void) | undefined;

  beforeAll(async () => {
    setSubmissionLedgerForTests(null);
    await prisma.queueRuntime.update({ where: { id: 1 }, data: { mode: "shared", migrationVerified: true } });
    const draft = buildModalModelDraft({
      id: "z-image-turbo-t2i",
      name: "Z-Image Turbo T2I",
      capability: null,
      category: "image",
      output_media: ["image"],
      input_schema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"], additionalProperties: false },
      advanced_schema: { type: "object", properties: {}, additionalProperties: false },
    });
    await prisma.modelCatalog.create({ data: {
      ...draft, key: modelKey, isActive: true, meta: { ...draft.meta, concurrent_limit: 3 },
      providerConfig: draft.providerConfig as Prisma.InputJsonValue,
      parameters: draft.parameters as Prisma.InputJsonValue,
    } });
    invalidateModelCatalogCache();
  });

  beforeEach(() => {
    mocks.session.mockResolvedValue({ isLoggedIn: true, adminEmail: owner });
    mocks.executeModal.mockReset().mockResolvedValue(modalOutput);
    mocks.storage.mockReset().mockImplementation(async (_payload, requestId: string) => ({
      status: "completed",
      artifacts: [{
        type: "image", storageProvider: "leemage", storageObjectId: requestId,
        storageUrl: "https://example.com/" + requestId + ".png",
        mimeType: "image/png", bytes: png.length, width: 1, height: 1,
      }],
    }));
  });

  afterEach(async () => {
    releaseProvider?.();
    releaseProvider = undefined;
    if (runner) {
      await runner.stop();
      await runner.drain();
      runner = undefined;
    }
    const records = await prisma.imageGeneration.findMany({ where: { ownerEmail: owner }, select: { id: true } });
    await removeFixtureQueueJobs(records.map(r => r.id));
    await prisma.imageGeneration.deleteMany({ where: { ownerEmail: owner } });
    await prisma.mediaAsset.deleteMany({ where: { ownerEmail: owner } });
    await prisma.imageGenerationBatch.deleteMany({ where: { ownerEmail: owner } });
    await prisma.generationSubmission.deleteMany({ where: { ownerEmail: owner } });
  });
  afterAll(async () => {
    await prisma.queueResource.deleteMany({ where: { modelKey } });
    await prisma.modelCatalog.deleteMany({ where: { key: modelKey } });
    await prisma.queueRuntime.update({ where: { id: 1 }, data: { mode: "paused", migrationVerified: false } });
    invalidateModelCatalogCache();
  });

  function submit(batchSize: number, key: string, signal?: AbortSignal, prompt = "test image") {
    return POST(new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      signal, body: JSON.stringify({ batchSize, generation: { ...imageGenerationDefaults, model: modelKey, prompt } }),
    }));
  }

  function read(batchId: string) {
    return GET(new Request(url + "/batches/" + batchId), { params: Promise.resolve({ batchId }) });
  }

  function startWorker() {
    runner = createQueueRunner(generationQueueHandlers);
    return runner;
  }

  it("queues all four before a delayed Modal response and saves them after the client leaves", async () => {
    const providerGate = new Promise<void>(resolve => { releaseProvider = resolve; });
    mocks.executeModal.mockImplementationOnce(async () => { await providerGate; return modalOutput; });
    const browser = new AbortController();
    const response = await submit(4, randomUUID(), browser.signal);
    expect(response.status).toBe(202);
    const { batchId, items }: ImageGenerationBatchResponse = await response.json();
    const ids = items.map(item => item.requestId);
    expect(new Set(ids).size).toBe(4);
    expect(mocks.executeModal).not.toHaveBeenCalled();
    expect((await read(batchId)).status).toBe(200);
    const records = await prisma.imageGeneration.findMany({ where: { batchId }, orderBy: { batchIndex: "asc" } });
    expect(records.map(record => record.requestId)).toEqual(ids);
    expect(await prisma.queueJob.count({ where: { sourceId: { in: records.map(record => record.id) }, status: "ready" } })).toBe(4);

    const worker = startWorker();
    expect(await worker.pump()).toBe(1);
    await expect.poll(() => mocks.executeModal.mock.calls.length).toBe(1);
    expect(await worker.pump()).toBe(0);
    expect((await (await read(batchId)).json()).items.map((item: { status: string }) => item.status))
      .toEqual(["processing", "pending", "pending", "pending"]);
    browser.abort();
    releaseProvider?.();

    await expect.poll(async () => prisma.imageGeneration.count({ where: { batchId, status: "completed" } }), { timeout: 10_000 }).toBe(4);
    expect(mocks.executeModal.mock.calls.map((args: unknown[]) => args[2])).toEqual(ids);
    const saved: ImageGenerationBatchResponse = await (await read(batchId)).json();
    expect(saved.items.map(item => item.result?.images[0]?.assetId)).toEqual(ids.map(() => expect.any(String)));
    expect(await prisma.mediaAsset.count({ where: { ownerEmail: owner, origin: "generation" } })).toBe(4);
  });

  it("registers 100 slots under capacity, returns the original receipt on replay, and checks ownership", async () => {
    const key = randomUUID();
    const response = await submit(100, key);
    expect(response.status).toBe(202);
    const first: ImageGenerationBatchResponse = await response.json();
    const replay = await submit(100, key);
    expect(replay.status).toBe(200);
    expect((await replay.json()).items).toEqual(first.items);
    expect(new Set(first.items.map(item => item.requestId)).size).toBe(100);
    expect(await prisma.imageGenerationBatch.count({ where: { ownerEmail: owner } })).toBe(1);
    expect((await submit(100, key, undefined, "different")).status).toBe(409);
    expect((await submit(101, randomUUID())).status).toBe(400);

    const depth = await withQueueTransaction(tx => countPending(tx, owner, modelKey, new Date()));
    expect(depth).toMatchObject({ owner_count: 1, provider_count: 1 });
    const records = await prisma.imageGeneration.findMany({ where: { batchId: first.batchId }, select: { id: true } });
    expect(await prisma.queueJob.count({ where: { sourceId: { in: records.map(record => record.id) } } })).toBe(100);
    mocks.session.mockResolvedValue({ isLoggedIn: true, adminEmail: "another@example.com" });
    expect((await read(first.batchId)).status).toBe(404);
  });

  it("preserves the successful results and runs the next slot after a confirmed Modal failure", async () => {
    const stopped = new ModalApiError("MODAL_JOB_FAILED");
    stopped.remoteStopped = true;
    mocks.executeModal.mockRejectedValueOnce(stopped);
    const response = await submit(3, randomUUID());
    expect(response.status).toBe(202);
    const batch: ImageGenerationBatchResponse = await response.json();
    await startWorker().pump();

    await expect.poll(async () => (await prisma.imageGeneration.findMany({
      where: { batchId: batch.batchId }, orderBy: { batchIndex: "asc" },
    })).map(row => row.status), { timeout: 10_000 }).toEqual(["failed", "completed", "completed"]);
    expect(mocks.executeModal).toHaveBeenCalledTimes(3);
    expect(mocks.storage).toHaveBeenCalledTimes(2);
  });
});
