"use client";

import { resolveGenerationCapabilities } from "@/shared/model-catalog/modality";
import type { RuntimeImageModel, RuntimeVideoModel, RuntimeAudioModel } from "@/shared/model-catalog/runtime-utils";
import { logger } from "@/shared/logging/logger.mjs";
import { ModalWorkflowImport } from "@/features/model-management/ui/modal-workflow-import";
import { useEditingToolManager } from "@/features/editing-tools/ui/editing-tool-manager";
import { parameterConfigurationIssues } from "@/shared/model-catalog/parameter-contract";
import { ModelReferenceInputLimits } from "./model-image-input-limits";
import { ModelPrimaryTextInput } from "./model-primary-text-input";
import { getGradioContract, assertGradioExecutable } from "@/shared/model-catalog/gradio-contract";
import { AppPageShell } from "@/shared/ui/app-page-shell";
import { ModelRegistrationDialog, registrationTabs, type RegistrationCategory } from "@/features/model-management/ui/model-registration-dialog";


import { useCallback, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AudioLines,
  Grid2X2,
  Image as ImageIcon,
  Plus,
  RefreshCw,
  Sparkles,
  FileText,
  Video,
} from "lucide-react";
import { gradioDiagnosticMessage } from "@/shared/model-catalog/gradio-diagnostic-message";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  filterModelCatalog,
  type ModelDisplayFilterType,
  type ModelCatalogItem,
} from "@/features/model-management/model/model-catalog";
import { ModelList, ModelListLoading } from "@/features/model-management/ui/model-list";
import { AppButton } from "@/shared/ui/app-button";
import {
  AppConfirmDialog,
  AppConfirmDialogAction,
  AppConfirmDialogCancel,
  AppConfirmDialogContent,
  AppConfirmDialogDescription,
  AppConfirmDialogFooter,
  AppConfirmDialogHeader,
  AppConfirmDialogTitle,
} from "@/shared/ui/app-confirm-dialog";

import {
  AppCheckbox,
  AppFormField,
  AppLabel,
  AppSelect,
  AppTextarea,
} from "@/shared/ui/app-form-control";
import { AppInput } from "@/shared/ui/app-input";
import { useDebouncedValue } from "@/shared/lib/hooks/use-debounced-value";
import {
  AppFilterGroup,
  AppFilterSection,
  AppFilterToolbar,
  appFilterSearchLayoutClassName,
  AppFilterToggle,
  AppSearchField,
  AppSortSelect,
} from "@/shared/ui/app-filter-toolbar";
import { AppCard } from "@/shared/ui/app-card";

const DEFAULT_VENDOR = "HUGGINGFACE";
const DEFAULT_PROVIDER = "hf_space";

type ModelType = "image" | "video" | "audio" | "llm";
type VendorOption = "HUGGINGFACE" | "API" | "MODAL";
type ModelSortOption = "latest" | "name" | "type";

const vendorOptions: Array<{ value: VendorOption; disabled?: boolean }> = [
  { value: "HUGGINGFACE" },
  { value: "MODAL" },
  { value: "API" },
];

const modelSortOptions: ModelSortOption[] = ["latest", "name", "type"];

type AdminModelRecord = {
  id: string;
  type: ModelType;
  key: string;
  label: string;
  vendor: string;
  provider: string;
  providerConfig: Record<string, unknown>;
  hasApiKey?: boolean;
  parameters: Record<string, unknown>;
  meta: Record<string, unknown>;
  isActive: boolean;
  isDefault: boolean;
  createdAt?: string;
  updatedAt?: string;
};

type ModelDraft = {
  type: ModelType;
  key: string;
  label: string;
  vendor: string;
  provider: string;
  isActive: boolean;
  isDefault: boolean;
  providerConfigText: string;
  parametersText: string;
  metaText: string;
  llmBaseUrl: string;
  llmModelId: string;
  llmSupportsImages: boolean;
  apiKey: string;
  hasApiKey: boolean;
};

type JsonErrors = {
  providerConfig?: string;
  parameters?: string;
  meta?: string;
};

const defaultImageProviderConfig = {
  space_id: "owner/space",
  api_name: "/generate_image",
  timeout_ms: 300000,
  input_images_format: "file_array",
};

const defaultVideoProviderConfig = {
  space_id: "owner/space",
  api_name: "/generate_video",
  timeout_ms: 300000,
};

const defaultAudioProviderConfig = {
  space_id: "owner/space",
  api_name: "/run_generation",
  timeout_ms: 300000,
};

const defaultLlmProviderConfig = {
  base_url: "https://api.openai.com/v1",
  model_id: "",
  supports_images: true,
};

const defaultImageParameters = {
  prompt: { ui: "textarea", required: true },
  width: { ui: "input", min: 512, max: 2048, step: 1, default: 1024 },
  height: { ui: "input", min: 512, max: 2048, step: 1, default: 1024 },
  steps: { ui: "range", min: 1, max: 30, step: 1, default: 10 },
  seed: { ui: "input" },
  imageCount: { ui: "hidden", min: 1, max: 1, default: 1 },
};

const defaultVideoParameters = {
  prompt: { ui: "textarea", required: true },
  initImage: { ui: "upload", required: true },
  durationSec: { ui: "range", min: 1, max: 6, step: 0.5, default: 3 },
  steps: { ui: "range", min: 4, max: 10, step: 1, default: 6 },
  guidanceScale: { ui: "range", min: 0, max: 10, step: 0.5, default: 1 },
  seed: { ui: "input", default: "" },
  aspectRatio: {
    ui: "select",
    options: ["16:9", "9:16", "1:1"],
    default: "16:9",
  },
  resolution: { ui: "select", options: [480, 640, 720, 832], default: 720 },
  fps: { ui: "hidden", min: 16, max: 16, step: 1, default: 16 },
};

