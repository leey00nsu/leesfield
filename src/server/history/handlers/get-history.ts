import { toolHistoryParameters, toolTextHistorySelect, toolTextHistoryWhere, projectToolTextHistory } from "../editing-tool-history";
import { isToolOperation } from "@/shared/editing-tools/tool-operation-contract";
import { assistantHistorySelect, assistantHistoryWhere, projectAssistantHistory } from "../assistant-history";
import { getOwnedHistoryRecord } from "../history-record";
import type { ExternalHistorySelector } from "@/shared/api/platform-contract";
import { generationOutputUrl, generationOutputAssetSelect } from "../generation-output-availability";
import { imageUrlsFor, parseImageVariants } from "@/shared/media-assets/image-variants";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { readHistoryBatchPage, readHistoryBatchRefs } from "../history-batches";

import type { GenerationHistoryItem } from "@/entities/generation/model/types";
import { prisma } from "@/server/db/prisma";
import { compareHistory, cursorWhere, decodeHistoryCursor, encodeHistoryCursor, InvalidHistoryCursor } from "../lib/history-cursor";
import { readHistoryMetadata } from "../lib/history-metadata";
import {
  buildAudioWhere,
  buildImageWhere,
  buildVideoWhere,
  extractModel,
  extractReferenceText,
  parseHistoryQuery,
  toHistoryDurationMs,
  type HistoryQuery,
  type HistoryResponse,
} from "@/server/history/lib/history-query";

const emptyPage = Promise.resolve([[], 0] as const);

type GenerationInputAssetListRow = {
  requestId: string;
  generationType: "image" | "video" | "audio";
  assetId: string;
  sortOrder: number;
};

async function listGenerationInputAssets(
  ownerEmail: string,
  records: Array<{ requestId: string; generationType: "image" | "video" | "audio" }>,
) {
  if (records.length === 0 || !("generationInputAsset" in prisma)) return [] as GenerationInputAssetListRow[];
  return prisma.generationInputAsset.findMany({
    where: {
      ownerEmail,
      OR: records.map(({ requestId, generationType }) => ({ requestId, generationType })),
    },
    select: { requestId: true, generationType: true, assetId: true, sortOrder: true },
  }) as Promise<GenerationInputAssetListRow[]>;
}

function snapshotString(params: unknown, key: string) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const value = (params as Record<string, unknown>)[key];
  return typeof value === "string" && value ? value : null;
}

function previewHistoryValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[omitted]";
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.toLowerCase();
    if (["data:", "blob:", "http://", "https://", "/"].some((prefix) => normalized.startsWith(prefix))) {
      return "[file]";
    }
    return value.length > 2_000 ? `${value.slice(0, 2_000)}…` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => previewHistoryValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !/(?:api[_-]?key|authorization|password|secret|token|credential)/i.test(key))
        .slice(0, 50)
        .map(([key, entry]) => [key, previewHistoryValue(entry, depth + 1)]),
    );
  }
  return null;
}

function previewHistoryText(value: string | null | undefined) {
  if (!value) return value ?? null;
  return value.length > 4_000 ? `${value.slice(0, 4_000)}…` : value;
}

function inputAssetIds(
  params: unknown,
  persisted?: readonly { assetId: string; sortOrder: number }[],
  historyMetadata?: unknown,
) {
  const persistedIds = (persisted ?? [])
    .slice()
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((input) => input.assetId)
    .filter(Boolean);
  const metadataIds = readHistoryMetadata(historyMetadata).sourceAssetIds ?? [];
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return Array.from(new Set([...persistedIds, ...metadataIds]));
  }
  const values = (params as Record<string, unknown>).inputAssets;
  if (!Array.isArray(values)) {
    return Array.from(new Set([...persistedIds, ...metadataIds]));
  }
  return Array.from(new Set([
    ...persistedIds,
    ...metadataIds,
    ...values.flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const assetId = (value as Record<string, unknown>).assetId;
    return typeof assetId === "string" && assetId ? [assetId] : [];
    }),
  ]));
}

