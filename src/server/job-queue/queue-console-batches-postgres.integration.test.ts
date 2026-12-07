// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as list } from "@/app/api/internal/job-queue/batches/route";
import { GET as detail } from "@/app/api/internal/job-queue/batches/[id]/route";
import { GET as items } from "@/app/api/internal/job-queue/batches/[id]/items/route";
import { prisma } from "@/server/db/prisma";
import { getServerEnv } from "@/server/runtime/env";
import { modalGpuCostExecutionKey } from "@/server/modal-comfyui/gpu-cost-log";
import { getConsoleJob } from "./job-queue-console-history";
import { removeFixtureQueueJobs } from "@/test-utils/job-queue-postgres";
import { postgresIntegrationEnabled } from "@/test-utils/postgres-integration";

const session = vi.hoisted(() => vi.fn());
vi.mock("@/server/auth/session", () => ({ getSession: session }));
vi.mock("@/server/auth/local-auth-bypass", () => ({ resolveLocalAuthBypass: () => null }));

const root = "http://localhost/api/internal/job-queue/batches";
const context = (id: string) => ({ params: Promise.resolve({ id }) });

describe.skipIf(!postgresIntegrationEnabled)("operator batch views", () => {
  const owner = `batch-${randomUUID()}@example.com`;
  const batchId = randomUUID(), dispatchId = randomUUID();
  const mediaBatchIds = { video: randomUUID(), audio: randomUUID() };
  const itemIds = [randomUUID(), randomUUID()], requests = [randomUUID(), randomUUID()];
  const admittedAt = new Date("2026-12-07T01:00:23Z");
  const endedAt = new Date("2026-12-07T01:06:10Z");
  const sourceIds: string[] = [];
  let queueId: string;
  let assetId: string;
  const costEventIds: string[] = [];
  const modalLedgerIds: string[] = [];
  const batchData = { ownerEmail: owner, apiKeyId: "batch-fixture", payloadHash: "fixture",
    modelKey: "batch-fixture-model", projectIds: [], createdAt: admittedAt };

  beforeAll(async () => {
    session.mockResolvedValue({ isLoggedIn: true, adminEmail: getServerEnv().adminEmail });
    await prisma.externalImageBatch.create({ data: { ...batchData, id: batchId, idempotencyHash: batchId } });
    await prisma.imageGenerationBatch.create({ data: { id: dispatchId, ownerEmail: owner } });
    await prisma.modalImageBatchDispatch.create({ data: { id: dispatchId, batchId, idempotencyKey: dispatchId, endedAt } });
    for (const [position, id] of itemIds.entries()) {
      const g = await prisma.imageGeneration.create({ data: {
        ownerEmail: owner, requestId: requests[position]!, prompt: `prompt ${position}`,
        status: "uploading", progress: 95, createdAt: admittedAt, batchId: dispatchId, batchIndex: position,
      } });
      sourceIds.push(g.id);
      await prisma.externalImageBatchItem.create({ data: {
        id, batchId, comboKey: `item_${position}`, position,
        payload: { prompt: `prompt ${position}`, dynamicParams: { width: 512 }, privateField: "never-return-this" },
        attempts: { create: { id: randomUUID(), ordinal: 1, requestId: g.requestId,
          state: "submitted", modalDispatchId: dispatchId, modalDownloadPath: "/artifact",
          modalCollectAt: endedAt } },
      } });
    }
    const queue = await prisma.queueJob.create({ data: {
      kind: "generate_image", sourceType: "image_generation", executionType: "image_generation",
      sourceId: sourceIds[0]!, executionId: sourceIds[0]!, status: "succeeded",
      ownerScopeDigest: "8".repeat(64), snapshotRef: "modal-image-batch:" + dispatchId,
    } });
    queueId = queue.id;
    const asset = await prisma.mediaAsset.create({ data: { ownerEmail: owner, type: "image", origin: "generation",
      storageProvider: "leemage", storageObjectId: randomUUID(), mimeType: "image/png", storageUrl: "https://example.test/saved.png" } });
    assetId = asset.id;
    for (const [mediaType, id] of Object.entries(mediaBatchIds)) {
      await prisma.externalImageBatch.create({ data: { ...batchData, id, idempotencyHash: id, mediaType: mediaType as "audio" | "video" } });
    }
    await prisma.externalImageBatchItem.createMany({ data: Array.from({ length: 500 }, (_, position) => ({
      id: randomUUID(), batchId: mediaBatchIds.video, position, comboKey: "video_" + position, payload: { prompt: "video input" },
    })) });
    const wait = await prisma.externalImageBatchItem.findFirstOrThrow({ where: { batchId: mediaBatchIds.video, position: 0 } });
    await prisma.externalImageBatchAttempt.create({ data: { id: randomUUID(), itemId: wait.id, ordinal: 1, requestId: randomUUID() } });
  });
  afterAll(async () => {
    await prisma.modalGpuCostEvent.deleteMany({ where: { id: { in: costEventIds } } });
    await prisma.modalComfyJob.deleteMany({ where: { requestId: { in: modalLedgerIds } } });
    await removeFixtureQueueJobs(sourceIds);
    if (assetId) await prisma.mediaAsset.deleteMany({ where: { id: assetId } });
    await prisma.imageGeneration.deleteMany({ where: { id: { in: sourceIds } } });
    await prisma.externalImageBatchAttempt.deleteMany({ where: { modalDispatchId: dispatchId } });
    await prisma.modalImageBatchDispatch.deleteMany({ where: { id: dispatchId } });
    await prisma.imageGenerationBatch.deleteMany({ where: { id: dispatchId } });
    await prisma.externalImageBatch.deleteMany({ where: { id: { in: [batchId, ...Object.values(mediaBatchIds)] } } });
  });

  it("requires the operator session and finds a 500-item batch before it has a queue job", async () => {
    session.mockResolvedValueOnce({ isLoggedIn: false });
    expect((await detail(new Request(root), context(batchId))).status).toBe(401);
    const response = await list(new Request(root + "?batchId=" + mediaBatchIds.video));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect((await response.json()).items).toMatchObject([{ id: mediaBatchIds.video, mediaType: "video", itemCount: 500 }]);
    const batch = await detail(new Request(root), context(mediaBatchIds.video));
    expect(await batch.json()).toMatchObject({ counts: { waiting: 500 }, executionEndedAt: null, resultsFinalizedAt: null });
    const audio = await detail(new Request(root), context(mediaBatchIds.audio));
    expect(await audio.json()).toMatchObject({ mediaType: "audio" });
    expect((await detail(new Request(root), context(randomUUID()))).status).toBe(404);
  });

  it("uses the real parent batch and separates execution ending from actual storage", async () => {
    expect(await getConsoleJob(queueId)).toMatchObject({ batchId, requestId: requests[0] });
    const before = await detail(new Request(root), context(batchId));
    const data = await before.json();
    expect(data).toMatchObject({ itemCount: 2, commonInput: { width: 512 },
      counts: { saving: 2, completed: 0 }, executionEndedAt: endedAt.toISOString(), resultsFinalizedAt: null });
    expect(JSON.stringify(data)).not.toContain("prompt 0");
    const firstSaved = new Date("2026-12-07T01:07:10Z");
    const [, cancelled] = await prisma.$transaction([
      prisma.imageGeneration.update({ where: { id: sourceIds[0]! }, data: { status: "completed", finishedAt: firstSaved,
        images: { create: { assetId, url: "https://example.test/saved.png" } } } }),
      prisma.imageGeneration.update({ where: { id: sourceIds[1]! }, data: { status: "cancelled" }, select: { finishedAt: true } }),
      prisma.externalImageBatchAttempt.update({ where: { requestId: requests[0]! }, data: { modalCollectedAt: firstSaved, modalCollectAt: null } }),
    ]);
    expect(await (await detail(new Request(root), context(batchId))).json()).toMatchObject({
      resultCount: 1, resultsFinalizedAt: cancelled.finishedAt!.toISOString(), counts: { completed: 1, cancelled: 1 },
    });
    const search = await items(new Request(root + "?q=prompt%200"), context(batchId));
    const found = await search.json();
    expect(found.items).toMatchObject([{ comboKey: "item_0", prompt: "prompt 0", status: "completed", outputs: [{ assetId }] }]);
    expect(JSON.stringify(found)).not.toContain("never-return-this");
  });

  it("pages in input order and binds cursors to the batch and search", async () => {
    const visited: number[] = [];
    let cursor: string | null = null;
    let first: string | null = null;
    do {
      const result = await items(new Request(root + "?limit=100" + (cursor ? "&cursor=" + cursor : "")), context(mediaBatchIds.video));
      expect(result.status).toBe(200);
      const page = await result.json();
      visited.push(...page.items.map((entry: { position: number }) => entry.position));
      cursor = page.nextCursor;
      first ??= cursor;
    } while (cursor);
    expect(visited).toEqual(Array.from({ length: 500 }, (_, position) => position));
    const filtered = new Request(root + "?q=video&cursor=" + first);
    expect((await items(filtered, context(mediaBatchIds.video))).status).toBe(400);
    expect((await items(new Request(root + "?cursor=" + first), context(batchId))).status).toBe(400);
  });

  it("totals priced executions across retries and reports unknown coverage without adding unrelated observations", async () => {
    const origin = "https://modal.example.test";
    const remote = randomUUID(), retryRequest = randomUUID();
    await prisma.modalImageBatchDispatch.update({ where: { id: dispatchId }, data: { origin, remoteId: remote } });
    await prisma.externalImageBatchAttempt.create({ data: {
      id: randomUUID(), itemId: itemIds[0]!, ordinal: 2, requestId: retryRequest, state: "failed", modalDispatchId: dispatchId,
    } });
    async function save(requestId: string, usd: number | null, run = remote, parent = batchId, gpuCount = 1) {
      const eventId = randomUUID();
      costEventIds.push(eventId);
      await prisma.modalGpuCostEvent.create({ data: { id: eventId,
        payload: { provider: "modal_comfyui", requestId, gpuCostKey: modalGpuCostExecutionKey(origin, ["batch", run, requestId]),
          modalBatchId: run, modalItemId: requestId, batchId: parent, gpuCostUsd: usd, gpuCount } } });
    }
    await save(requests[0]!, 0.01);
    await save(requests[0]!, null);
    await save(retryRequest, 0.02);
    await save(requests[1]!, 9, randomUUID());
    await save(requests[1]!, 8, remote, mediaBatchIds.video);
    const overview = await (await detail(new Request(root), context(batchId))).json();
    expect(overview.cost).toEqual({ usd: 0.03, measured: 2, total: 3, pending: 0, unknown: 1, noGpu: 0 });
    const filtered = await items(new Request(root + "?q=item_0"), context(batchId));
    const data = await filtered.json();
    expect(data.items[0].costAttempts).toMatchObject([
      { ordinal: 1, usd: 0.01, status: "estimated" }, { ordinal: 2, usd: 0.02, status: "estimated" },
    ]);
    await save(requests[1]!, 0, remote, batchId, 0);
    expect((await (await detail(new Request(root), context(batchId))).json()).cost)
      .toEqual({ usd: 0.03, measured: 3, total: 3, pending: 0, unknown: 0, noGpu: 1 });
  });

  it("uses the same single Modal cost for a collection retry exactly once", async () => {
    const original = randomUUID(), collect = randomUUID(), origin = "https://modal.example.test", jobId = randomUUID();
    const eventId = randomUUID();
    modalLedgerIds.push(original);
    costEventIds.push(eventId);
    await prisma.modalComfyJob.create({ data: {
      requestId: original, fingerprint: "fixture", jobId,
      submission: { execution: { origin, config: { workflow: { category: "audio" } } } },
    } });
    await prisma.externalImageBatchItem.create({ data: { id: randomUUID(), batchId: mediaBatchIds.audio,
      comboKey: "recover", position: 0, payload: { prompt: "recover result" }, attempts: { create: [
        { id: randomUUID(), ordinal: 1, requestId: original, state: "failed" },
        { id: randomUUID(), ordinal: 2, requestId: collect, state: "submitted", collectRequestId: original, collectJobId: jobId },
      ] },
    } });
    await prisma.modalGpuCostEvent.create({ data: { id: eventId,
      payload: { provider: "modal_comfyui", requestId: original, modalJobId: jobId,
        gpuCostKey: modalGpuCostExecutionKey(origin, ["job", jobId]), gpuCostUsd: 0.01 } } });
    expect((await (await detail(new Request(root), context(mediaBatchIds.audio))).json()).cost)
      .toMatchObject({ total: 1, measured: 1, usd: 0.01 });
    const result = await (await items(new Request(root), context(mediaBatchIds.audio))).json();
    expect(result.items[0].costAttempts).toMatchObject([{ ordinal: 1, reused: false }, { ordinal: 2, reused: true }]);
  });
});