const defaultAudioParameters = {
  prompt: { ui: "textarea", required: true },
  voice: { ui: "input", default: "default" },
  speed: { ui: "range", min: 0.25, max: 4, step: 0.05, default: 1 },
  seed: { ui: "input", default: "" },
  inputAudio: { ui: "upload" },
  referenceText: { ui: "textarea" },
};

const defaultImageMeta = {
  pipeline: "diffusion",
  model_id: "owner/model",
  default_width: 1024,
  default_height: 1024,
  default_steps: 10,
  concurrent_limit: 1,
  max_input_images: 0,
};

const defaultVideoMeta = {
  supports_init_image: true,
  t2v_model_id: "owner/model",
  i2v_model_id: null,
  default_width: 832,
  default_height: 480,
  default_duration_sec: 3.5,
  default_fps: 16,
  default_steps: 6,
  default_guidance_scale: 1,
  concurrent_limit: 1,
};

const defaultAudioMeta = {
  model_id: "owner/model",
  default_speed: 1,
  concurrent_limit: 1,
  supports_input_audio: false,
};

const safeString = (value: unknown, fallback: string) =>
  typeof value === "string" && value.trim() ? value : fallback;

const safeNumber = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const safeBoolean = (value: unknown, fallback: boolean) =>
  typeof value === "boolean" ? value : fallback;

const stringifyJson = (value: unknown) => JSON.stringify(value ?? {}, null, 2);
const normalizeVendor = (vendor: string) => vendor.trim().toUpperCase();
const isHuggingFaceVendorValue = (vendor: string) =>
  normalizeVendor(vendor) === DEFAULT_VENDOR;
const pipelineOptions = ["diffusion", "sd", "sdxl"] as const;
type PipelineOption = (typeof pipelineOptions)[number];
const resolvePipeline = (value: unknown): PipelineOption =>
  typeof value === "string" && pipelineOptions.includes(value as PipelineOption)
    ? (value as PipelineOption)
    : "diffusion";

function getDefaultProviderConfig(type: ModelType) {
  if (type === "image") return defaultImageProviderConfig;
  if (type === "video") return defaultVideoProviderConfig;
  if (type === "llm") return defaultLlmProviderConfig;
  return defaultAudioProviderConfig;
}

function getDefaultParameters(type: ModelType) {
  if (type === "llm") return {};
  if (type === "image") return defaultImageParameters;
  if (type === "video") return defaultVideoParameters;
  return defaultAudioParameters;
}

function getDefaultMeta(type: ModelType) {
  if (type === "llm") return {};
  if (type === "image") return defaultImageMeta;
  if (type === "video") return defaultVideoMeta;
  return defaultAudioMeta;
}

function buildDraft(type: ModelType): ModelDraft {
  return {
    type,
    key: "",
    label: "",
    vendor: type === "llm" ? "API" : DEFAULT_VENDOR,
    provider: type === "llm" ? "openai_compatible" : DEFAULT_PROVIDER,
    isActive: true,
    isDefault: false,
    providerConfigText: stringifyJson(getDefaultProviderConfig(type)),
    parametersText: stringifyJson(getDefaultParameters(type)),
    metaText: stringifyJson(getDefaultMeta(type)),
    llmBaseUrl: defaultLlmProviderConfig.base_url,
    llmModelId: "",
    llmSupportsImages: true,
    apiKey: "",
    hasApiKey: false,
  };
}

function buildDraftFromRecord(record: AdminModelRecord): ModelDraft {
  return {
    type: record.type,
    key: record.key,
    label: record.label,
    vendor: record.vendor,
    provider: record.provider,
    isActive: record.isActive,
    isDefault: record.isDefault,
    providerConfigText: stringifyJson(record.providerConfig),
    parametersText: stringifyJson(record.parameters),
    metaText: stringifyJson(record.meta),
    llmBaseUrl: typeof record.providerConfig.base_url === "string" ? record.providerConfig.base_url : "",
    llmModelId: typeof record.providerConfig.model_id === "string" ? record.providerConfig.model_id : "",
    llmSupportsImages: record.providerConfig.supports_images === true,
    apiKey: "",
    hasApiKey: record.hasApiKey === true,
  };
}