async function resolvedAsset(
  ownerEmail: string,
  assetId: string | null | undefined,
  fallbackUrl: string | null,
  currentAsset?: { status?: string; storageUrl?: string | null; legacyUrl?: string | null } | null,
) {
  return { assetId: assetId ?? null, url: generationOutputUrl({ assetId, url: fallbackUrl, asset: currentAsset }) };
}

function graphProvenance(record: {
  graphNodeId: string | null;
  graphNode: { graphId: string } | null;
  requestParams?: Prisma.JsonValue | null;
  historyMetadata?: Prisma.JsonValue | null;
}) {
  const metadata = readHistoryMetadata(record.historyMetadata);
  return {
    graphId: record.graphNode?.graphId ?? metadata.graphId ?? snapshotString(record.requestParams, "graphId"),
    graphNodeId: record.graphNodeId ?? metadata.graphNodeId ?? snapshotString(record.requestParams, "graphNodeId"),
  };
}

async function imageItem(ownerEmail: string, record: {
  requestId: string;
  status: string;
  prompt: string;
  requestParams?: Prisma.JsonValue | null;
  historyMetadata?: Prisma.JsonValue | null;
  modelKey?: string | null;
  graphNodeId: string | null;
  graphNode: { graphId: string } | null;
  progress: number;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt?: Date | null;
  images: Array<{ assetId: string | null; url: string; asset?: {imageVariants: unknown; status?: string; storageUrl?: string | null; legacyUrl?: string | null} | null }>;
  generationInputAssets?: Array<{ assetId: string; sortOrder: number }>;
}): Promise<GenerationHistoryItem> {
  const output = record.images[0];
  const asset = await resolvedAsset(ownerEmail, output?.assetId, output?.url ?? null, output?.asset);
  const completed = record.status === "completed";
  return {
    id: record.requestId,
    type: "image",
    origin: "generation",
    assetId: asset.assetId,
    ...graphProvenance(record),
    sourceAssetIds: inputAssetIds(record.requestParams, record.generationInputAssets, record.historyMetadata),
    operation: null,
    status: record.status as GenerationHistoryItem["status"],
    prompt: previewHistoryText(record.prompt) ?? "",
    model: record.modelKey ?? extractModel(record.requestParams),
    createdAt: record.createdAt.toISOString(),
    finishedAt: record.finishedAt?.toISOString() ?? null,
    updatedAt: record.updatedAt.toISOString(),
    durationMs: toHistoryDurationMs(record.createdAt, record.finishedAt, record.status),
    progress: record.progress,
    resultUrl: completed ? asset.url : null,
    imageVariants: completed && asset.url ? parseImageVariants(output?.asset?.imageVariants) : null,
    thumbnailUrl: completed && asset.url ? imageUrlsFor({url: asset.url, imageVariants: output?.asset?.imageVariants}, "list")[0] : null,
    inputImages: [],
    errorMessage: record.status === "failed" ? previewHistoryText(record.errorMessage) : null,
  };
}

async function videoItem(ownerEmail: string, record: {
  requestId: string;
  status: string;
  prompt: string;
  requestParams?: Prisma.JsonValue | null;
  historyMetadata?: Prisma.JsonValue | null;
  modelKey?: string | null;
  graphNodeId: string | null;
  graphNode: { graphId: string } | null;
  progress: number;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt?: Date | null;
  videos: Array<{ assetId: string | null; url: string; asset?: { status?: string; storageUrl?: string | null; legacyUrl?: string | null } | null }>;
  generationInputAssets?: Array<{ assetId: string; sortOrder: number }>;
}): Promise<GenerationHistoryItem> {
  const output = record.videos[0];
  const asset = await resolvedAsset(ownerEmail, output?.assetId, output?.url ?? null, output?.asset);
  const completed = record.status === "completed";
  return {
    id: record.requestId,
    type: "video",
    origin: "generation",
    assetId: asset.assetId,
    ...graphProvenance(record),
    sourceAssetIds: inputAssetIds(record.requestParams, record.generationInputAssets, record.historyMetadata),
    operation: null,
    status: record.status as GenerationHistoryItem["status"],
    prompt: previewHistoryText(record.prompt) ?? "",
    model: record.modelKey ?? extractModel(record.requestParams),
    createdAt: record.createdAt.toISOString(),
    finishedAt: record.finishedAt?.toISOString() ?? null,
    updatedAt: record.updatedAt.toISOString(),
    durationMs: toHistoryDurationMs(record.createdAt, record.finishedAt, record.status),
    progress: record.progress,
    resultUrl: completed ? asset.url : null,
    thumbnailUrl: null,
    inputImages: [],
    errorMessage: record.status === "failed" ? previewHistoryText(record.errorMessage) : null,
  };
}

