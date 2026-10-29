import { z } from "zod";
import { editingCapabilitySchema, editingToolInputSchema, editingToolDefinitions, toolIdentifier } from "./tool-contract";
export const toolOutputNames = ["foreground", "mask", "vocals", "instrumental", "transcript"] as const;
export const toolOutputNameSchema = z.enum(toolOutputNames);
export const toolOutputPort = (name: string) => "tool_" + name;
export const isToolOutputPort = (port: string) => toolOutputNames.some(name => toolOutputPort(name) === port);
const graphId = z.string().min(1).max(200);
const toolOperationRequestFields = z.object({
  requestId: z.string().uuid(), expectedGraphVersion: z.number().int().positive(),
  sourceAssetId: graphId, sourceVersion: z.number().int().positive(), capability: editingCapabilitySchema,
  toolKey: toolIdentifier.optional(),
  results: z.array(z.object({ name: toolOutputNameSchema, nodeId: graphId, edgeId: graphId }).strict()).min(1).max(2),
}).strict();
export const toolOperationRequestSchema = toolOperationRequestFields.superRefine((input, ctx) => {
  const names: readonly string[] = editingToolDefinitions[input.capability].visible;
  if (input.results.length !== names.length || names.some(name => input.results.filter(result => result.name === name).length !== 1)
    || new Set(input.results.map(r => r.nodeId)).size !== names.length || new Set(input.results.map(r => r.edgeId)).size !== names.length)
    ctx.addIssue({ code: "custom", message: "TOOL_RESULTS_INVALID" });
});
export type ToolOperationRequest = z.infer<typeof toolOperationRequestSchema>;
export const toolOperationSnapshotSchema = toolOperationRequestFields.omit({ expectedGraphVersion: true }).extend({
  sourceNodeId: graphId, tool: editingToolInputSchema, inputDurationMs: z.number().int().nonnegative().nullable(),
}).strict().superRefine((snapshot, ctx) => {
  const { tool: _t, inputDurationMs: _d, sourceNodeId: _n, ...request } = snapshot;
  void _t; void _d; void _n;
  if (!toolOperationRequestSchema.safeParse({ ...request, expectedGraphVersion: 1 }).success) ctx.addIssue({ code: "custom", message: "TOOL_SNAPSHOT_INVALID" });
  if (snapshot.tool.capability !== snapshot.capability) ctx.addIssue({ code: "custom", message: "TOOL_SNAPSHOT_CAPABILITY" });
});
export type ToolOperationSnapshot = z.infer<typeof toolOperationSnapshotSchema>;
export const isToolOperation = (type: string) => type.startsWith("tool.") && editingCapabilitySchema.safeParse(type.slice(5)).success;
export type ToolOperationDto = {
  id: string; capability: ToolOperationSnapshot["capability"]; toolKey: string; sourceNodeId: string; sourceAssetId: string;
  status: "pending" | "processing" | "uploading" | "completed" | "failed" | "cancelled";
  progress: number; errorCode: string | null; createdAt: string; finishedAt: string | null;
  results: Array<{ name: string; nodeId?: string; assetId: string | null; text?: string }>;
};