function toCatalogItem(record: AdminModelRecord): ModelCatalogItem {
  const base = {
    type: record.type,
    key: record.key,
    label: record.label,
    vendor: record.vendor,
    provider: record.provider,
    isActive: record.isActive,
    isDefault: record.isDefault,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.type !== "llm" ? resolveGenerationCapabilities(record as unknown as RuntimeImageModel | RuntimeVideoModel | RuntimeAudioModel) : {}),
  };
  const meta = record.meta ?? {};

  if (record.type === "image") {
    return {
      ...base,
      type: "image",
      meta: {
        pipeline: resolvePipeline(meta.pipeline),
        modelId: safeString(meta.model_id, record.key),
        defaultWidth: safeNumber(meta.default_width, 1024),
        defaultHeight: safeNumber(meta.default_height, 1024),
        defaultSteps: safeNumber(meta.default_steps, 10),
        maxInputImages: safeNumber(meta.max_input_images, 0),
      },
    };
  }

  if (record.type === "video") {
    return {
      ...base,
      type: "video",
      meta: {
        supportsInitImage: safeBoolean(meta.supports_init_image, false),
        t2vModelId: safeString(meta.t2v_model_id, record.key),
        i2vModelId:
          typeof meta.i2v_model_id === "string" ? meta.i2v_model_id : null,
        defaultWidth: safeNumber(meta.default_width, 832),
        defaultHeight: safeNumber(meta.default_height, 480),
        defaultDurationSec: safeNumber(meta.default_duration_sec, 3),
        defaultFps: safeNumber(meta.default_fps, 16),
        defaultSteps: safeNumber(meta.default_steps, 6),
        defaultGuidanceScale: safeNumber(meta.default_guidance_scale, 1),
      },
    };
  }

  if (record.type === "llm") {
    return { ...base, type: "llm", meta: {
      modelId: safeString(record.providerConfig.model_id, record.key),
      supportsImages: record.providerConfig.supports_images === true,
      hasApiKey: record.hasApiKey === true,
    } };
  }

  return {
    ...base,
    type: "audio",
    meta: {
      modelId: safeString(meta.model_id, record.key),
      defaultSpeed: safeNumber(meta.default_speed, 1),
      supportsInputAudio: safeBoolean(meta.supports_input_audio, false),
    },
  };
}

function getModelTimestamp(item: ModelCatalogItem) {
  const time = new Date(item.updatedAt ?? item.createdAt ?? "").getTime();
  return Number.isNaN(time) ? 0 : time;
}

function sortModelCatalogItems(
  items: ModelCatalogItem[],
  sort: ModelSortOption,
) {
  return [...items].sort((a, b) => {
    if (sort === "latest") {
      return getModelTimestamp(b) - getModelTimestamp(a);
    }

    if (sort === "type") {
      return (
        a.type.localeCompare(b.type) ||
        a.label.localeCompare(b.label, undefined, { sensitivity: "base" })
      );
    }

    return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  });
}

