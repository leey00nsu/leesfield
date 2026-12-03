import type { Prisma } from "@prisma/client";
import type { ImageGenerationFormValues } from "@/features/image-generation/model/image-generation-schema";
import { defaultExternalImageBatchMaxItems, type ExternalBatchSubmit, type ExternalImageBatchSubmit } from "@/shared/api/external-image-batch-contract";
import { getGradioContract } from "@/shared/model-catalog/gradio-contract";
import { modalBatchWorkflow, modalConfigSchema } from "@/shared/model-catalog/modal-comfyui-contract";
import { getExternalModelInput } from "@/server/external-api/model-input";
import { decodeBase64DataUrl } from "@/server/http/bounded-io";
import { getModelCatalog } from "@/server/model-catalog/catalog-service";
import { generationInputMediaForPayload } from "@/server/shared/input-media-uploader";
import { isAllowedMediaMimeType } from "@/shared/media-assets/media-asset-contract";
import { mediaUploadLimits } from "@/shared/media-assets/media-upload-limits.mjs";

export class ExternalImageBatchError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

export function externalImageBatchMaxItems() {
  const value = process.env.EXTERNAL_IMAGE_BATCH_MAX_ITEMS;
  if (value === undefined || value === "") return defaultExternalImageBatchMaxItems;
  const limit = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1)
    throw new ExternalImageBatchError("IMAGE_BATCH_LIMIT_MISCONFIGURED", 503);
  return limit;
}

function batchInputModel(model: Awaited<ReturnType<typeof getModelCatalog>>[number]) {
  if (model.type !== "image" || model.provider !== "modal_comfyui")
    return { inputModel: model, modalConfig: undefined };
  const config = modalConfigSchema.parse(model.providerConfig);
  if (!config.workflow.batch) return { inputModel: model, modalConfig: undefined };
  return {
    inputModel: { ...model, providerConfig: { ...config, workflow: modalBatchWorkflow(config.workflow) } },
    modalConfig: config,
  };
}

export async function prepareExternalImageBatch(input: ExternalImageBatchSubmit) {
  const model = (await getModelCatalog()).find(candidate => candidate.id === input.model && candidate.isActive);
  if (!model) throw new ExternalImageBatchError("MODEL_NOT_FOUND", 404);
  if (model.type !== "image") throw new ExternalImageBatchError("MODEL_TYPE_MISMATCH", 400);
  const { inputModel, modalConfig } = batchInputModel(model);
  const contract = getExternalModelInput(inputModel);
  const fields = getGradioContract(inputModel)?.inputs ?? [];
  const names = new Set(Object.keys(contract.inputSchema.properties ?? {}));
  const parameters = Object.fromEntries(["prompt", "width", "height", "seed"].map(name =>
    [name, fields.find(field => field.canonical === name)?.name ?? name],
  ));
  if (Object.values(parameters).some(name => !names.has(name)))
    throw new ExternalImageBatchError("IMAGE_BATCH_MODEL_INPUT_UNSUPPORTED", 400);
  const seedName = parameters.seed!;
  const seedValue = typeof input.seed === "string" ? Number(input.seed) : input.seed;
  const seedParam = fields.find(field => field.name === seedName);
  const seedSchema = contract.inputSchema.properties?.[seedName];
  const seedType = seedSchema && "type" in seedSchema ? seedSchema.type : undefined;
  const numericSeed = seedParam?.kind === "number" || seedType === "number" || seedType === "integer";
  const seedInput = numericSeed ? seedValue : String(input.seed);
  if (numericSeed && !Number.isSafeInteger(seedValue)) throw new ExternalImageBatchError("INVALID_MODEL_INPUT", 400);

  const randomize = names.has("randomize_seed") ? "randomize_seed" : "randomizeSeed";
  const imageCount = names.has("batch_size") ? "batch_size" : "imageCount";
  const common = {
    [parameters.width!]: input.width, [parameters.height!]: input.height, [seedName]: seedInput,
    ...(names.has(randomize) ? { [randomize]: false } : {}),
    ...(names.has(imageCount) ? { [imageCount]: 1 } : {}),
  };
  try {
    const payloads = input.items.map(item => {
      const payload = contract.parse({ ...common, [parameters.prompt!]: item.prompt }) as ImageGenerationFormValues;
      for (const file of contract.files) {
        const value = payload.dynamicParams?.[file.name] ?? (payload as Record<string, unknown>)[file.name];
        if (Array.isArray(value) ? value.some(entry => entry != null && entry !== "") : value != null && value !== "")
          throw new ExternalImageBatchError("IMAGE_BATCH_MODEL_INPUT_UNSUPPORTED", 400);
      }
      return JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonObject;
    });
    return { modelKey: model.key, payloads, modalConfig };
  } catch (error) {
    if (error instanceof ExternalImageBatchError) throw error;
    throw new ExternalImageBatchError("INVALID_MODEL_INPUT", 400);
  }
}

export async function prepareExternalBatch(input: ExternalBatchSubmit) {
  if (!("type" in input)) {
    const { modelKey, payloads, modalConfig } = await prepareExternalImageBatch(input);
    return { modelKey, mediaType: "image" as const, items: payloads.map(payload => ({ payload })), modalConfig };
  }

  const model = (await getModelCatalog()).find(candidate => candidate.id === input.model && candidate.isActive);
  if (!model) throw new ExternalImageBatchError("MODEL_NOT_FOUND", 404);
  const mediaType = input.type;
  if (model.type !== mediaType) throw new ExternalImageBatchError("MODEL_TYPE_MISMATCH", 400);
  try {
    const { inputModel, modalConfig } = batchInputModel(model);
    const contract = getExternalModelInput(inputModel);
    const items = input.items.map(item => {
      const payload = contract.parse(item.dynamicParams);
      const files = generationInputMediaForPayload(mediaType, payload, inputModel);
      for (const file of files) {
        for (const source of file.sources) {
          if (!source) continue;
          if (source.startsWith("data:")) {
            const { contentType } = decodeBase64DataUrl(source, {
              maxBytes: mediaUploadLimits()[file.mediaType],
              invalidCode: "INVALID_MODEL_INPUT",
            });
            if (isAllowedMediaMimeType(file.mediaType, contentType)) continue;
          } else if (/^https?:\/\//i.test(source)) {
            new URL(source);
            continue;
          }
          throw new ExternalImageBatchError("INVALID_MODEL_INPUT", 400);
        }
      }
      return {
        payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonObject,
        ...(files.length ? { pendingInputFiles: JSON.parse(JSON.stringify(files)) as Prisma.InputJsonArray } : {}),
      };
    });
    return { modelKey: model.key, mediaType, items, modalConfig };
  } catch {
    throw new ExternalImageBatchError("INVALID_MODEL_INPUT", 400);
  }
}
