// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as history } from "@/app/api/history/route";
import { GET as detail } from "@/app/api/history/[historyId]/route";
import { GET as assets } from "@/app/api/media-assets/route";
import { prisma } from "@/server/db/prisma";
import { postgresIntegrationEnabled } from "@/test-utils/postgres-integration";

const session = vi.hoisted(() => vi.fn());
vi.mock("@/server/auth/session", () => ({ getSession: session }));
vi.mock("@/server/rate-limit/enforce", () => ({ enforceRateLimit: async () => null }));

describe.skipIf(!postgresIntegrationEnabled)("owner batch history and assets", () => {
  const owner = `batch-history-${randomUUID()}@example.com`;
  const other = `batch-history-${randomUUID()}@example.com`;
  const batchId = randomUUID(), foreignBatch = randomUUID(), videoBatch = randomUUID();
  const requests = Array.from({ length: 500 }, () => randomUUID());
  const single = randomUUID(), hidden = requests[0]!, audio = randomUUID(), video = randomUUID();
  let imageAsset: string, videoAsset: string, project: string;
  const createdAt = new Date("2026-12-01T00:00:00Z");

  beforeAll(async () => {
    session.mockResolvedValue({ isLoggedIn: true, adminEmail: owner });
    const api = await prisma.apiKey.create({ data: { ownerEmail: owner, label: "batch navigation",
      maskedKey: "fixture", keyHash: randomUUID() } });
    for (const [id, ownerEmail, mediaType] of [[batchId, owner, "image"], [foreignBatch, other, "image"], [videoBatch, owner, "video"]] as const) {
      await prisma.externalImageBatch.create({ data: { id, ownerEmail, mediaType, apiKeyId: api.id, idempotencyHash: id,
        payloadHash: id, modelKey: "fixture", projectIds: [] } });
    }
    const itemIds = requests.map(() => randomUUID());
    await prisma.externalImageBatchItem.createMany({ data: itemIds.map((id, position) => ({ id, batchId, position, comboKey: "item-" + position, payload: {} })) });
    await prisma.externalImageBatchAttempt.createMany({ data: itemIds.map((itemId, i) => ({
      id: randomUUID(), itemId, ordinal: 1, requestId: requests[i]!, state: "submitted",
    })) });
    await prisma.externalImageBatchItem.create({ data: { id: randomUUID(), batchId: videoBatch, position: 0, comboKey: "video-0", payload: {},
      attempts: { create: { id: randomUUID(), ordinal: 1, requestId: video, state: "submitted" } },
    } });
    await prisma.externalImageBatchItem.create({ data: { id: randomUUID(), batchId: foreignBatch, position: 0, comboKey: "foreign", payload: {},
      attempts: { create: { id: randomUUID(), ordinal: 1, requestId: randomUUID(), state: "submitted" } },
    } });
    await prisma.imageGeneration.createMany({ data: [...requests, single].map((requestId, i) => ({
      requestId, ownerEmail: owner, apiKeyId: api.id, status: "completed", progress: 100, createdAt,
      hiddenAt: requestId === hidden ? createdAt : null, prompt: i === 1 ? "Find red cat" : "Find blue cat", modelKey: "fixture",
    })) });
    const projectRow = await prisma.assetProject.create({ data: { ownerEmail: owner, name: "Foodle test", normalizedName: "foodle-test" } });
    project = projectRow.id;
    const image = await prisma.mediaAsset.create({ data: { ownerEmail: owner, type: "image", origin: "generation",
      mimeType: "image/png", storageProvider: "leemage", storageObjectId: randomUUID(), storageUrl: "https://example.test/cat.png",
      projectMemberships: { create: { projectId: project } },
    } });
    imageAsset = image.id;
    const generation = await prisma.imageGeneration.findUniqueOrThrow({ where: { requestId: requests[1] } });
    await prisma.imageGenerationImage.create({ data: { generationId: generation.id, assetId: image.id, url: image.storageUrl! } });
    const foreignImage = await prisma.mediaAsset.create({ data: { ownerEmail: other, type: "image", origin: "generation",
      mimeType: "image/png", storageProvider: "leemage", storageObjectId: randomUUID(), storageUrl: "https://example.test/private.png",
    } });
    const blueGeneration = await prisma.imageGeneration.findUniqueOrThrow({ where: { requestId: requests[2] } });
    await prisma.imageGenerationImage.create({ data: { generationId: blueGeneration.id, assetId: foreignImage.id, url: foreignImage.storageUrl! } });
    const hiddenGeneration = await prisma.imageGeneration.findUniqueOrThrow({ where: { requestId: hidden } });
    await prisma.imageGenerationImage.create({ data: { generationId: hiddenGeneration.id, url: "https://example.test/hidden.png" } });
    const clip = await prisma.mediaAsset.create({ data: { ownerEmail: owner, type: "video", origin: "generation",
      mimeType: "video/mp4", storageProvider: "leemage", storageObjectId: randomUUID(), storageUrl: "https://example.test/clip.mp4",
    } });
    videoAsset = clip.id;
    await prisma.videoGeneration.create({ data: { ownerEmail: owner, apiKeyId: api.id, requestId: video, prompt: "Clip",
      status: "completed", progress: 100, createdAt, videos: { create: { assetId: clip.id, url: clip.storageUrl! } },
    } });
    await prisma.audioGeneration.create({ data: { ownerEmail: owner, requestId: audio, prompt: "Sound", status: "completed", progress: 100, createdAt } });
  });
  afterAll(async () => {
    await prisma.imageGeneration.deleteMany({ where: { ownerEmail: owner } });
    await prisma.videoGeneration.deleteMany({ where: { ownerEmail: owner } });
    await prisma.audioGeneration.deleteMany({ where: { ownerEmail: owner } });
    await prisma.mediaAsset.deleteMany({ where: { ownerEmail: { in: [owner, other] } } });
    await prisma.assetProject.deleteMany({ where: { ownerEmail: owner } });
    await prisma.externalImageBatch.deleteMany({ where: { id: { in: [batchId, foreignBatch, videoBatch] } } });
    await prisma.apiKey.deleteMany({ where: { ownerEmail: owner } });
  });
  const request = (path: string, query: Record<string,string>) => new Request("http://localhost" + path + "?" + new URLSearchParams(query));
  async function readHistory(query: Record<string, string>) {
    const response = await history(request("/api/history", query));
    expect(response.status).toBe(200);
    return response.json();
  }

  it("exposes owned batch metadata without any GPU cost and filters actual project assets", async () => {
    const id = requests[1]!;
    const response = await detail(request("/api/history/" + id, { type: "image", view: "detail" }),
      { params: Promise.resolve({ historyId: id }) });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.batch).toEqual({ batchId, comboKey: "item-1", position: 1, total: 500, ordinal: 1 });
    expect(payload.gpuCost).toBeUndefined();
    const listed = await assets(request("/api/media-assets", { batchId, projectId: project, query: imageAsset }));
    expect(listed.status).toBe(200);
    expect((await listed.json()).items.map((item: { id: string }) => item.id)).toEqual([imageAsset]);
    expect((await (await assets(request("/api/media-assets", { batchId: videoBatch }))).json()).items)
      .toMatchObject([{ id: videoAsset, type: "video" }]);
    expect((await (await assets(request("/api/media-assets", { batchId: foreignBatch }))).json()).items).toEqual([]);
  });

  it("pages all 500 batch inputs by visibility and combines batch, prompt and type", async () => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await readHistory({ batchId, limit: "100", ...(cursor ? { cursor } : {}) });
      expect(page.total).toBe(499);
      ids.push(...page.items.map((row: { id: string }) => row.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(ids)).toEqual(new Set(requests.slice(1)));
    expect(ids).toHaveLength(499);
    expect((await readHistory({ batchId, hidden: "true" })).items).toMatchObject([{ id: hidden }]);
    expect((await readHistory({ batchId, prompt: "red cat" })).items).toMatchObject([{ id: requests[1], batch: { batchId } }]);
    expect((await readHistory({ batchId: foreignBatch })).items).toEqual([]);
    expect((await readHistory({ batchId, type: "video" })).items).toEqual([]);
  });

  it("groups before paginating and keeps standalone media separate", async () => {
    for (const sort of ["date_asc", "date_desc"]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await readHistory({ groupBatches: "true", sort, limit: "1", ...(cursor ? { cursor } : {}) });
        seen.push(...page.items.map((row: { id: string }) => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toHaveLength(4);
      expect(new Set(seen)).toEqual(new Set([single, audio, "batch:" + batchId, "batch:" + videoBatch]));
    }
    expect((await readHistory({ groupBatches: "true", prompt: "red cat" })).items)
      .toMatchObject([{ batchGroup: { id: batchId, matchingRuns: 1, total: 500 }, thumbnailUrl: "https://example.test/cat.png" }]);
    expect((await readHistory({ groupBatches: "true", prompt: "blue cat" })).items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: `batch:${batchId}`, thumbnailUrl: null })]));
    expect((await readHistory({ groupBatches: "true", hidden: "true" })).items)
      .toMatchObject([{ id: `batch:${batchId}`, thumbnailUrl: "https://example.test/hidden.png" }]);
    expect((await readHistory({ groupBatches: "true", type: "video" })).items)
      .toMatchObject([{ id: `batch:${videoBatch}`, thumbnailUrl: null }]);
  });
});