export function ModelManagementScreen() {
  const locale = useLocale();
  const tListControls = useTranslations("common.listControls");
  const tModel = useTranslations("model");
  const tAdmin = useTranslations("model.admin");
  const tCommonLabels = useTranslations("common.labels");
  const [type, setType] = useState<ModelDisplayFilterType>("all");
  const [category, setCategory] = useState<RegistrationCategory>("generation");
  const createButton = useRef<HTMLButtonElement>(null);
  const dialogReturnFocus = useRef<HTMLElement | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [sort, setSort] = useState<ModelSortOption>("latest");
  const queryClient = useQueryClient();
  const modelsQuery = useQuery({
    queryKey: ["admin-models"],
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/admin/models?includeInactive=true", { cache: "no-store", signal });
      if (!response.ok) throw new Error("LOAD_FAILED");
      const data = await response.json() as { items?: AdminModelRecord[] };
      return data.items ?? [];
    },
    staleTime: 30_000,
    gcTime: 5 * 60_000,
  });
  const records = useMemo(() => modelsQuery.data ?? [], [modelsQuery.data]);
  const loadState = modelsQuery.isPending ? "loading" : modelsQuery.isError && !modelsQuery.data ? "error" : "ready";
  const loadError = modelsQuery.isError ? tAdmin("errors.load") : null;
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<"create" | "edit">("create");
  const [draft, setDraft] = useState<ModelDraft>(() => buildDraft("image"));
  const [jsonErrors, setJsonErrors] = useState<JsonErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [importUrl, setImportUrl] = useState("");
  const [importApiName, setImportApiName] = useState("");
  const [importOptions, setImportOptions] = useState<string[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [isImporting, setIsImporting] = useState(false);

  const debouncedQuery = useDebouncedValue(searchInput, 300);
  const query = debouncedQuery.trim();
  const toolManager = useEditingToolManager({ visible: category === "tool", query, sort, type, onEditOpen: trigger => { dialogReturnFocus.current = trigger; } });

  const recordMap = useMemo(
    () => new Map(records.map((record) => [record.key, record])),
    [records],
  );

  const displayItems = useMemo(
    () => records.map((record) => toCatalogItem(record)),
    [records],
  );

  const filteredModels = useMemo(
    () =>
      sortModelCatalogItems(
        type === "text" ? [] : filterModelCatalog(displayItems, { type, query }),
        sort,
      ),
    [displayItems, query, sort, type],
  );

  const loadModels = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["admin-models"] }),
      queryClient.invalidateQueries({ queryKey: ["runtime-models"] }),
    ]);
  };

  const resetDialogState = useCallback(() => {
    setJsonErrors({});
    setSaveError(null);
    setIsSaving(false);
    setDeleteError(null);
    setIsDeleting(false);
    setDeleteDialogOpen(false);
    setImportError(null);
    setImportWarnings([]);
    setIsImporting(false);
  }, []);

  const openCreateDialog = () => {
    dialogReturnFocus.current = createButton.current;
    toolManager.reset();
    resetDialogState();
    setDialogMode("create");
    setDraft(buildDraft("image"));
    setImportUrl("");
    setImportApiName("");
    setImportOptions([]);
    setDialogOpen(category === "generation");
    if (category === "tool") toolManager.show();
  };

  const openEditDialog = (key: string) => {
    const record = recordMap.get(key);
    if (!record) return;
    dialogReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : createButton.current;
    resetDialogState();
    setDialogMode("edit");
    setDraft(buildDraftFromRecord(record));
    setDialogOpen(true);
  };

  const closeDialog = () => {
    setDialogOpen(false);
    resetDialogState();
  };

  const updateDraft = (partial: Partial<ModelDraft>) => {
    setDraft((prev) => ({ ...prev, ...partial }));
  };

  const isHuggingFaceVendor = isHuggingFaceVendorValue(draft.vendor);

  const handleVendorSelect = (vendor: VendorOption) => {
    if (dialogMode === "edit") return;
    const option = vendorOptions.find((item) => item.value === vendor);
    if (!option || option.disabled) return;
    setDraft(vendor === "API" ? buildDraft("llm") : {
      ...buildDraft("image"),
      vendor: vendor === "MODAL" ? "MODAL" : DEFAULT_VENDOR,
      provider: vendor === "MODAL" ? "modal_comfyui" : DEFAULT_PROVIDER,
    });
    setImportError(null);
    setImportWarnings([]);
  };

  const applyImportDraft = (payload: {
    type: ModelType;
    key: string;
    label: string;
    vendor: string;
    provider: string;
    isActive: boolean;
    isDefault: boolean;
    providerConfig: Record<string, unknown>;
    parameters: Record<string, unknown>;
    meta: Record<string, unknown>;
  }) => {
    const vendorIsHuggingFace = isHuggingFaceVendorValue(payload.vendor);
    setDraft({
      ...buildDraft(payload.type),
      type: payload.type,
      key: payload.key,
      label: payload.label,
      vendor: vendorIsHuggingFace ? DEFAULT_VENDOR : payload.vendor,
      provider: vendorIsHuggingFace ? DEFAULT_PROVIDER : payload.provider,
      isActive: payload.isActive,
      isDefault: payload.isDefault,
      providerConfigText: stringifyJson(payload.providerConfig),
      parametersText: stringifyJson(payload.parameters),
      metaText: stringifyJson(payload.meta),
    });
    setJsonErrors({});
    setSaveError(null);
  };

  const updateType = (nextType: ModelType) => {
    setDraft((prev) => {
      if (prev.type === nextType) return prev;
      const defaults = buildDraft(nextType);
      return {
        ...defaults,
        key: prev.key,
        label: prev.label,
        vendor: nextType === "llm" ? "API" : prev.type === "llm" ? DEFAULT_VENDOR : prev.vendor,
        provider: nextType === "llm" ? "openai_compatible" : prev.type === "llm" ? DEFAULT_PROVIDER : prev.provider,
        isActive: prev.isActive,
        isDefault: prev.isDefault,
      };
    });
  };

  const parseJson = (value: string) => {
    try {
      const parsed = JSON.parse(value);
      return { parsed, error: null } as const;
    } catch {
      return { parsed: null, error: tAdmin("errors.json") } as const;
    }
  };

  const handleSave = async () => {
    if (!draft.key.trim() || !draft.label.trim()) {
      setSaveError(tAdmin("errors.required"));
      return;
    }
    if (draft.type === "llm" && (!draft.llmBaseUrl.trim() || !draft.llmModelId.trim() ||
      (draft.isActive && dialogMode === "create" && !draft.apiKey.trim()))) {
      setSaveError(locale === "ko" ? "API 주소, 모델 ID, API 키를 입력하세요." : "Enter an API URL, model ID, and API key.");
      return;
    }

    setDeleteError(null);
    const providerConfigResult = parseJson(draft.providerConfigText);
    const parametersResult = parseJson(draft.parametersText);
    const metaResult = parseJson(draft.metaText);

    const nextJsonErrors: JsonErrors = {
      providerConfig: providerConfigResult.error ?? undefined,
      parameters: parametersResult.error ?? undefined,
      meta: metaResult.error ?? undefined,
    };

    setJsonErrors(nextJsonErrors);

    if (
      nextJsonErrors.providerConfig ||
      nextJsonErrors.parameters ||
      nextJsonErrors.meta
    ) {
      setSaveError(tAdmin("errors.json"));
      return;
    }

    // Modal's source schema validates nullable and structured defaults below.
    const parameterIssues = draft.provider === "modal_comfyui" || draft.type === "llm" ? [] : parameterConfigurationIssues(parametersResult.parsed);
    if (parameterIssues.length) {
      setJsonErrors({...nextJsonErrors, parameters: parameterIssues.map(issue => gradioDiagnosticMessage("PARAMETER_" + issue.reason.toUpperCase() + ":" + issue.name, locale)).join("\n")});
      setSaveError(tAdmin("errors.configuration"));
      return;
    }
    try {
      const mapped = draft.type === "llm" ? null : getGradioContract({ providerConfig: providerConfigResult.parsed, parameters: parametersResult.parsed });
      if (mapped && draft.isActive) {
        assertGradioExecutable(mapped);
        if (mapped.output?.media !== draft.type) throw new Error("HF_CONTRACT_MEDIA");
      }
    } catch (error) {
      setSaveError(error instanceof Error ? gradioDiagnosticMessage(error.message, locale) : tAdmin("errors.json"));
      return;
    }
    setSaveError(null);
    setIsSaving(true);

    const payload = {
      type: draft.type,
      key: draft.key.trim(),
      label: draft.label.trim(),
      vendor: draft.vendor.trim(),
      provider: draft.provider.trim(),
      providerConfig: draft.type === "llm" ? {
        base_url: draft.llmBaseUrl.trim(), model_id: draft.llmModelId.trim(), supports_images: draft.llmSupportsImages,
      } : providerConfigResult.parsed,
      parameters: draft.type === "llm" ? {} : parametersResult.parsed,
      meta: draft.type === "llm" ? {} : metaResult.parsed,
      ...(draft.type === "llm" && draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      isActive: draft.isActive,
      isDefault: draft.isDefault,
    };

    try {
      const response = await fetch(
        dialogMode === "create"
          ? "/api/admin/models"
          : `/api/admin/models/${encodeURIComponent(draft.key)}`,
        {
          method: dialogMode === "create" ? "POST" : "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            dialogMode === "create"
              ? payload
              : {
                  label: payload.label,
                  vendor: payload.vendor,
                  provider: payload.provider,
                  providerConfig: payload.providerConfig,
                  parameters: payload.parameters,
                  meta: payload.meta,
                  isActive: payload.isActive,
                  isDefault: payload.isDefault,
                  ...(draft.type === "llm" && draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
                },
          ),
        },
      );

      if (!response.ok) {
        if (response.status === 409) {
          setSaveError(tAdmin("errors.conflict"));
          return;
        }
        if (response.status === 400) {
          setSaveError(tAdmin("errors.configuration"));
          return;
        }
        throw new Error("SAVE_FAILED");
      }

      await loadModels();
      setCategory("generation");
      setDialogOpen(false);
    } catch (error) {
      logger.error("model-management.save.failed", error);
      setSaveError(tAdmin("errors.save"));
    } finally {
      setIsSaving(false);
    }
  };

  const performDelete = async () => {
    if (dialogMode !== "edit" || isDeleting) return;

    setIsDeleting(true);

    const deletePromise = (async () => {
      const response = await fetch(
        `/api/admin/models/${encodeURIComponent(draft.key)}`,
        { method: "DELETE" },
      );

      if (!response.ok) {
        if (response.status === 404) {
          throw new Error(tAdmin("errors.notFound"));
        }
        throw new Error(tAdmin("errors.delete"));
      }

      await loadModels();
      setDialogOpen(false);
      return draft.key;
    })();

    toast.promise(deletePromise, {
      loading: tAdmin("dialog.deleting"),
      success: tAdmin("dialog.deleteSuccess"),
      error: (error) =>
        error instanceof Error ? error.message : tAdmin("errors.delete"),
    });

    try {
      await deletePromise;
    } catch (error) {
      logger.error("model-management.delete.failed", error);
      setDeleteError(
        error instanceof Error ? error.message : tAdmin("errors.delete"),
      );
    } finally {
      setIsDeleting(false);
    }
  };

  const handleDelete = () => {
    if (dialogMode !== "edit" || isDeleting) return;

    setSaveError(null);
    setDeleteError(null);
    setDeleteDialogOpen(true);
  };

  const handleImport = async () => {
    if (!importUrl.trim()) {
      setImportError(tAdmin("import.errors.required"));
      return;
    }

    setIsImporting(true);
    setImportError(null);
    setImportWarnings([]);

    try {
      const response = await fetch("/api/admin/models/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          spaceUrl: importUrl.trim(),
          apiName: importApiName.trim() ? importApiName.trim() : undefined,
        }),
      });

      const data = (await response.json()) as {
        draft?: {
          type: ModelType;
          key: string;
          label: string;
          vendor: string;
          provider: string;
          isActive: boolean;
          isDefault: boolean;
          providerConfig: Record<string, unknown>;
          parameters: Record<string, unknown>;
          meta: Record<string, unknown>;
        };
        apiNames?: string[];
        resolvedApiName?: string;
        warnings?: string[];
        message?: string;
      };

      if (!response.ok || !data.draft) {
        setImportError(tAdmin(data.message === "SPACE_API_NOT_FOUND" ? "import.errors.noPublicApi" : "import.errors.failed"));
        return;
      }

      applyImportDraft(data.draft);
      setImportOptions(Array.isArray(data.apiNames) ? data.apiNames : []);
      if (data.resolvedApiName) {
        setImportApiName(data.resolvedApiName);
      }
      setImportWarnings(Array.isArray(data.warnings) ? data.warnings : []);
    } catch (error) {
      logger.error("model-management.import.failed", error);
      setImportError(tAdmin("import.errors.failed"));
    } finally {
      setIsImporting(false);
    }
  };

  const content = (() => {
    if (loadState === "loading") {
      return (
        <ModelListLoading label={tAdmin("status.loading")} />
      );
    }

    if (loadState === "error") {
      return (
        <AppCard
          variant="editorial-flat"
          radius="lg"
          className="flex min-h-[320px] flex-col items-center justify-center gap-3 px-6 text-center"
        >
          <p className="text-xs font-sans uppercase tracking-widest text-red-300">
            {loadError ?? tAdmin("errors.load")}
          </p>
        </AppCard>
      );
    }

    return (
      <ModelList
        items={filteredModels}
        onEdit={openEditDialog}
        emptyMessage={query ? tModel("empty.search") : tModel("empty.default")}
      />
    );
  })();

  const toolbar = (<AppFilterToolbar
          filters={
            <>
              <AppFilterSection label={locale === "ko" ? "구분" : "Category"}>
                <AppFilterGroup>
                  {registrationTabs(locale === "ko").map(item => <AppFilterToggle key={item.value}
                    active={category === item.value} aria-pressed={category === item.value}
                    onClick={() => setCategory(item.value as RegistrationCategory)}>{item.label}</AppFilterToggle>)}
                </AppFilterGroup>
              </AppFilterSection>
              <AppFilterSection label={tListControls("type")}>
                <AppFilterGroup>
                  <AppFilterToggle
                    onClick={() => setType("all")}
                    aria-pressed={type === "all"}
                    active={type === "all"}
                    icon={<Grid2X2 className="h-4 w-4" />}
                  >
                    {tCommonLabels("all")}
                  </AppFilterToggle>
                  <AppFilterToggle
                    onClick={() => setType("image")}
                    aria-pressed={type === "image"}
                    active={type === "image"}
                    icon={<ImageIcon className="h-4 w-4" />}
                  >
                    {tCommonLabels("images")}
                  </AppFilterToggle>
                  <AppFilterToggle
                    onClick={() => setType("video")}
                    aria-pressed={type === "video"}
                    active={type === "video"}
                    icon={<Video className="h-4 w-4" />}
                  >
                    {tCommonLabels("videos")}
                  </AppFilterToggle>
                  <AppFilterToggle
                    onClick={() => setType("audio")}
                    aria-pressed={type === "audio"}
                    active={type === "audio"}
                    icon={<AudioLines className="h-4 w-4" />}
                  >
                    {tCommonLabels("audios")}
                  </AppFilterToggle>
                  <AppFilterToggle
                    onClick={() => setType("text")}
                    aria-pressed={type === "text"}
                    active={type === "text"}
                    icon={<FileText className="h-4 w-4" />}
                  >
                    {tCommonLabels("texts")}
                  </AppFilterToggle>
                  <AppFilterToggle
                    onClick={() => setType("llm")}
                    aria-pressed={type === "llm"}
                    active={type === "llm"}
                    icon={<Sparkles className="h-4 w-4" />}
                  >
                    {locale === "ko" ? "AI 어시스턴트" : "AI Assistant"}
                  </AppFilterToggle>
                </AppFilterGroup>
              </AppFilterSection>
              <AppFilterSection label={tListControls("sort")}>
                <AppSortSelect
                  value={sort}
                  onValueChange={(value) => setSort(value as ModelSortOption)}
                  ariaLabel={tModel("sort.label")}
                  className="w-full sm:w-[12rem]"
                  options={modelSortOptions.map((option) => ({
                    value: option,
                    label: tModel(`sort.${option}`),
                  }))}
                />
              </AppFilterSection>
            </>
          }
          search={
            <AppSearchField
              autoFocus
              aria-label={tCommonLabels("searchPlaceholder")}
              containerClassName={appFilterSearchLayoutClassName}
              value={searchInput}
              onClear={() => setSearchInput("")}
            onChange={(event) => setSearchInput(event.target.value)}
              placeholder={tCommonLabels("searchPlaceholder")}
            />
          }
          searchActive={Boolean(searchInput.trim())}
          filterChips={[...(category === "tool" ? [{ label: locale === "ko" ? "편집 도구" : "Editing tools", onRemove: () => setCategory("generation") }] : []), ...(type !== "all" ? [{label: type === "text" ? tCommonLabels("texts") : type === "llm" ? (locale === "ko" ? "AI 어시스턴트" : "AI Assistant") : tCommonLabels(type === "image" ? "images" : type === "video" ? "videos" : "audios"), onRemove: () => setType("all")}] : []), ...(sort !== modelSortOptions[0] ? [{label: tModel("sort." + sort), onRemove: () => setSort(modelSortOptions[0])}] : [])]}
          filterCount={Number(category === "tool") + Number(type !== "all") + Number(sort !== modelSortOptions[0])}
          onResetFilters={() => {
            setCategory("generation");
            setType("all");
            setSort(modelSortOptions[0]);
          }}
        >
          <AppButton
            type="button"
            variant="surface"
            size="md"
            isLoading={loadState === "loading"}
            loadingText={tAdmin("toolbar.reloading")}
            onClick={() => {if(category==="tool")toolManager.reload();else void loadModels();}}
            className="shrink-0 self-end"
          >
            <RefreshCw className="h-4 w-4" />
            {tAdmin("toolbar.reload")}
          </AppButton>
          <AppButton
            type="button"
            size="md"
            variant="brand"
            ref={createButton}
            onClick={openCreateDialog}
            className="shrink-0 self-end"
          >
            <Plus className="h-4 w-4" />
            {tAdmin("toolbar.create")}
          </AppButton>
        </AppFilterToolbar>);

  return (
    <AppPageShell>
      <h1 className="sr-only">{tModel("title.leading") + " " + tModel("title.accent")}</h1>
      {toolbar}
      {category === "generation" ? content : toolManager.list}

      <ModelRegistrationDialog open={dialogOpen || toolManager.open} onClose={toolManager.open ? toolManager.close : closeDialog}
        mode={toolManager.open ? toolManager.editingKey ? "edit" : "create" : dialogMode} category={toolManager.open ? "tool" : "generation"}
        onCategoryChange={value => {
          if (value === "tool") { setDialogOpen(false); toolManager.show(); }
          else { toolManager.close(); setDialogMode("create"); setDialogOpen(true); }
        }}
        title={toolManager.open ? toolManager.draft.label : draft.label} modelKey={toolManager.open ? toolManager.draft.key : draft.key}
        busy={toolManager.open ? toolManager.busy : isSaving || isDeleting} saving={toolManager.open ? toolManager.saving : isSaving} deleting={toolManager.open ? toolManager.deleting : isDeleting}
        returnFocus={dialogReturnFocus} onDelete={toolManager.open ? toolManager.requestDelete : handleDelete} onSave={toolManager.open ? async () => { if (await toolManager.save()) setCategory("tool"); } : handleSave}>
        {toolManager.open ? toolManager.form : <>
            {dialogMode === "create" ? (
              <div className="rounded-2xl border border-white/10 bg-background-dark/60 p-4">
                <div className="text-xs font-sans uppercase tracking-widest text-gray-500">
                  {tAdmin("vendor.title")}
                </div>
                <AppFilterGroup className="mt-3 gap-2">
                  {vendorOptions.map((option) => {
                    const labelKey =
                      option.value === "HUGGINGFACE"
                        ? "vendor.huggingface"
                        : "vendor.api";
                    const isActive = draft.vendor === option.value;
                    return (
                      <AppFilterToggle
                        key={option.value}
                        onClick={() => handleVendorSelect(option.value)}
                        aria-pressed={isActive}
                        active={isActive}
                        disabled={option.disabled}
                        className="disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {option.value === "MODAL" ? "Modal ComfyUI" : tAdmin(labelKey)}
                      </AppFilterToggle>
                    );
                  })}
                </AppFilterGroup>
                <p className="mt-2 text-xs text-gray-500">
                  {tAdmin("vendor.description")}
                </p>

                {draft.vendor === "MODAL" ? <ModalWorkflowImport onImport={applyImportDraft} /> : isHuggingFaceVendor ? (
                  <div className="mt-4 border-t border-white/10 pt-4">
                    <div className="text-xs font-sans uppercase tracking-widest text-gray-500">
                      {tAdmin("import.title")}
                    </div>
                    <p className="mt-1 text-xs text-gray-400">
                      {tAdmin("import.description")}
                    </p>
                    <div className="mt-4 grid gap-3 md:grid-cols-2">
                      <AppFormField>
                        <AppLabel>{tAdmin("import.spaceUrl")}</AppLabel>
                        <AppInput
                          value={importUrl}
                          onChange={(event) => setImportUrl(event.target.value)}
                          placeholder="https://huggingface.co/spaces/owner/space"
                        />
                      </AppFormField>
                      <AppFormField>
                        <AppLabel>{tAdmin("import.apiName")}</AppLabel>
                        <AppInput
                          value={importApiName}
                          onChange={(event) =>
                            setImportApiName(event.target.value)
                          }
                          placeholder="/predict"
                          list="model-import-api-names"
                        />
                        {importOptions.length > 0 ? (
                          <datalist id="model-import-api-names">
                            {importOptions.map((option) => (
                              <option key={option} value={option} />
                            ))}
                          </datalist>
                        ) : null}
                      </AppFormField>
                    </div>
                    <div className="mt-4 flex flex-wrap items-center gap-3">
                      <AppButton
                        type="button"
                        variant="surface"
                        size="sm"
                        isLoading={isImporting}
                        loadingText={tAdmin("import.loading")}
                        onClick={handleImport}
                      >
                        {tAdmin("import.action")}
                      </AppButton>
                      {importError ? (
                        <span role="alert" className="text-xs text-destructive">
                          {importError}
                        </span>
                      ) : null}
                    </div>
                    {importWarnings.length > 0 ? (
                      <p role="alert" className="mt-3 text-xs text-destructive">
                        {importWarnings.some(reason=>reason.startsWith("OPTIONAL_LABEL_REVIEW:")) ? tAdmin("import.inputUnclear") : tAdmin("import.warnings", { count: importWarnings.length })}
                        <span className="mt-2 block whitespace-pre-wrap">{importWarnings.map(reason=>gradioDiagnosticMessage(reason,locale)).join("\n")}</span>
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <p className="mt-4 text-xs text-gray-500">
                    {locale === "ko" ? "OpenAI 호환 API의 모델과 키를 등록합니다." : "Register an OpenAI-compatible model and API key."}
                  </p>
                )}
              </div>
            ) : null}
            <div className="grid gap-4 md:grid-cols-2">
              <AppFormField>
                <AppLabel htmlFor="model-type">
                  {tAdmin("fields.type")}
                </AppLabel>
                <AppSelect
                  id="model-type"
                  value={draft.type}
                  onValueChange={(value) => updateType(value as ModelType)}
                  disabled={dialogMode === "edit"}
                  ariaLabel={tAdmin("fields.type")}
                  options={[
                    { value: "image", label: tCommonLabels("images") },
                    { value: "video", label: tCommonLabels("videos") },
                    { value: "audio", label: tCommonLabels("audios") },
                    { value: "llm", label: locale === "ko" ? "AI 어시스턴트" : "AI Assistant" },
                  ]}
                />
              </AppFormField>
              <AppFormField>
                <AppLabel htmlFor="model-key">{tAdmin("fields.key")}</AppLabel>
                <AppInput
                  id="model-key"
                  value={draft.key}
                  disabled={dialogMode === "edit"}
                  onChange={(event) => updateDraft({ key: event.target.value })}
                />
              </AppFormField>
              <AppFormField>
                <AppLabel htmlFor="model-label">{tAdmin("fields.label")}</AppLabel>
                <AppInput
                  id="model-label"
                  value={draft.label}
                  onChange={(event) =>
                    updateDraft({ label: event.target.value })
                  }
                />
              </AppFormField>
              <AppFormField>
                <AppLabel>{tAdmin("fields.vendor")}</AppLabel>
                <AppInput value={draft.vendor} disabled />
              </AppFormField>
              <AppFormField>
                <AppLabel>{tAdmin("fields.provider")}</AppLabel>
                <AppInput value={draft.provider} disabled />
              </AppFormField>
            </div>

            <div className="flex flex-wrap items-center gap-6">
              <AppCheckbox
                label={tAdmin("fields.isActive")}
                checked={draft.isActive}
                onChange={(event) =>
                  updateDraft({ isActive: event.target.checked })
                }
              />
              <AppCheckbox
                label={tAdmin("fields.isDefault")}
                checked={draft.isDefault}
                onChange={(event) =>
                  updateDraft({ isDefault: event.target.checked })
                }
              />
            </div>

            {draft.type === "llm" ? <div className="grid gap-4">
              <AppFormField>
                <AppLabel htmlFor="llm-base-url">{locale === "ko" ? "API 주소" : "API URL"}</AppLabel>
                <AppInput id="llm-base-url" type="url" value={draft.llmBaseUrl}
                  onChange={(event) => updateDraft({ llmBaseUrl: event.target.value })}
                  placeholder="https://api.openai.com/v1" />
              </AppFormField>
              <AppFormField>
                <AppLabel htmlFor="llm-model-id">{locale === "ko" ? "모델 ID" : "Model ID"}</AppLabel>
                <AppInput id="llm-model-id" value={draft.llmModelId}
                  onChange={(event) => updateDraft({ llmModelId: event.target.value })}
                  placeholder="gpt-4.1" />
              </AppFormField>
              <AppCheckbox label={locale === "ko" ? "이미지·비디오 입력 지원" : "Supports image and video input"}
                checked={draft.llmSupportsImages}
                onChange={(event) => updateDraft({ llmSupportsImages: event.target.checked })} />
              <AppFormField>
                <AppLabel htmlFor="llm-api-key">{locale === "ko" ? "API 키" : "API key"}</AppLabel>
                <AppInput id="llm-api-key" type="password" autoComplete="new-password" value={draft.apiKey}
                  onChange={(event) => updateDraft({ apiKey: event.target.value })}
                  placeholder={dialogMode === "edit" ? (locale === "ko" ? "비워두면 기존 키 유지" : "Leave blank to keep the current key") : "sk-..."} />
                {dialogMode === "edit" ? <p className="text-xs text-gray-500">
                  {draft.hasApiKey ? (locale === "ko" ? "키가 저장되어 있습니다. 새 키를 입력하면 교체됩니다." : "A key is stored. Enter a new key to replace it.")
                    : (locale === "ko" ? "저장된 키가 없습니다." : "No key is stored.")}
                </p> : null}
              </AppFormField>
            </div> : <>
            <ModelPrimaryTextInput providerConfigText={draft.providerConfigText} parametersText={draft.parametersText} onChange={updateDraft}/>
            <ModelReferenceInputLimits type={draft.type} providerConfigText={draft.providerConfigText}
              parametersText={draft.parametersText} metaText={draft.metaText} onChange={updateDraft}/>
            <AppFormField>
              <AppLabel>{tAdmin("fields.providerConfig")}</AppLabel>
              <AppTextarea
                value={draft.providerConfigText}
                onChange={(event) =>
                  updateDraft({ providerConfigText: event.target.value })
                }
                className="min-h-[140px]"
              />
              {jsonErrors.providerConfig ? (
                <p className="text-xs text-red-300">
                  {jsonErrors.providerConfig}
                </p>
              ) : null}
            </AppFormField>

            <AppFormField>
              <AppLabel>{tAdmin("fields.parameters")}</AppLabel>
              <AppTextarea
                value={draft.parametersText}
                onChange={(event) =>
                  updateDraft({ parametersText: event.target.value })
                }
                className="min-h-[180px]"
              />
              {jsonErrors.parameters ? (
                <p className="text-xs text-red-300">{jsonErrors.parameters}</p>
              ) : null}
            </AppFormField>

            <AppFormField>
              <AppLabel>{tAdmin("fields.meta")}</AppLabel>
              <AppTextarea
                value={draft.metaText}
                onChange={(event) =>
                  updateDraft({ metaText: event.target.value })
                }
                className="min-h-[160px]"
              />
              {jsonErrors.meta ? (
                <p className="text-xs text-red-300">{jsonErrors.meta}</p>
              ) : null}
            </AppFormField>
            </>}
            {deleteError || saveError ? (
              <p className="text-xs text-red-300">{deleteError ?? saveError}</p>
            ) : null}
          </>}
      </ModelRegistrationDialog>
      {toolManager.confirmation}
      <AppConfirmDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          if (!isDeleting) setDeleteDialogOpen(open);
        }}
      >
        <AppConfirmDialogContent>
          <AppConfirmDialogHeader>
            <AppConfirmDialogTitle>
              {tAdmin("dialog.deleteTitle")}
            </AppConfirmDialogTitle>
            <AppConfirmDialogDescription>
              {tAdmin("dialog.deleteConfirm", { key: draft.key })}
            </AppConfirmDialogDescription>
            <p className="text-xs font-sans uppercase tracking-widest text-gray-500">
              {tAdmin("dialog.deleteDescription")}
            </p>
          </AppConfirmDialogHeader>
          <AppConfirmDialogFooter>
            <AppConfirmDialogCancel>
              {tAdmin("dialog.cancel")}
            </AppConfirmDialogCancel>
            <AppConfirmDialogAction variant="danger"
              disabled={isDeleting}
              onClick={() => {
                setDeleteDialogOpen(false);
                void performDelete();
              }}
            >
              {tAdmin("dialog.delete")}
            </AppConfirmDialogAction>
          </AppConfirmDialogFooter>
        </AppConfirmDialogContent>
      </AppConfirmDialog>
    </AppPageShell>
  );
}
