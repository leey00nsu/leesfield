// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { POST as submit } from "@/app/api/external/generations/batches/route";
import { GET as read } from "@/app/api/external/generations/batches/[batchId]/route";
import { POST as retry } from "@/app/api/external/generations/batches/[batchId]/retry/route";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import { hashApiKey } from "@/server/api-key/lib/api-key-service";
import { prisma } from "@/server/db/prisma";
import { DEFAULT_ADMISSION_LIMITS, setSubmissionLedgerForTests } from "@/server/generation-admission/submission-ledger";
import { generationQueueHandlers } from "@/server/job-queue/handlers/generation-handler";
import { getConsoleCapabilities } from "@/server/job-queue/job-queue-console-capabilities";
import { createQueueRunner } from "@/server/job-queue/job-queue-runner";
import { assertQueueRedriveNotExternalBatch } from "@/server/job-queue/job-queue-redrive-source";
import { settleQueueFailure, settleQueueSuccess } from "@/server/job-queue/job-queue-settlement";
import { withQueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { ModalApiError } from "@/server/modal-comfyui/client";
import { buildModalModelDraft } from "@/server/modal-comfyui/importer";
import { invalidateModelCatalogCache } from "@/server/model-catalog/catalog-service";
import type { ExternalImageBatchStatus } from "@/shared/api/external-image-batch-contract";
import { claimFixtureQueueJob, removeFixtureQueueJobs, useSharedQueueFixture } from "@/test-utils/job-queue-postgres";
import { postgresIntegrationEnabled } from "@/test-utils/postgres-integration";
import { dispatchExternalImageBatches } from "./external-image-batch-dispatch";
import { prepareExternalImageBatch } from "./external-image-batch-input";
import { insertImageGenerationRecordTx, prepareImageGenerationRecord } from "./image-generation-repository";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), storage: vi.fn(), collect: vi.fn() }));
vi.mock("@/server/rate-limit/enforce", () => ({ enforceRateLimit: async () => null }));
vi.mock("@/server/modal-comfyui/executor", () => ({ executeModalWorkflow: mocks.execute }));
vi.mock("@/server/modal-comfyui/collect-completed-job", () => ({ collectCompletedModalJob: mocks.collect }));
vi.mock("@/server/image-generation/storage/storage-selector", () => ({
  resolveImageStorageProvider: () => ({ provider: "leemage" }),
}));
vi.mock("@/server/image-generation/storage/adapters/leemage-storage-adapter", () => ({
  leemageStorageAdapter: { uploadImages: mocks.storage },
}));

const baseUrl = "http://localhost/api/external/generations/batches";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZWQAAAAASUVORK5CYII=", "base64");
const modalOutput = { jobId: "fixture-job", outputs: [{ buffer: png, contentType: "image/png" }] };

