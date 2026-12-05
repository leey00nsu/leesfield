import { setTimeout } from "node:timers/promises";
import { gradioInputValues } from "@/shared/model-catalog/gradio-contract";
import { hasPlatformPermission, parseApiKeyPermissions } from "@/shared/api/platform-permissions";
import { modalBatchWorkflow, modalConfigSchema, modalExecutionLimits, modalInputContract, type ModalConfig } from "@/shared/model-catalog/modal-comfyui-contract";
import { prisma } from "@/server/db/prisma";
import { buildImagePayload, getImageRuntimeState } from "@/server/generation-worker/generation-payload";
import type { QueueFailure } from "@/server/job-queue/contracts";
import type { QueueExecutionContext } from "@/server/job-queue/job-queue-handler";
import { requireQueueLeaseTx } from "@/server/job-queue/job-queue-lease";
import { queueDatabaseNow, withQueueTransaction, type QueueTransaction } from "@/server/job-queue/job-queue-transaction";
import { markQueueWorkTx } from "@/server/job-queue/job-queue-wakeup";
import { requireOwnedAssetProjects } from "@/server/media-assets/asset-project-placement";
import { AssetOrganizationNotFoundError } from "@/server/media-assets/media-asset-errors";
import { createModalBatchClient } from "@/server/modal-comfyui/batch-client";
import { recordModalGpuCosts } from "@/server/modal-comfyui/gpu-cost-log";
import { modalBatchConnection, recordModalBatchRateLimit, waitForModalBatchRateLimit } from "@/server/modal-comfyui/batch-throttle";
import { createModalClient, ModalApiError } from "@/server/modal-comfyui/client";
import { modalInputUploadBudget } from "@/server/modal-comfyui/input-upload-policy";
import { prepareModalWorkflowInputs } from "@/server/modal-comfyui/workflow-inputs";

type BatchResponse = Awaited<ReturnType<ReturnType<typeof createModalBatchClient>["status"]>>;
const include = {
  batch: { select: { modalConfig: true, modelKey: true, projectIds: true, ownerEmail: true, apiKeyId: true } },
  imageBatch: { include: { generations: { orderBy: { batchIndex: "asc" as const } } } },
  attempts: { select: { id: true, requestId: true, state: true, modalDownloadPath: true } },
} as const;

function getDispatch(id: string) {
  return prisma.modalImageBatchDispatch.findUniqueOrThrow({ where: { id }, include });
}

export class ModalImageBatchFailure extends Error {
  constructor(readonly failure: QueueFailure) { super(failure.code); }
}

function fail(code: string, executionStopped: boolean): never {
  throw new ModalImageBatchFailure({
    code, phase: "modal.batch", executionStopped, disposition: executionStopped ? "terminal" : "reconciliation",
  });
}

async function buildBody(config: ModalConfig, dispatch: Awaited<ReturnType<typeof getDispatch>>, context: QueueExecutionContext, principalHash: string) {
  const workflow = modalBatchWorkflow(config.workflow);
  const contract = modalInputContract(workflow);
  const wireConfig = { ...config, workflow };
  const runtime = await getImageRuntimeState();
  if (!runtime) fail("MODEL_NOT_FOUND", true);
  const limits = modalExecutionLimits(config);
  const client = createModalClient(config.timeout_ms, {
    ...limits, max_input_bytes: modalInputUploadBudget(config),
  }, context.signal);
  const items = [];
  for (const generation of dispatch.imageBatch.generations) {
    const payload = await buildImagePayload(generation, runtime);
    const values = gradioInputValues(contract, payload);
    const wire = await prepareModalWorkflowInputs(wireConfig, contract, values, async (source, media, field, index) => {
      while (true) {
        await waitForModalBatchRateLimit(principalHash, context.signal);
        await context.assertOwned();
        try {
          return await client.upload(source, media, `leesfield-${generation.requestId}-${field}-${index}`);
        } catch (error) {
          if (!await recordModalBatchRateLimit(principalHash, error)) throw error;
        }
      }
    });
    items.push({ item_id: generation.requestId, ...wire });
  }
  const body = JSON.stringify({ workflow_version: config.workflow.version, items });
  if (Buffer.byteLength(body) > 2 * 1024 * 1024) fail("MODAL_BATCH_BODY_TOO_LARGE", true);
  return body;
}