async function audioItem(ownerEmail: string, record: {
  requestId: string;
  status: string;
  prompt: string;
  requestParams?: Prisma.JsonValue | null;
  historyMetadata?: Prisma.JsonValue | null;
  modelKey?: string | null;
  graphNodeId: string | null;
  graphNode: { graphId: string } | null;
  progress: number;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt?: Date | null;
  audios: Array<{ assetId: string | null; url: string; asset?: { status?: string; storageUrl?: string | null; legacyUrl?: string | null } | null }>;
  generationInputAssets?: Array<{ assetId: string; sortOrder: number }>;
}): Promise<GenerationHistoryItem> {
  const output = record.audios[0];
  const asset = await resolvedAsset(ownerEmail, output?.assetId, output?.url ?? null, output?.asset);
  const completed = record.status === "completed";
  return {
    id: record.requestId,
    type: "audio",
    origin: "generation",
    assetId: asset.assetId,
    ...graphProvenance(record),
    sourceAssetIds: inputAssetIds(record.requestParams, record.generationInputAssets, record.historyMetadata),
    operation: null,
    status: record.status as GenerationHistoryItem["status"],
    prompt: previewHistoryText(record.prompt) ?? "",
    model: record.modelKey ?? extractModel(record.requestParams),
    createdAt: record.createdAt.toISOString(),
    finishedAt: record.finishedAt?.toISOString() ?? null,
    updatedAt: record.updatedAt.toISOString(),
    durationMs: toHistoryDurationMs(record.createdAt, record.finishedAt, record.status),
    progress: record.progress,
    resultUrl: completed ? asset.url : null,
    thumbnailUrl: null,
    inputImages: [],
    inputAudios: [],
    referenceText: readHistoryMetadata(record.historyMetadata).referenceText ?? extractReferenceText(record.requestParams),
    errorMessage: record.status === "failed" ? previewHistoryText(record.errorMessage) : null,
  };
}

function operationWhere(query: HistoryQuery, ownerEmail: string): Prisma.MediaOperationWhereInput {
  return {
    ownerEmail,
    hiddenAt: query.hidden ? { not: null } : null,
    ...(query.model || query.prompt ? {id:{in:[] as string[]}} : {}),
    status: "completed",
    outputs: {
      some: {
        NOT: { operationOutputBindings: { some: { portId: "tool_mask" } } },
        ...(query.type === "all" ? {} : { type: query.type as "image"|"video"|"audio" }),
      },
    },
    ...(query.query ? { type: { contains: query.query, mode: "insensitive" } } : {}),
  };
}

