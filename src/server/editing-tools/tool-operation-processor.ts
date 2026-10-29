import type { MediaOperation } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { toolOperationSnapshotSchema } from "@/shared/editing-tools/tool-operation-contract";
import { mediaAssetService } from "@/server/media-assets/media-asset-service";
import { mediaInspectionInternals } from "@/server/media-assets/media-inspection";
import { uploadMediaOperationImages } from "@/server/image-generation/storage/adapters/leemage-storage-adapter";
import { uploadMediaOperationAudios } from "@/server/audio-generation/storage/adapters/leemage-storage-adapter";
import type { QueueExecutionContext } from "@/server/job-queue/job-queue-handler";
import { editingToolProviders } from "./providers";
import { EditingToolError, validateToolOutputs } from "./provider-registry";
import { matchesToolReservation, type ToolStoredResult } from "./tool-operation-service";

export async function processToolOperation(operation: MediaOperation, context: QueueExecutionContext): Promise<ToolStoredResult[]> {
  const s = toolOperationSnapshotSchema.parse(operation.parameters);
  const source = await mediaAssetService.get(operation.ownerEmail, s.sourceAssetId);
  if (source.version !== s.sourceVersion) throw new EditingToolError("TOOL_SOURCE_CHANGED", 409);
  const graph = await prisma.generationGraph.findFirst({where:{id:operation.graphId??"",ownerEmail:operation.ownerEmail},include:{nodes:{include:{outputs:true}},edges:true}});
  if(!graph||!matchesToolReservation(graph,s))throw new EditingToolError("TOOL_SOURCE_CHANGED",409);
  await context.assertOwned();
  const outputs = validateToolOutputs(s.tool, await editingToolProviders.get(s.tool.provider).execute({
    tool: s.tool, sourceUrl: source.url, requestId: operation.id, signal: context.signal,
  }));
  // A successful adapter result proves remote completion. Later storage failures are safe terminal failures.
  try {
    await context.assertOwned();
    const results: ToolStoredResult[] = [];
    for (const output of outputs) {
      if (output.kind === "text") results.push({ name: output.name, text: output.text });
      else {
        const dataUrl = "data:" + output.contentType + ";base64," + output.buffer.toString("base64");
        const size = output.kind === "image" ? mediaInspectionInternals.imageDimensions(output.buffer, output.contentType) : null;
        if(output.kind==="image"&&(!size||output.name==="foreground"&&(output.contentType!=="image/png"||![4,6].includes(output.buffer[25]))))throw new EditingToolError("TOOL_OUTPUT_IMAGE_INVALID");
        const [artifact] = output.kind === "image"
          ? await uploadMediaOperationImages(operation.id, [{ dataUrl, width: size?.width ?? null, height: size?.height ?? null }])
          : await uploadMediaOperationAudios(operation.id, [dataUrl]);
        if (!artifact) throw new EditingToolError("TOOL_OUTPUT_UPLOAD_FAILED");
        results.push({ name: output.name, artifact });
      }
      await context.assertOwned();
    }
    return results;
  } catch (error) {
    if (error instanceof EditingToolError) throw error;
    throw new EditingToolError("TOOL_RESULT_STORE_FAILED", 502, true);
  }
}