async function persistResponse(dispatchId: string, response: BatchResponse, context: QueueExecutionContext) {
  return withQueueTransaction(async tx => {
    const { now } = await requireQueueLeaseTx(tx, context.lease);
    const dispatch = await tx.modalImageBatchDispatch.findUniqueOrThrow({
      where: { id: dispatchId }, include: { attempts: { include: { item: { select: { comboKey: true } } } } },
    });
    if (dispatch.remoteVersion && dispatch.remoteVersion !== response.workflow_version) fail("MODAL_BATCH_VERSION_MISMATCH", false);
    const attempts = new Map(dispatch.attempts.map(attempt => [attempt.requestId, attempt]));
    if (attempts.size !== response.items.length || response.items.some(item => !attempts.has(item.item_id)))
      fail("MODAL_BATCH_ITEM_MISMATCH", false);

    const unknown = response.items.some(item => item.status === "failed" && item.error?.code === "batch_execution_expired");
    const terminal = !unknown && ["completed", "partial", "failed"].includes(response.status);
    await tx.modalImageBatchDispatch.update({ where: { id: dispatchId }, data: {
      remoteId: response.batch_id, statusPath: response.status_path, remoteVersion: response.workflow_version,
    } });
    await tx.queueAttempt.update({ where: { id: context.lease.attemptId }, data: { remoteEvidenceRef: "modal-batch:" + dispatchId } });
    const failedRequestIds: string[] = [];
    for (const item of response.items) {
      const attempt = attempts.get(item.item_id)!;
      if (item.status === "completed" && !attempt.modalDownloadPath && attempt.state !== "failed") {
        const asset = item.assets!.find(asset => asset.output_name === "image" && asset.role === "result")!;
        await tx.externalImageBatchAttempt.update({ where: { id: attempt.id }, data: {
          modalAssetId: asset.asset_id, modalDownloadPath: asset.download_path,
          modalAssetMimeType: asset.content_type, modalCollectAt: now,
        } });
        markQueueWorkTx(tx);
      } else if (item.status === "failed" && attempt.state !== "failed" && !attempt.modalDownloadPath) {
        const expired = item.error?.code === "batch_execution_expired";
        await tx.externalImageBatchAttempt.update({ where: { id: attempt.id }, data: {
          state: "failed", errorCode: expired ? "QUEUE_REMOTE_STOP_NOT_CONFIRMED" : "MODAL_BATCH_ITEM_FAILED",
          modalRetryable: !expired && (item.error?.retryable ?? true),
        } });
        if (!expired) failedRequestIds.push(item.item_id);
      }
    }
    if (failedRequestIds.length) await tx.imageGeneration.updateMany({
      where: { requestId: { in: failedRequestIds }, status: { in: ["pending", "processing"] } },
      data: { status: "failed", errorMessage: "MODAL_BATCH_ITEM_FAILED", finishedAt: now },
    });
    if (response.status === "in_progress") await tx.imageGeneration.updateMany({
      where: { batchId: dispatchId, status: "pending" }, data: { status: "processing" },
    });
    const costItems = response.items.flatMap(item => item.status === "pending" ? [] : [{
      requestId: item.item_id, status: item.status, usage: item.usage, comboKey: attempts.get(item.item_id)!.item.comboKey,
    }]);
    return { terminal, unknown, costItems };
  }, { timeout: 20_000 });
}