export async function getHistory(
  searchParams: URLSearchParams,
  ownerEmail: string,
  options: {includeAssistant?:boolean; includeTools?:boolean; includeBatches?:boolean} = {},
): Promise<HistoryResponse> {
  const query = parseHistoryQuery(searchParams);
  const includeAssistant=options.includeAssistant===true;
  const mediaType=query.type==="assistant"||query.type==="text"?null:query.type;
  const status = searchParams.get("status") ?? "all";
  const validStatus = ["pending", "processing", "uploading", "completed", "failed", "cancelled"].includes(status) ? status : "all";
  const requestedBatch = options.includeBatches ? searchParams.get("batchId") : null;
  if (requestedBatch !== null && !z.uuid().safeParse(requestedBatch).success) throw new InvalidHistoryCursor("INVALID_BATCH_ID");
  const batchId = requestedBatch?.toLowerCase();
  const group = options.includeBatches === true && !batchId && searchParams.get("groupBatches") === "true";
  const scope = JSON.stringify([query.type, query.query, query.sort, validStatus, query.hidden ?? false, ...(includeAssistant?["assistant-enabled"]:[]), ...(query.model || query.prompt ? [query.model ?? "", query.prompt ?? ""] : []), ...(batchId || group ? [ownerEmail, batchId ?? "", group] : [])]);
  const cursor = decodeHistoryCursor(searchParams.get("cursor"), scope);
  const pageOffset = cursor ? 0 : query.offset;
  const take = query.limit + pageOffset + 1;
  const filter = { hiddenAt: query.hidden ? { not: null } : null, ...(validStatus === "all" ? {} : { status: validStatus as GenerationHistoryItem["status"] }) };
  const asc = query.sort === "date_asc";
  const orderBy = { createdAt: query.sort === "date_asc" ? "asc" : "desc" } as const;
  const graphNode = { select: { graphId: true } } as const;
  const batchPage = batchId || group ? await readHistoryBatchPage(ownerEmail, query, validStatus, cursor, take, { batchId, group }) : null;

  const imagePromise = query.type === "all" || query.type === "image"
    ? Promise.all([
        prisma.imageGeneration.findMany({
          where: { ownerEmail, ...filter, AND: [buildImageWhere(query), cursorWhere(cursor, 0, "requestId", asc)],
            ...(batchPage ? { requestId: { in: batchPage.recordIds.image } } : {}) }, orderBy: [orderBy, { requestId: asc ? "asc" : "desc" }], take,
          select: {
            requestId: true, status: true, prompt: true, modelKey: true, historyMetadata: true,
            graphNodeId: true, graphNode, finishedAt: true, progress: true, errorMessage: true,
            createdAt: true, updatedAt: true,
            images: { orderBy: { createdAt: "asc" }, take: 1, select: { assetId: true, url: true, asset: { select: generationOutputAssetSelect } } },
          },
        }),
        query.includeTotal && !batchPage
          ? prisma.imageGeneration.count({ where: { ownerEmail, ...filter, ...buildImageWhere(query) } })
          : Promise.resolve(0),
      ])
    : emptyPage;
  const videoPromise = query.type === "all" || query.type === "video"
    ? Promise.all([
        prisma.videoGeneration.findMany({
          where: { ownerEmail, ...filter, AND: [buildVideoWhere(query), cursorWhere(cursor, 1, "requestId", asc)],
            ...(batchPage ? { requestId: { in: batchPage.recordIds.video } } : {}) }, orderBy: [orderBy, { requestId: asc ? "asc" : "desc" }], take,
          select: {
            requestId: true, status: true, prompt: true, modelKey: true, historyMetadata: true,
            graphNodeId: true, graphNode, finishedAt: true, progress: true, errorMessage: true,
            createdAt: true, updatedAt: true,
            videos: { orderBy: { createdAt: "asc" }, take: 1, select: { assetId: true, url: true, asset: { select: generationOutputAssetSelect } } },
          },
        }),
        query.includeTotal && !batchPage
          ? prisma.videoGeneration.count({ where: { ownerEmail, ...filter, ...buildVideoWhere(query) } })
          : Promise.resolve(0),
      ])
    : emptyPage;
  const audioPromise = query.type === "all" || query.type === "audio"
    ? Promise.all([
        prisma.audioGeneration.findMany({
          where: { ownerEmail, ...filter, AND: [buildAudioWhere(query), cursorWhere(cursor, 2, "requestId", asc)],
            ...(batchPage ? { requestId: { in: batchPage.recordIds.audio } } : {}) }, orderBy: [orderBy, { requestId: asc ? "asc" : "desc" }], take,
          select: {
            requestId: true, status: true, prompt: true, modelKey: true, historyMetadata: true,
            graphNodeId: true, graphNode, finishedAt: true, progress: true, errorMessage: true,
            createdAt: true, updatedAt: true,
            audios: { orderBy: { createdAt: "asc" }, take: 1, select: { assetId: true, url: true, asset: { select: generationOutputAssetSelect } } },
          },
        }),
        query.includeTotal && !batchPage
          ? prisma.audioGeneration.count({ where: { ownerEmail, ...filter, ...buildAudioWhere(query) } })
          : Promise.resolve(0),
      ])
    : emptyPage;
  const editWhere = { ...operationWhere(query, ownerEmail), ...(validStatus !== "all" && validStatus !== "completed" ? { id: { in: [] as string[] } } : {}) };
  const operationPromise = mediaType===null||batchId?emptyPage:Promise.all([
    prisma.mediaOperation.findMany({
      where: { ...editWhere, AND: [cursorWhere(cursor, 3, "id", asc)] }, orderBy: [orderBy, { id: asc ? "asc" : "desc" }], take,
      select: {
        id: true, graphId: true, graphNodeId: true, type: true, configVersion: true,
        parameters: true, progress: true, createdAt: true, updatedAt: true, finishedAt: true,
        inputs: { orderBy: [{ portId: "asc" }, { sortOrder: "asc" }], select: { assetId: true } },
        outputs: {
          where: { NOT: { operationOutputBindings: { some: { portId: "tool_mask" } } }, ...(query.type === "all" ? {} : { type: query.type as "image"|"video"|"audio" }) },
          orderBy: { createdAt: "asc" }, take: 1,
          select: { id: true, status: true, type: true, storageUrl: true, legacyUrl: true, imageVariants: true },
        },
      },
    }),
    query.includeTotal
      ? prisma.mediaOperation.count({ where: editWhere })
      : Promise.resolve(0),
  ]);

  const textWhere = { ...toolTextHistoryWhere(query, ownerEmail), ...(validStatus === "all" ? {} : { status: validStatus as Prisma.MediaOperationWhereInput["status"] }) };
  const textPromise = !batchId && options.includeTools && (query.type === "all" || query.type === "text") ? Promise.all([
    prisma.mediaOperation.findMany({ where: { ...textWhere, AND: [cursorWhere(cursor, 3, "id", asc)] }, orderBy: [orderBy, { id: asc ? "asc" : "desc" }], take, select: toolTextHistorySelect }),
    query.includeTotal ? prisma.mediaOperation.count({ where: textWhere }) : Promise.resolve(0),
  ]) : emptyPage;
  const [texts, textTotal] = await textPromise;
  const assistantWhere={...assistantHistoryWhere(query,ownerEmail),...(validStatus==="all"?{}:{status:validStatus as Prisma.AssistantExecutionWhereInput["status"]})};
  const assistantPromise=!batchId&&includeAssistant&&(query.type==="all"||query.type==="assistant")&&!query.hidden&&validStatus!=="uploading"?Promise.all([
    prisma.assistantExecution.findMany({where:{...assistantWhere,AND:[cursorWhere(cursor,4,"id",asc)]},orderBy:[orderBy,{id:asc?"asc":"desc"}],take,select:assistantHistorySelect}),
    query.includeTotal?prisma.assistantExecution.count({where:assistantWhere}):Promise.resolve(0),
  ]):emptyPage;
  const [[images, imageTotal], [videos, videoTotal], [audios, audioTotal], [operations, operationTotal], [assistants,assistantTotal]] =
    await Promise.all([imagePromise, videoPromise, audioPromise, operationPromise,assistantPromise]);
  const inputAssets = await listGenerationInputAssets(ownerEmail, [
    ...images.map((record) => ({ requestId: record.requestId, generationType: "image" as const })),
    ...videos.map((record) => ({ requestId: record.requestId, generationType: "video" as const })),
    ...audios.map((record) => ({ requestId: record.requestId, generationType: "audio" as const })),
  ]);
  const inputAssetsByRequest = new Map<string, Array<{ assetId: string; sortOrder: number }>>();
  for (const input of inputAssets) {
    const key = `${input.generationType}:${input.requestId}`;
    const values = inputAssetsByRequest.get(key) ?? [];
    values.push({ assetId: input.assetId, sortOrder: input.sortOrder });
    inputAssetsByRequest.set(key, values);
  }
  const operationItems = await Promise.all(operations.flatMap((operation) => {
    const output = operation.outputs[0];
    if (!output) return [];
    return [resolvedAsset(ownerEmail, output.id, output.storageUrl ?? output.legacyUrl, output).then((asset): GenerationHistoryItem => ({
      id: operation.id,
      type: output.type,
      origin: "edit",
      assetId: asset.assetId,
      graphId: operation.graphId,
      graphNodeId: operation.graphNodeId,
      sourceAssetIds: operation.inputs.map((input) => input.assetId),
      operation: {
        id: operation.id,
        type: operation.type,
        configVersion: operation.configVersion,
    parameters: isToolOperation(operation.type) ? toolHistoryParameters(operation.parameters) : previewHistoryValue(operation.parameters),
      },
      status: "completed",
      prompt: "",
      model: null,
      createdAt: operation.createdAt.toISOString(),
      finishedAt: operation.finishedAt?.toISOString() ?? null,
      updatedAt: operation.updatedAt.toISOString(),
      durationMs: toHistoryDurationMs(operation.createdAt, operation.finishedAt, "completed"),
      progress: operation.progress,
      resultUrl: asset.url,
      imageVariants: asset.url && output.type === "image" ? parseImageVariants(output.imageVariants) : null,
      thumbnailUrl: output.type === "image" && asset.url ? imageUrlsFor({url: asset.url, imageVariants: output.imageVariants}, "list")[0] : null,
      inputImages: [],
      inputAudios: [],
      errorMessage: null,
    }))];
  }));
  const items = [
    ...(await Promise.all(images.map((record) => imageItem(ownerEmail, {
      ...record,
      generationInputAssets: inputAssetsByRequest.get(`image:${record.requestId}`),
    })))),
    ...(await Promise.all(videos.map((record) => videoItem(ownerEmail, {
      ...record,
      generationInputAssets: inputAssetsByRequest.get(`video:${record.requestId}`),
    })))),
    ...(await Promise.all(audios.map((record) => audioItem(ownerEmail, {
      ...record,
      generationInputAssets: inputAssetsByRequest.get(`audio:${record.requestId}`),
    })))),
    ...operationItems,
    ...assistants.map(row=>projectAssistantHistory(row)),
    ...texts.map(row => projectToolTextHistory(row)),
    ...(batchPage?.groups ?? []),
  ].sort((a, b) => compareHistory(a, b, asc));
  const page = items.slice(pageOffset, pageOffset + query.limit);
  if (options.includeBatches) {
    const refs = await readHistoryBatchRefs(ownerEmail, page.flatMap(item =>
      !item.batchGroup && item.origin !== "edit" && item.type !== "assistant" && item.type !== "text"
        ? [{ id: item.id, type: item.type }] : []));
    for (const item of page) {
      const batch = refs.get(item.type + ":" + item.id);
      if (batch) item.batch = batch;
    }
  }

  return {
    items: page,
    nextCursor: items.length > pageOffset + query.limit && page.length ? encodeHistoryCursor(page[page.length - 1], scope) : null,
    total: query.includeTotal
      ? (batchPage?.total ?? imageTotal + videoTotal + audioTotal) + operationTotal + assistantTotal + textTotal
      : null,
    limit: query.limit,
    offset: pageOffset,
  };
}

