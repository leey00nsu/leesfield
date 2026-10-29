import type { EditingCapability } from "@/shared/editing-tools/tool-contract";
import type { AssistantItem, AssistantOutputMode } from "@/shared/generation-graph/assistant-output";

export type NodeExecutionStatus =
  | "pending"
  | "processing"
  | "uploading"
  | "completed"
  | "failed"
  | "cancelled";

export type NodeExecutionMediaType = "image" | "audio" | "video";

export type NodeExecutionDto = {
  editingTool?: { capability: EditingCapability; key: string };
  executionId: string;
  executionKind: "generation" | "media_operation" | "assistant";
  mediaType: NodeExecutionMediaType | "text";
  graphNodeId: string;
  status: NodeExecutionStatus;
  progress: number;
  errorCode: string | null;
  modelKey: string | null;
  outputAssetIds: string[];
  outputBindings?: Array<{ portId: string; sortOrder: number; assetId: string | null }>;
  outputText?: string | null;
  outputMode?: AssistantOutputMode;
  outputItems?: AssistantItem[] | null;
  selectedItemId?: string | null;
  selectionVersion?: number;
  createdAt: string;
  finishedAt?: string | null;
  /** Current durable node selection, read after execution history. */
  selectedOutputAssetId?: string | null;
};

export type BrowserMediaOperationPlan = {
  kind:
    | "edit.image.annotation"
    | "edit.image.resize"
    | "edit.image.splitGrid"
    | "edit.image.gif"
    | "edit.video.stitch"
    | "edit.video.trim"
    | "edit.video.frameGrab"
    | "edit.video.easeCurve";
  parameters: Record<string, unknown>;
  inputs: Array<{
    assetId: string;
    portId: string;
    sortOrder: number;
    type: NodeExecutionMediaType;
    mimeType: string;
    bytes: string | null;
    width: number | null;
    height: number | null;
    durationMs: number | null;
    url: string;
  }>;
  outputPortId: string;
  outputMediaType: NodeExecutionMediaType;
  expectedOutputCount: number;
};

export type StartNodeExecutionResult = Pick<
  NodeExecutionDto,
  "executionId" | "executionKind" | "mediaType" | "graphNodeId" | "status" | "progress"
> & { createdAt?: string; finishedAt?: string | null; plan?: BrowserMediaOperationPlan };