export async function executeModalImageBatch(dispatchId: string, context: QueueExecutionContext) {
  let dispatch = await getDispatch(dispatchId);
  if (dispatch.endedAt) {
    if (dispatch.attempts.every(attempt => attempt.state === "failed" && !attempt.modalDownloadPath)) fail("MODAL_BATCH_FAILED", true);
    return;
  }
  const config = modalConfigSchema.parse(dispatch.batch.modalConfig);
  const batchPath = config.workflow.batch?.path;
  if (!batchPath) fail("MODAL_BATCH_NOT_CONFIGURED", !dispatch.firstPostAt);
  const connection = modalBatchConnection();
  if (!dispatch.body) {
    let body;
    try {
      body = await buildBody(config, dispatch, context, connection.principalHash);
    } catch (error) {
      if (context.signal.aborted) throw error;
      fail(error instanceof ModalApiError ? error.code : "MODAL_BATCH_INPUT_UNAVAILABLE", true);
    }
    await withQueueTransaction(async tx => {
      await requireQueueLeaseTx(tx, context.lease);
      await tx.modalImageBatchDispatch.update({ where: { id: dispatchId }, data: { body, ...connection } });
    });
    dispatch = await getDispatch(dispatchId);
  }
  if (dispatch.origin !== connection.origin || dispatch.principalHash !== connection.principalHash)
    fail("MODAL_BATCH_CONNECTION_CHANGED", !dispatch.firstPostAt);

  let { remoteId, statusPath, firstPostAt } = dispatch;
  const observedCosts = new Set<string>();
  let failures = 0;
  while (true) {
    await waitForModalBatchRateLimit(connection.principalHash, context.signal);
    await context.assertOwned();
    const client = createModalBatchClient(modalExecutionLimits(config), context.signal);
    try {
      let response;
      if (remoteId && statusPath) {
        response = await client.status(config.workflow_id, remoteId, statusPath);
      } else {
        if (firstPostAt && Date.now() - firstPostAt.getTime() >= config.timeout_ms)
          fail("MODAL_BATCH_RECEIPT_UNKNOWN", false);
        firstPostAt ??= await withQueueTransaction(async tx => {
          const { now } = await requireQueueLeaseTx(tx, context.lease);
          const key = await tx.apiKey.findFirst({
            where: { id: dispatch.batch.apiKeyId, ownerEmail: dispatch.batch.ownerEmail, status: "active" },
            select: { permissions: true },
          });
          const permissions = parseApiKeyPermissions(key?.permissions);
          if (!key || !hasPlatformPermission(permissions, "generations:create")) fail("IMAGE_BATCH_API_KEY_UNAVAILABLE", true);
          if (dispatch.batch.projectIds.length && !hasPlatformPermission(permissions, "assets:update"))
            fail("PLATFORM_PERMISSION_REQUIRED", true);
          try {
            await requireOwnedAssetProjects(tx, dispatch.batch.ownerEmail, dispatch.batch.projectIds);
          } catch (error) {
            if (error instanceof AssetOrganizationNotFoundError) fail("ASSET_ORGANIZATION_NOT_FOUND", true);
            throw error;
          }
          await tx.modalImageBatchDispatch.update({ where: { id: dispatchId }, data: { firstPostAt: now } });
          return now;
        });
        response = await client.submit(config.workflow_id, batchPath, dispatch.idempotencyKey, dispatch.body!);
      }
      const { terminal, unknown, costItems } = await persistResponse(dispatchId, response, context);
      await recordModalGpuCosts(connection.origin, costItems.map(item => ({
        ...item, batchId: dispatch.batchId, modalBatchId: response.batch_id, modalItemId: item.requestId,
        workflowId: config.workflow_id, modelKey: dispatch.batch.modelKey,
      })), observedCosts);
      remoteId = response.batch_id;
      statusPath = response.status_path;
      failures = 0;
      if (unknown) fail("QUEUE_REMOTE_STOP_NOT_CONFIRMED", false);
      if (terminal) {
        // Record the observation before closing the dispatch so a worker loss
        // during the cost write leaves the terminal response replayable.
        await withQueueTransaction(async tx => {
          const { now } = await requireQueueLeaseTx(tx, context.lease);
          await tx.modalImageBatchDispatch.update({ where: { id: dispatchId }, data: { endedAt: now } });
        });
        if (response.status === "failed") fail("MODAL_BATCH_FAILED", true);
        return;
      }
    } catch (error) {
      if (context.signal.aborted) throw error;
      if (await recordModalBatchRateLimit(connection.principalHash, error)) continue;
      if (!(error instanceof ModalApiError)) throw error;
      if (!remoteId && ["MODAL_HTTP_400", "MODAL_HTTP_413", "MODAL_HTTP_422"].includes(error.code)) fail(error.code, true);
      if (!error.retryable && error.code !== "MODAL_HTTP_408") fail(error.code, false);
      failures = Math.min(failures + 1, 5);
      await setTimeout(Math.min(30_000, 1_000 * 2 ** failures), undefined, { signal: context.signal });
      continue;
    }
    await setTimeout(4_000, undefined, { signal: context.signal });
  }
}

export async function failModalImageBatchTx(tx: QueueTransaction, id: string, failure: QueueFailure) {
  if (!failure.executionStopped) return;
  const dispatch = await tx.modalImageBatchDispatch.findUnique({ where: { id }, select: { endedAt: true } });
  if (!dispatch || dispatch.endedAt) return;
  const now = await queueDatabaseNow(tx);
  await tx.modalImageBatchDispatch.update({ where: { id }, data: { endedAt: now } });
  await tx.externalImageBatchAttempt.updateMany({
    where: { modalDispatchId: id, state: "submitted", modalDownloadPath: null },
    data: { state: "failed", errorCode: failure.code, modalRetryable: true },
  });
  await tx.imageGeneration.updateMany({
    where: { batchId: id, status: { in: ["pending", "processing"] } },
    data: { status: "failed", errorMessage: failure.code, finishedAt: now },
  });
}