/** Owner-scoped deep-link projection, including hidden and unavailable results. */
export async function getHistoryRecordItem(owner: string, id: string, selector: ExternalHistorySelector): Promise<GenerationHistoryItem | null> {
  const result = await getOwnedHistoryRecord(owner, id, selector);
  const record = result.record;
  if (!record) return null;
  let item: GenerationHistoryItem;
  if ("images" in record) item = await imageItem(owner, { ...record, graphNode: null });
  else if ("videos" in record) item = await videoItem(owner, { ...record, graphNode: null });
  else if ("audios" in record) item = await audioItem(owner, { ...record, graphNode: null });
  else {
    const output = record.outputs[0]; if (!output) return null;
    item = { id: record.id, type: output.type, origin: "edit", assetId: output.id, graphId: record.graphId,
      graphNodeId: record.graphNodeId, sourceAssetIds: record.inputs.map(input => input.assetId),
      operation: { id: record.id, type: record.type, configVersion: record.configVersion, parameters: isToolOperation(record.type) ? toolHistoryParameters(record.parameters) : previewHistoryValue(record.parameters) },
      status: record.status, prompt: "", model: null, createdAt: record.createdAt.toISOString(),
    finishedAt: record.finishedAt?.toISOString() ?? null, updatedAt: record.updatedAt.toISOString(),
      progress: record.progress, resultUrl: result.url, thumbnailUrl: output.type === "image" ? result.url : null, errorMessage: previewHistoryText(record.errorMessage) };
  }
  return { ...item, hidden: !!record.hiddenAt };
}
