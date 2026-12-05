// @vitest-environment node
import { randomUUID } from "node:crypto";
import { GET as readHistory } from "@/app/api/history/[historyId]/route";
import { GET as readPublicHistory } from "@/app/api/external/history/[historyId]/route";
import { hashApiKey } from "@/server/api-key/lib/api-key-service";
import { prisma } from "@/server/db/prisma";
import { postgresIntegrationEnabled } from "@/test-utils/postgres-integration";
import { publishPendingModalGpuCosts, recordModalGpuCosts } from "./gpu-cost-log";

const session = vi.hoisted(() => vi.fn());
vi.mock("@/server/auth/session", () => ({ getSession: session }));
vi.mock("@/server/rate-limit/enforce", () => ({ enforceRateLimit: async () => null }));

describe.skipIf(!postgresIntegrationEnabled)("Modal GPU cost publication", () => {
  it("deduplicates repeated observations, publishes zero and unknown distinctly, and retains a late estimate", async () => {
    const batchId = randomUUID();
    const origin = "https://fixture.modal.run";
    const jobId = "job-" + randomUUID();
    const requestId = randomUUID();
    const job = { requestId, jobId, workflowId: "krea2-t2i", status: "cancelled", usage: null };
    const item = {
      requestId: randomUUID(), batchId, modalBatchId: "batch-" + randomUUID(), modalItemId: randomUUID(),
      comboKey: "first-combo", workflowId: "z-image-turbo-t2i", status: "failed",
      usage: { gpu_type: null, gpu_count: 0, gpu_execution_seconds: null, prompt: "hidden-prompt" },
    };
    const filters = { OR: [{ payload: { path: ["requestId"], equals: requestId } },
      { payload: { path: ["batchId"], equals: batchId } }] };
    try {
      await Promise.all([
        recordModalGpuCosts(origin, [job, item]),
        recordModalGpuCosts(origin, [job, item]),
      ]);
      const known = { ...job, usage: { gpu_type: "L40S", gpu_count: 2, gpu_execution_seconds: 3.42 } };
      await Promise.all([recordModalGpuCosts(origin, [known]), recordModalGpuCosts(origin, [known])]);
      const pending = await prisma.modalGpuCostEvent.findMany({ where: filters });
      expect(pending).toHaveLength(3);
      expect(pending.every(event => event.publishedAt === null)).toBe(true);
      const ownKeys = pending.map(event => event.id.split(":")[0]);
      const logs = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await publishPendingModalGpuCosts();
        const ownLogs = logs.mock.calls.map(([message]) => JSON.parse(String(message)))
          .filter(line => line.event === "modal.gpu_cost" && ownKeys.includes(line.gpuCostKey));
        expect(ownLogs).toHaveLength(3);
        const jobLogs = ownLogs.filter(line => line.modalJobId === jobId);
        expect(jobLogs).toHaveLength(2);
        expect(new Set(jobLogs.map(line => line.gpuCostKey)).size).toBe(1);
        expect(jobLogs.find(line => line.gpuCostStatus === "usage_unknown")?.gpuCostUsd).toBeNull();
        expect(jobLogs.find(line => line.gpuCostStatus === "estimated")?.gpuCostUsd).toBeCloseTo(0.00378252, 12);
        expect(ownLogs.find(line => line.modalItemId === item.modalItemId)).toMatchObject({
          comboKey: "first-combo", gpuCostStatus: "no_gpu", gpuCostUsd: 0, remoteStatus: "failed",
        });
        expect(JSON.stringify(ownLogs)).not.toContain("hidden-prompt");
        expect(await prisma.modalGpuCostEvent.count({ where: { ...filters, publishedAt: { not: null } } })).toBe(3);
      } finally {
        logs.mockRestore();
      }
    } finally {
      await prisma.modalGpuCostEvent.deleteMany({ where: filters });
    }
  });

  it("exposes the matching Modal job only in the signed-in owner's generation detail", async () => {
    const ownerEmail = "gpu-history-" + randomUUID() + "@example.com";
    const token = "lf_live_" + randomUUID();
    const modelKey = "modal-krea2-t2i";
    const ids = Array.from({ length: 4 }, () => randomUUID());
    const [requestId, pendingId, cpuId, otherProviderId] = ids as [string, string, string, string];
    const jobId = "job-" + randomUUID(), cpuJobId = "job-" + randomUUID();
    const snapshot = { executionModel: { key: modelKey, type: "image", provider: "modal_comfyui" } };
    const record = { ownerEmail, modelKey, prompt: "", status: "completed" as const, progress: 100 };
    const where = { OR: ids.map(requestId => ({ payload: { path: ["requestId"], equals: requestId } })) };
    const internal = (id: string) => readHistory(new Request(`http://localhost/api/history/${id}?type=image&view=detail`),
      { params: Promise.resolve({ historyId: id }) });
    const details = async (id: string) => {
      const response = await internal(id);
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      await prisma.imageGeneration.createMany({ data: [
        { ...record, requestId },
        { ...record, requestId: pendingId, status: "processing", progress: 0, requestParams: snapshot },
        { ...record, requestId: cpuId },
        { ...record, requestId: otherProviderId, modelKey: "hf-other" },
      ] });
      await prisma.modalComfyJob.createMany({ data: [
        { requestId, jobId, fingerprint: "fixture", submission: { execution: { config: { workflow: { category: "image" } } } } },
        { requestId: cpuId, jobId: cpuJobId, fingerprint: "fixture", submission: { execution: { config: { workflow: { category: "image" } } } } },
      ] });
      await prisma.apiKey.create({ data: { ownerEmail, label: "History fixture", maskedKey: "lf_live_***", keyHash: hashApiKey(token),
        permissions: ["access:custom", "history:read"] } });
      const run = { requestId, jobId, workflowId: "krea2-t2i", modelKey, status: "completed" };
      await recordModalGpuCosts("https://fixture.modal.run", [
        { ...run, usage: null },
        { ...run, jobId: "other-" + randomUUID(), usage: { gpu_type: "L40S", gpu_count: 1, gpu_execution_seconds: 980 } },
        { ...run, requestId: cpuId, jobId: cpuJobId, usage: { gpu_count: 0 } },
      ]);
      session.mockResolvedValue({ isLoggedIn: true, adminEmail: ownerEmail });
      expect((await details(requestId)).gpuCost).toMatchObject({ status: "unknown", usd: null, modalJobId: jobId });
      expect((await details(pendingId)).gpuCost).toMatchObject({ status: "pending", usd: null });
      expect((await details(cpuId)).gpuCost).toMatchObject({ status: "no_gpu", gpuCount: 0, usd: 0 });
      expect(await details(otherProviderId)).not.toHaveProperty("gpuCost");

      await recordModalGpuCosts("https://fixture.modal.run", [
        { ...run, usage: { gpu_type: "L40S", gpu_count: 1, gpu_execution_seconds: 18.64 } },
      ]);
      expect((await details(requestId)).gpuCost).toMatchObject({
        status: "estimated", usd: 0.01030792, gpuType: "L40S", rateUsdPerSecond: 0.000553, modalJobId: jobId,
      });
      const external = await readPublicHistory(new Request(`http://localhost/api/external/history/${requestId}?type=image`,
        { headers: { "X-API-Key": token } }), { params: Promise.resolve({ historyId: requestId }) });
      expect(external.status).toBe(200);
      expect(await external.json()).not.toHaveProperty("gpuCost");
      session.mockResolvedValue({ isLoggedIn: true, adminEmail: "other@example.com" });
      expect((await internal(requestId)).status).toBe(404);
    } finally {
      await prisma.modalGpuCostEvent.deleteMany({ where });
      await prisma.modalComfyJob.deleteMany({ where: { requestId: { in: ids } } });
      await prisma.imageGeneration.deleteMany({ where: { ownerEmail } });
      await prisma.apiKey.deleteMany({ where: { ownerEmail } });
    }
  });
});