describe.skipIf(!postgresIntegrationEnabled)("external generation batches with PostgreSQL", () => {
  const ownerEmail = "external-batch-" + randomUUID() + "@example.com";
  const otherEmail = "external-batch-" + randomUUID() + "@example.com";
  const modelKey = "test-external-batch-" + randomUUID();
  const token = "lf_live_" + randomUUID();
  const otherKey = "lf_live_" + randomUUID();
  const otherOwnerKey = "lf_live_" + randomUUID();
  let projectId: string;
  let publicModelId: string;
  let videoModelId: string;
  let audioModelId: string;
  let runner: ReturnType<typeof createQueueRunner> | undefined;
  let settleFirst: (() => void) | undefined;

  useSharedQueueFixture(() => [ownerEmail]);
  beforeAll(async () => {
    setSubmissionLedgerForTests(null);
    await prisma.apiKey.createMany({ data: [token, otherKey, otherOwnerKey].map((value, index) => ({
      ownerEmail: index === 2 ? otherEmail : ownerEmail,
      label: "External batch fixture", maskedKey: "lf_live_***", keyHash: hashApiKey(value),
      permissions: index === 0 ? ["access:custom", "generations:create", "generations:read", "assets:update"] : [],
    })) });
    projectId = (await prisma.assetProject.create({
      data: { ownerEmail, name: "Foodle", normalizedName: "foodle" },
    })).id;
    const draft = buildModalModelDraft({
      id: "z-image-turbo-t2i", name: "Z-Image Turbo T2I", capability: null,
      category: "image", output_media: ["image"],
      input_schema: { type: "object", properties: {
        prompt: { type: "string" },
        width: { type: "integer", minimum: 256, maximum: 1024, multipleOf: 64 },
        height: { type: "integer", minimum: 256, maximum: 1024, multipleOf: 64 },
        seed: { type: "integer", minimum: 0 },
        randomize_seed: { type: "boolean", default: true },
      }, required: ["prompt", "width", "height", "seed"], additionalProperties: false },
      advanced_schema: { type: "object", properties: {}, additionalProperties: false },
    });
    const model = await prisma.modelCatalog.create({ data: {
      ...draft, key: modelKey, isActive: true,
      providerConfig: draft.providerConfig as Prisma.InputJsonValue,
      parameters: draft.parameters as Prisma.InputJsonValue,
    } });
    publicModelId = model.id;
    const video = buildModalModelDraft({
      id: "fixture-image-to-video", name: "Fixture Image to Video", category: "video", output_media: ["video"],
      input_schema: { type: "object", properties: {
        prompt: { type: "string" },
        source: { type: "string", format: "comfy-input-name", "x-media": "image" },
      }, required: ["prompt", "source"], additionalProperties: false },
      advanced_schema: { type: "object", properties: {}, additionalProperties: false },
    });
    videoModelId = (await prisma.modelCatalog.create({ data: {
      ...video, key: modelKey + "-video", isActive: true,
      providerConfig: video.providerConfig as Prisma.InputJsonValue,
      parameters: video.parameters as Prisma.InputJsonValue,
    } })).id;
    audioModelId = (await prisma.modelCatalog.create({ data: {
      type: "audio", key: modelKey + "-audio", label: "Fixture Speech", vendor: "HUGGINGFACE",
      provider: "hf_space", providerConfig: { space_id: "fixture/speech", api_name: "/generate_audio" },
      parameters: { prompt: { ui: "textarea", required: true } },
      meta: { model_id: "fixture/speech", default_speed: 1, concurrent_limit: 1 },
      isActive: true,
    } })).id;
    invalidateModelCatalogCache();
  });

  beforeEach(() => {
    vi.stubEnv("EXTERNAL_IMAGE_BATCH_MAX_ITEMS", undefined);
    mocks.execute.mockReset().mockResolvedValue(modalOutput);
    mocks.collect.mockReset().mockResolvedValue({ ...modalOutput, config: { workflow: { category: "image" } } });
    mocks.storage.mockReset().mockImplementation(async (_payload, requestId: string) => ({
      status: "completed", artifacts: [{
        type: "image", storageProvider: "leemage", storageObjectId: requestId,
        storageUrl: "https://example.com/" + requestId + ".png",
        mimeType: "image/png", bytes: png.length, width: 1, height: 1,
      }],
    }));
  });

  afterEach(async () => {
    settleFirst?.();
    settleFirst = undefined;
    vi.unstubAllEnvs();
    if (runner) {
      await runner.stop();
      await runner.drain();
      runner = undefined;
    }
    const images = await prisma.imageGeneration.findMany({ where: { ownerEmail }, select: { id: true, requestId: true } });
    const videos = await prisma.videoGeneration.findMany({ where: { ownerEmail }, select: { id: true } });
    const audios = await prisma.audioGeneration.findMany({ where: { ownerEmail }, select: { id: true } });
    await removeFixtureQueueJobs([...images, ...videos, ...audios].map(generation => generation.id));
    await prisma.modalComfyJob.deleteMany({ where: { requestId: { in: images.map(image => image.requestId) } } });
    await prisma.imageGeneration.deleteMany({ where: { ownerEmail } });
    await prisma.videoGeneration.deleteMany({ where: { ownerEmail } });
    await prisma.audioGeneration.deleteMany({ where: { ownerEmail } });
    await prisma.generationInputAsset.deleteMany({ where: { ownerEmail } });
    await prisma.mediaAsset.deleteMany({ where: { ownerEmail } });
    await prisma.externalImageBatch.deleteMany({ where: { ownerEmail } });
    await prisma.generationSubmission.deleteMany({ where: { ownerEmail } });
  });

  afterAll(async () => {
    await prisma.assetProject.deleteMany({ where: { ownerEmail } });
    await prisma.apiKey.deleteMany({ where: { ownerEmail: { in: [ownerEmail, otherEmail] } } });
    await prisma.queueResource.deleteMany({ where: { modelKey: { startsWith: modelKey } } });
    await prisma.modelCatalog.deleteMany({ where: { key: { startsWith: modelKey } } });
    invalidateModelCatalogCache();
  });

  function input(size: number) {
    return {
      model: publicModelId, seed: 73, width: 256, height: 256, projectIds: [projectId],
      items: Array.from({ length: size }, (_, index) => ({ comboKey: "combo-" + index, prompt: "Food " + index })),
    };
  }

  function post(url: string, body: unknown, key: string, apiKey = token) {
    return new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key, "X-API-Key": apiKey },
      body: JSON.stringify(body),
    });
  }

  const params = (batchId: string) => ({ params: Promise.resolve({ batchId }) });
  function readBatch(batchId: string, apiKey = token) {
    return read(new Request(baseUrl + "/" + batchId, { headers: { "X-API-Key": apiKey } }), params(batchId));
  }
  async function status(batchId: string): Promise<ExternalImageBatchStatus> {
    const response = await readBatch(batchId);
    expect(response.status).toBe(200);
    return response.json();
  }
  function retryItems(batchId: string, comboKeys: string[], key: string) {
    return retry(post(baseUrl + "/" + batchId + "/retry", { comboKeys }, key), params(batchId));
  }

  it("accepts the shared input format for image models and rejects per-item model overrides", async () => {
    const batch = {
      type: "image", model: publicModelId,
      items: [{ comboKey: "image", dynamicParams: { prompt: "Food", width: 256, height: 256, seed: 42 } }],
    };
    const invalid = { ...batch, items: [{ ...batch.items[0], model: publicModelId }] };
    expect((await submit(post(baseUrl, invalid, randomUUID()))).status).toBe(400);
    expect(await prisma.externalImageBatch.count({ where: { ownerEmail } })).toBe(0);
    const response = await submit(post(baseUrl, batch, randomUUID()));
    expect(response.status).toBe(202);
    const { batchId } = await response.json();
    await dispatchExternalImageBatches();
    expect((await status(batchId)).items).toEqual([expect.objectContaining({ comboKey: "image", status: "queued" })]);
  });

  it.each(["video", "audio"] as const)("persists and settles %s batch items through their own queue", async type => {
    const source = "https://storage.example/fixture-frame.png";
    const inputAsset = type === "video" ? await prisma.mediaAsset.create({ data: {
      ownerEmail, type: "image", origin: "upload", storageProvider: "leemage", storageObjectId: randomUUID(),
      storageUrl: source, mimeType: "image/png", bytes: png.length,
    } }) : undefined;
    const batch = {
      type, model: type === "video" ? videoModelId : audioModelId, projectIds: [projectId],
      items: Array.from({ length: 3 }, (_, index) => ({
        comboKey: `item-${index}`,
        dynamicParams: { prompt: `Prompt ${index}`, ...(inputAsset ? { source } : {}) },
      })),
    };
    const invalid = { ...batch, items: [...batch.items, { comboKey: "invalid", dynamicParams: { unknownField: 1 } }] };
    expect((await submit(post(baseUrl, invalid, randomUUID()))).status).toBe(400);
    expect((await submit(post(baseUrl, { ...batch, type: "image" }, randomUUID()))).status).toBe(400);
    if (inputAsset) {
      const missingInput = { ...batch, items: [{ comboKey: "no-file", dynamicParams: { prompt: "Video" } }] };
      expect((await submit(post(baseUrl, missingInput, randomUUID()))).status).toBe(400);
      const malformed = { ...batch, items: [{ comboKey: "inline", dynamicParams: { prompt: "Video", source: "data:image/png;base64,!!" } }] };
      expect((await submit(post(baseUrl, malformed, randomUUID()))).status).toBe(400);
    }
    expect(await prisma.externalImageBatch.count({ where: { ownerEmail } })).toBe(0);
    const key = randomUUID();
    const response = await submit(post(baseUrl, batch, key));
    expect(response.status).toBe(202);
    const { batchId } = await response.json();
    expect(await (await submit(post(baseUrl, batch, key))).json()).toEqual({ batchId });
    expect((await readBatch(batchId, otherKey)).status).toBe(404);
    if (inputAsset) {
      const first = await prisma.externalImageBatchItem.findFirstOrThrow({ where: { batchId, position: 0 } });
      await prisma.externalImageBatchItem.update({
        where: { id: first.id },
        data: { inputPreparationToken: randomUUID(), inputPreparationUntil: new Date(Date.now() + 60_000) },
      });
      await dispatchExternalImageBatches();
      expect((await status(batchId)).summary.waiting).toBe(3);
      const expired = new Date(Date.now() - 60_000);
      await prisma.externalImageBatchItem.update({ where: { id: first.id }, data: { inputPreparationUntil: expired } });
      await prisma.externalImageBatch.update({ where: { id: batchId }, data: { nextDispatchAt: expired } });
    }
    await expect.poll(async () => {
      await dispatchExternalImageBatches();
      return (await status(batchId)).summary.queued;
    }, { timeout: 12_000 }).toBe(3);

    const handler = generationQueueHandlers.find(candidate => candidate.kind === `generate_${type}`)!;
    const records = type === "video"
      ? await prisma.videoGeneration.findMany({ where: { ownerEmail } })
      : await prisma.audioGeneration.findMany({ where: { ownerEmail } });
    const queued = (await status(batchId)).items;
    expect(queued.map(item => item.comboKey)).toEqual(["item-0", "item-1", "item-2"]);
    expect(new Set(records.map(record => record.requestId))).toEqual(new Set(queued.map(item => item.requestId)));
    if (inputAsset) expect(await prisma.generationInputAsset.count({ where: { ownerEmail, assetId: inputAsset.id } })).toBe(3);
    const completed = await claimFixtureQueueJob(handler);
    const outputUrl = `https://storage.example/output.${type === "video" ? "mp4" : "wav"}`;
    await settleQueueSuccess(completed.lease, handler, { result: { artifacts: [{
      type, storageProvider: "leemage", storageObjectId: randomUUID(), storageUrl: outputUrl,
      mimeType: type === "video" ? "video/mp4" : "audio/wav", bytes: 20, durationMs: 1000,
    }] } });
    const failed = await claimFixtureQueueJob(handler);
    await settleQueueFailure(failed.lease, handler, { code: "FIXTURE_TERMINAL", phase: "execute", disposition: "terminal", executionStopped: true });
    await expect(assertQueueRedriveNotExternalBatch(prisma, failed.job)).rejects.toThrow("QUEUE_REDRIVE_EXTERNAL_BATCH");
    const uncertain = await claimFixtureQueueJob(handler);
    await settleQueueFailure(uncertain.lease, handler, { code: "FIXTURE_UNKNOWN", phase: "execute", disposition: "reconciliation", executionStopped: false });
    const final = await status(batchId);
    expect(final.summary).toMatchObject({ completed: 1, failed: 1, reconciliation_required: 1 });
    expect(final.items.find(item => item.status === "completed")).toMatchObject({ [type === "video" ? "videos" : "audios"]: [{ url: outputUrl }] });
    expect(await prisma.mediaAsset.count({ where: { ownerEmail, type, storageUrl: outputUrl, projectMemberships: { some: { projectId } } } })).toBe(1);
    const failedKey = final.items.find(item => item.status === "failed")!.comboKey;
    const uncertainKey = final.items.find(item => item.status === "reconciliation_required")!.comboKey;
    expect(await (await retryItems(batchId, [failedKey, uncertainKey], randomUUID())).json()).toMatchObject({
      results: [
        { comboKey: failedKey, status: "accepted" },
        { comboKey: uncertainKey, status: "rejected", reason: "QUEUE_REMOTE_STOP_NOT_CONFIRMED" },
      ],
    });
    await dispatchExternalImageBatches();
    expect((await status(batchId)).items.find(item => item.comboKey === failedKey)).toMatchObject({ attempt: 2, status: "queued" });
  });

  it("persists 500 items at a full owner queue and honors the configured limit only on new submissions", async () => {
    const validated = await prepareExternalImageBatch(input(1));
    const prepared = await prepareImageGenerationRecord(validated.payloads[0] as ImageGenerationFormValues, ownerEmail);
    await withQueueTransaction(async tx => {
      for (let index = 0; index < DEFAULT_ADMISSION_LIMITS.ownerPending; index++)
        await insertImageGenerationRecordTx(tx, randomUUID(), prepared);
    });

    const key = randomUUID();
    const response = await submit(post(baseUrl, input(500), key));
    expect(response.status).toBe(202);
    const { batchId } = await response.json();
    await dispatchExternalImageBatches();
    const batchStatus = await status(batchId);
    expect(batchStatus.summary).toMatchObject({ waiting: 500, queued: 0 });
    expect(batchStatus.items.map(item => item.comboKey)).toEqual(input(500).items.map(item => item.comboKey));
    expect(await prisma.imageGeneration.count({ where: { ownerEmail } })).toBe(DEFAULT_ADMISSION_LIMITS.ownerPending);
    expect(await (await submit(post(baseUrl, input(501), randomUUID()))).json()).toMatchObject({ message: "IMAGE_BATCH_ITEM_LIMIT" });

    vi.stubEnv("EXTERNAL_IMAGE_BATCH_MAX_ITEMS", "2");
    const replay = await submit(post(baseUrl, input(500), key));
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual({ batchId });
    expect((await submit(post(baseUrl, input(3), randomUUID()))).status).toBe(400);
    expect((await submit(post(baseUrl, input(1), key))).status).toBe(409);
    expect((await readBatch(batchId, otherKey)).status).toBe(404);
    expect((await readBatch(batchId, otherOwnerKey)).status).toBe(404);

    const first = await prisma.imageGeneration.findFirstOrThrow({ where: { ownerEmail }, select: { id: true } });
    await removeFixtureQueueJobs([first.id]);
    await prisma.imageGeneration.delete({ where: { id: first.id } });
    await expect.poll(async () => {
      await dispatchExternalImageBatches();
      return (await status(batchId)).summary.queued;
    }, { timeout: 5_000 }).toBe(1);
    expect((await status(batchId)).items[0]).toMatchObject({ comboKey: "combo-0", status: "queued" });
    expect((await submit(post(baseUrl, input(2), randomUUID()))).status).toBe(202);
  });

  it("validates the entire batch before persisting any item", async () => {
    const correct = input(2);
    const duplicate = [correct.items[0], correct.items[0]];
    const blank = [{ comboKey: "blank", prompt: "   " }];
    for (const body of [{ ...correct, width: 255 }, { ...correct, items: duplicate }, { ...correct, items: blank }])
      expect((await submit(post(baseUrl, body, randomUUID()))).status).toBe(400);
    expect((await submit(post(baseUrl, { ...correct, model: randomUUID() }, randomUUID()))).status).toBe(404);
    expect((await submit(post(baseUrl, { ...correct, projectIds: [randomUUID()] }, randomUUID()))).status).toBe(404);
    expect((await submit(post(baseUrl, correct, randomUUID(), otherKey))).status).toBe(403);
    expect(await prisma.externalImageBatch.count({ where: { ownerEmail } })).toBe(0);
    expect(await prisma.externalImageBatchItem.count()).toBe(0);
  });

  it("dispatches once in order, saves images to the project and retries only confirmed failures", async () => {
    const stopped = new ModalApiError("MODAL_JOB_CANCELLED");
    stopped.remoteStopped = true;
    stopped.remoteStatus = "cancelled";
    const gate = new Promise<void>(resolve => { settleFirst = resolve; });
    mocks.execute.mockImplementationOnce(async () => { await gate; return modalOutput; });
    mocks.execute.mockRejectedValueOnce(stopped);
    mocks.execute.mockRejectedValueOnce(new ModalApiError("MODAL_HTTP_500"));
    const submitKey = randomUUID();
    const replies = await Promise.all([submit(post(baseUrl, input(3), submitKey)), submit(post(baseUrl, input(3), submitKey))]);
    expect(replies.map(response => response.status)).toEqual([202, 202]);
    const [{ batchId }, replay] = await Promise.all(replies.map(response => response.json()));
    expect(replay).toEqual({ batchId });
    await Promise.all([dispatchExternalImageBatches(), dispatchExternalImageBatches()]);
    const queued = await status(batchId);
    const initialIds = queued.items.map(item => item.requestId);
    expect(queued.summary.queued).toBe(3);
    expect(new Set(initialIds).size).toBe(3);
    expect(await prisma.imageGeneration.count({ where: { ownerEmail } })).toBe(3);

    runner = createQueueRunner(generationQueueHandlers, { maintenance: dispatchExternalImageBatches });
    await runner.pump();
    await expect.poll(async () => (await status(batchId)).summary.running).toBe(1);
    expect(await (await retryItems(batchId, ["combo-0"], randomUUID())).json()).toMatchObject({
      results: [{ comboKey: "combo-0", status: "rejected", reason: "IMAGE_BATCH_ITEM_NOT_RETRYABLE" }],
    });
    settleFirst?.();
    await expect.poll(async () => (await status(batchId)).items.map(item => item.status)).toEqual([
      "completed", "failed", "reconciliation_required",
    ]);
    expect(mocks.execute.mock.calls.map(args => args[2])).toEqual(initialIds);
    expect(mocks.execute.mock.calls.map(args => args[1].dynamicParams)).toEqual(
      input(3).items.map(({ prompt }) => ({ prompt, width: 256, height: 256, seed: 73, randomize_seed: false })),
    );
    const finished = await status(batchId);
    expect(finished.items[0]?.images).toEqual([{ url: "https://example.com/" + initialIds[0] + ".png" }]);
    expect(finished.items[1]).toMatchObject({ failureCode: "MODAL_JOB_CANCELLED", retryable: true });
    expect(await prisma.assetProjectMembership.count({ where: { projectId } })).toBe(1);

    const retryKey = randomUUID();
    const keys = ["combo-0", "combo-1", "combo-2", "missing"];
    const attempts = await Promise.all([retryItems(batchId, keys, retryKey), retryItems(batchId, keys, retryKey)]);
    expect(attempts.map(response => response.status)).toEqual([202, 202]);
    const decisions = await Promise.all(attempts.map(response => response.json()));
    expect(decisions[0]).toEqual({ batchId, results: [
      { comboKey: "combo-0", status: "rejected", reason: "IMAGE_BATCH_ITEM_NOT_RETRYABLE" },
      { comboKey: "combo-1", status: "accepted" },
      { comboKey: "combo-2", status: "rejected", reason: "QUEUE_REMOTE_STOP_NOT_CONFIRMED" },
      { comboKey: "missing", status: "rejected", reason: "COMBO_KEY_NOT_FOUND" },
    ] });
    expect(decisions[1]).toEqual(decisions[0]);
    expect((await retryItems(batchId, ["combo-1"], retryKey)).status).toBe(409);
    expect((await status(batchId)).items[1]).toMatchObject({ status: "waiting", attempt: 2 });
    expect(await (await retryItems(batchId, ["combo-1"], randomUUID())).json()).toMatchObject({
      results: [{ comboKey: "combo-1", status: "rejected", reason: "IMAGE_BATCH_ITEM_NOT_RETRYABLE" }],
    });
    expect(await prisma.externalImageBatchAttempt.count({ where: { item: { batchId } } })).toBe(4);
    const original = await prisma.imageGeneration.findUniqueOrThrow({ where: { requestId: initialIds[1] } });
    expect(original.status).toBe("failed");
    const deadLetter = await prisma.queueDeadLetter.findFirstOrThrow({ where: { job: { sourceId: original.id } } });
    expect((await getConsoleCapabilities(deadLetter.id)).redrive.reasons).toContain("QUEUE_REDRIVE_EXTERNAL_BATCH");
    // The unresolved third item still holds the sole model slot.
    await runner.pump();
    expect((await status(batchId)).items[1]).toMatchObject({ status: "queued", attempt: 2 });
    expect(mocks.execute).toHaveBeenCalledTimes(3);
  });

  it("collects the existing remote result when the original generation completed but storage failed", async () => {
    mocks.execute.mockImplementationOnce(async (_config, _input, requestId: string) => {
      await prisma.modalComfyJob.create({ data: { requestId, jobId: modalOutput.jobId, fingerprint: "fixture" } });
      return modalOutput;
    });
    mocks.storage.mockRejectedValueOnce(new Error("fixture storage failure"));
    const response = await submit(post(baseUrl, input(1), randomUUID()));
    expect(response.status).toBe(202);
    const { batchId } = await response.json();
    runner = createQueueRunner(generationQueueHandlers, { maintenance: dispatchExternalImageBatches });
    await runner.pump();
    await expect.poll(async () => (await status(batchId)).items[0]?.status).toBe("failed");
    const original = (await status(batchId)).items[0];
    expect(original).toMatchObject({ failureCode: "IMAGE_OUTPUT_UNAVAILABLE", retryable: true });
    await runner.stop();
    expect((await retryItems(batchId, ["combo-0"], randomUUID())).status).toBe(202);
    expect((await status(batchId)).items[0]).toMatchObject({ status: "waiting", attempt: 2 });
    runner = createQueueRunner(generationQueueHandlers, { maintenance: dispatchExternalImageBatches });
    await runner.pump();
    await expect.poll(async () => (await status(batchId)).items[0]?.status).toBe("completed");
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.collect).toHaveBeenCalledOnce();
    expect(mocks.collect).toHaveBeenCalledWith(original?.requestId, modalOutput.jobId);
    expect(await prisma.assetProjectMembership.count({ where: { projectId } })).toBe(1);
  });
});
