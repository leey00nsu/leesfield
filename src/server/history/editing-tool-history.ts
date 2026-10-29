import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { GenerationHistoryItem } from "@/entities/generation/model/types";
import type { HistoryQuery } from "./lib/history-query";
import { toolOperationSnapshotSchema } from "@/shared/editing-tools/tool-operation-contract";
import { editingToolLabels } from "@/shared/editing-tools/tool-contract";

export const toolTextHistorySelect = {
  id: true, graphId: true, graphNodeId: true, type: true, parameters: true, status: true, progress: true, outputText: true,
  errorCode: true, createdAt: true, updatedAt: true, finishedAt: true, hiddenAt: true,
  inputs: { orderBy: { sortOrder: "asc" }, select: { assetId: true } },
} satisfies Prisma.MediaOperationSelect;
type Row = Prisma.MediaOperationGetPayload<{ select: typeof toolTextHistorySelect }>;
/** Snapshot settings and provider details remain server-only. */
export function toolHistoryParameters(parameters: unknown) {
  const parsed = toolOperationSnapshotSchema.safeParse(parameters);
  return parsed.success ? { capability: parsed.data.capability, toolKey: parsed.data.tool.key, outputs: parsed.data.results.map(r => r.name) } : null;
}
export function toolTextHistoryWhere(query: HistoryQuery, ownerEmail: string): Prisma.MediaOperationWhereInput {
  return { ownerEmail, type: "tool.transcription", hiddenAt: query.hidden ? { not: null } : null,
    ...(query.model || query.prompt ? { id: { in: [] } } : {}),
    ...(query.query ? { OR: [{ outputText: { contains: query.query, mode: "insensitive" } }, { type: { contains: query.query, mode: "insensitive" } }] } : {}),
  };
}
export function projectToolTextHistory(row: Row): GenerationHistoryItem {
  return { id: row.id, type: "text", origin: "edit", graphId: row.graphId, graphNodeId: row.graphNodeId, sourceAssetIds: row.inputs.map(i => i.assetId),
    operation: { id: row.id, type: row.type, configVersion: 1, parameters: toolHistoryParameters(row.parameters) },
    status: row.status, progress: row.progress, prompt: editingToolLabels.transcription.ko, model: null, outputText: row.outputText,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
    resultUrl: null, thumbnailUrl: null, assetId: null, hidden: Boolean(row.hiddenAt), errorMessage: row.errorCode,
  };
}
export async function getToolTextHistory(ownerEmail: string, id: string) {
  const row = await prisma.mediaOperation.findFirst({ where: { id, ownerEmail, type: "tool.transcription" }, select: toolTextHistorySelect });
  return row ? projectToolTextHistory(row) : null;
}
