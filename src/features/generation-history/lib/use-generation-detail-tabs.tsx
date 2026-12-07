"use client";
import { editingCapabilitySchema, editingToolLabels } from "@/shared/editing-tools/tool-contract";


import { AppPreviewImage } from "@/shared/ui/app-preview-image";
import { AppAudioPlayer, type AppAudioPlayerProps } from "@/shared/ui/app-audio-player";
import { AppVideoPlayer } from "@/shared/ui/app-video-player";
import { PromptPresetInputText } from "@/entities/prompt-preset/ui/generation-prompt-preset-chip";
import { promptPresetDisplayName } from "@/shared/prompt-presets/prompt-preset-display-name";
import { ExecutionTime } from "@/shared/ui/execution-time";
import { useLocale, useTranslations } from "next-intl";
import { HistoryRequestSettings } from "../ui/history-request-settings";
import { Copy } from "lucide-react";
import type { GenerationHistoryItem, GenerationHistoryStatus } from "@/entities/generation/model/types";
import type { MonitoringRequestDetail } from "@/features/monitoring-dashboard/model/types";
import type { HistoryGpuCost } from "@/shared/generation/history-detail";
import { useGenerationHistoryDetail } from "../hook/use-generation-history-detail";
import { useMediaAsset } from "@/features/media-assets/hook/use-media-assets";
import type { PromptSource } from "@/shared/generation-graph/prompt-provenance";
import { useCinemaHistory } from "@/shared/cinema/use-cinema-history";
import { CinemaHistoryDetails } from "@/shared/ui/cinema/cinema-history-details";
import { AppPromptMessage } from "@/shared/ui/app-prompt-message";
import { AppButton } from "@/shared/ui/app-button";
import Link from "next/link";
import { AppDetailSection } from "@/shared/ui/app-detail-rail";
import { AppExpandableText } from "@/shared/ui/app-expandable-text";
import { useClipboardCopy } from "@/shared/ui/use-clipboard-copy";
import type { MediaAssetDto } from "@/shared/media-assets/media-asset-contract";
import type { AppTabItem } from "@/shared/ui/app-tabs";
const FINISHED_STATUSES = new Set(["completed", "failed", "cancelled"]);
const HISTORY_STATUSES = new Set<GenerationHistoryStatus>(["pending", "processing", "uploading", "completed", "failed", "cancelled"]);
function formatFallback(value: string | null | undefined) {
  return value?.trim() ? value : "-";
}

function toHistoryStatus(status: string): GenerationHistoryStatus | null {
  return HISTORY_STATUSES.has(status as GenerationHistoryStatus)
    ? (status as GenerationHistoryStatus)
    : null;
}

function gpuCostAmount(cost: HistoryGpuCost, locale: string, t: ReturnType<typeof useTranslations<"history">>) {
  if (cost.status === "pending") return t("detail.gpuCostPending");
  if (cost.usd === null) return t("detail.gpuCostUnknown");
  if (cost.status === "no_gpu") return t("detail.gpuNoUsage");
  const formatter = new Intl.NumberFormat(locale, { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  const tiny = cost.usd > 0 && cost.usd < 0.0001;
  return t(tiny ? "detail.gpuCostBelow" : "detail.gpuCostUsd", { amount: formatter.format(tiny ? 0.0001 : cost.usd) });
}

function gpuUsage(cost: HistoryGpuCost, locale: string, t: ReturnType<typeof useTranslations<"history">>) {
  const gpu = cost.gpuType && cost.gpuCount !== null ? `${cost.gpuType} × ${cost.gpuCount}` : cost.gpuType;
  const time = cost.seconds === null ? null
    : t("detail.gpuSeconds", { seconds: new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(cost.seconds) });
  return [gpu, time].filter(Boolean).join(" · ");
}

/** Owned results keep their original media URL but decode bytes through the authenticated content route. */
export function GenerationAudioPreview({ assetId, asset, ...props }: AppAudioPlayerProps & { assetId?: string | null }) {
  const query = useMediaAsset(asset ? null : assetId ?? null);
  const resolved = asset ?? (query.data && query.data.id === assetId && query.data.type === "audio" && query.data.status === "completed" ? query.data : undefined);
  return <AppAudioPlayer {...props} asset={resolved} src={resolved?.url ?? props.src} active={props.active !== false && (!assetId || !!resolved)} />;
}

function hydrateHistoryItem(
  item: GenerationHistoryItem,
  detail: MonitoringRequestDetail | null | undefined,
): GenerationHistoryItem {
  if (!detail) return item;

  const resultUrl = detail.assets[0]?.url ?? item.resultUrl;
  return {
    ...item,
    id: detail.id,
    type: detail.type,
    status: toHistoryStatus(detail.status) ?? item.status,
    prompt: detail.prompt,
    model: detail.model,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    finishedAt: detail.finishedAt,
    durationMs: detail.durationMs,
    progress: detail.progress,
    resultUrl,
    imageVariants: detail.assets[0]?.imageVariants ?? item.imageVariants,
    thumbnailUrl:
      detail.type === "image" ? resultUrl : (item.thumbnailUrl ?? resultUrl),
    inputImages: detail.inputImages,
    inputAudios: detail.inputAudios,
    inputVideos: detail.inputVideos,
    referenceText: detail.referenceText,
    errorMessage: detail.errorMessage,
  };
}

export function useGenerationDetailTabs(record: GenerationHistoryItem | null, output?: MediaAssetDto, onViewAssetBatch?: (id: string) => void) {
  const emptyLabel = useTranslations("assets")("noGenerationInfo");
  const item: GenerationHistoryItem = record ?? {id:"",type:"image",status:"completed",prompt:"",model:null,createdAt:new Date(0).toISOString(),resultUrl:null,thumbnailUrl:null,errorMessage:null};
  const isText = item.type === "assistant" || item.type === "text";
  const detailMediaType = item.type === "image" || item.type === "audio" || item.type === "video" ? item.type : "image";
  const locale = useLocale();
  const tHistory = useTranslations("history");
  const tActions = useTranslations("history.detailActions");
  const tCinema = useTranslations("cinema");
  const tPresets = useTranslations("promptPresets");
  const tNodeKinds = useTranslations("nodeStudio.nodeKinds");
  const cinemaHistory = useCinemaHistory(item.id, detailMediaType, Boolean(record) && !isText && item.origin !== "edit");
  const copy = useClipboardCopy();
  const tStatuses = useTranslations("history.statuses");
  const tTypes = useTranslations("history.types");
  const detailQuery = useGenerationHistoryDetail(
    detailMediaType,
    item.id,
    Boolean(record)&&!isText,
    item.origin ?? "generation",
  );
  const detail = isText ? null : detailQuery.data ?? null;
  const hydrated = hydrateHistoryItem(item, detail);
  const hydratedItem = output ? { ...hydrated, assetId: output.id, resultUrl: output.url, thumbnailUrl: output.url, imageVariants: output.imageVariants } : hydrated;
  const gpuCost = !isText && item.origin !== "edit" ? detail?.gpuCost : undefined;
  const batch = !isText && item.origin !== "edit" ? detail?.batch ?? item.batch : undefined;
  const previewUrl = hydratedItem.resultUrl ?? hydratedItem.thumbnailUrl;
  const dateFormatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const formatDateTime = (value: string | null | undefined) => {
    if (!value) return "-";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return "-";
    return dateFormatter.format(parsed);
  };
  const finishedAt = hydratedItem.finishedAt ?? null;
  const finishedAtLabel =
    finishedAt && FINISHED_STATUSES.has(hydratedItem.status)
      ? formatDateTime(finishedAt)
      : "-";
  const inputImages = hydratedItem.inputImages ?? [];
  const inputAudios = hydratedItem.inputAudios ?? [];
  const inputVideos = hydratedItem.inputVideos ?? [];
  const inputMedia = [...(detail?.inputMedia ?? [])];
  for (const [type, urls] of [["image", inputImages], ["audio", inputAudios], ["video", inputVideos]] as const) {
    urls.forEach((url, sortOrder) => {
      if (!inputMedia.some(input => input.type === type && input.url === url)) inputMedia.push({ assetId: null, type, role: type, sortOrder, url });
    });
  }
  const resultLabel =
    hydratedItem.type === "audio"
      ? tHistory("detail.resultAudio")
      : hydratedItem.type === "video"
        ? tHistory("detail.resultVideo")
        : tHistory("detail.resultImage");
  const formattedRequestedAt = formatDateTime(hydratedItem.createdAt);
  const formattedDuration = <ExecutionTime {...hydratedItem} />;
  const resultUrl = hydratedItem.resultUrl ?? null;
  const thumbnailUrl =
    hydratedItem.thumbnailUrl ?? hydratedItem.resultUrl ?? null;
  const warningMessage = detail?.warningMessage ?? null;
  const operation = hydratedItem.operation ?? detail?.operation;
  const operationKey = operation?.type.split(".").map((part, index) => index ? part[0].toUpperCase() + part.slice(1) : part).join("");
  const capability = operation?.type.startsWith("tool.") ? editingCapabilitySchema.safeParse(operation.type.slice(5)) : null;
  const operationName = capability?.success ? editingToolLabels[capability.data][locale === "ko" ? "ko" : "en"] : operationKey ? (tNodeKinds.has(operationKey) ? tNodeKinds(operationKey) : operation?.type) : null;

  const settingsRows = [
    ...(operationName ? [{ label: tHistory("detail.operation"), value: operationName }] : []),
    {
      label: tHistory("detail.model"),
      value: formatFallback(hydratedItem.model),
    },
    { label: tHistory("detail.type"), value: tTypes(hydratedItem.type) },
    {
      label: tHistory("detail.origin"),
      value: tHistory(`origins.${hydratedItem.origin ?? "generation"}`),
    },
    { label: tHistory("detail.status"), value: tStatuses(hydratedItem.status) },
    ...(isText ? [{ label: tHistory("assistant.outputMode"), value: item.assistantSettings?.outputMode
      ? tHistory("assistant.outputModes." + item.assistantSettings.outputMode) : "—" }] : []),
  ];
  const metadataRows = [
    ...(!isText ? [{ label: tHistory("detail.playbackDuration"), value: output?.durationMs != null ? `${output.durationMs / 1000} s` : detail?.assets[0]?.durationSec != null ? `${detail.assets[0].durationSec} s` : "-" }] : []),
    { label: tHistory("detail.requestId"), value: hydratedItem.id },
    { label: tHistory("detail.requestedAt"), value: formattedRequestedAt },
    { label: tHistory("detail.finishedAt"), value: finishedAtLabel },
    { label: tHistory("detail.duration"), value: formattedDuration },
    ...(!isText ? [{
      label: tHistory("detail.assetId"),
      value: formatFallback(hydratedItem.assetId),
    }] : []),
    {
      label: tHistory("detail.graphId"),
      value: formatFallback(hydratedItem.graphId),
    },
    {
      label: tHistory("detail.graphNodeId"),
      value: formatFallback(hydratedItem.graphNodeId),
    },
    {
      label: tHistory("detail.sourceRecord"),
      value: hydratedItem.operation?.id ?? hydratedItem.id,
    },
    {
      label: tHistory("detail.sourceAssets"),
      value: hydratedItem.sourceAssetIds?.join(", ") || "-",
    },
  ];
  const gpuUsageText = gpuCost ? gpuUsage(gpuCost, locale, tHistory) : "";
  const gpuRows = gpuCost ? [
    { label: tHistory("detail.gpuEstimatedCost"), value: gpuCostAmount(gpuCost, locale, tHistory) },
    ...(gpuUsageText ? [{ label: tHistory("detail.gpuUsage"), value: gpuUsageText }] : []),
    ...(!batch && gpuCost.batch ? [{ label: tHistory("detail.gpuBatchCombo"), value: gpuCost.batch.comboKey }] : []),
  ] : [];
  const calculationRows = gpuCost ? [
    ...(gpuCost.usd !== null ? [{ label: tHistory("detail.gpuStoredCost"), value: tHistory("detail.gpuCostUsd", { amount: String(gpuCost.usd) }) }] : []),
    ...(gpuCost.rateUsdPerSecond !== null ? [{
      label: tHistory("detail.gpuRate"), value: tHistory("detail.gpuRateUsd", { amount: String(gpuCost.rateUsdPerSecond) }),
    }] : []),
    ...(gpuCost.rateVersion ? [{ label: tHistory("detail.gpuRateVersion"), value: gpuCost.rateVersion }] : []),
    ...(gpuCost.modalJobId ? [{ label: tHistory("detail.gpuModalJobId"), value: gpuCost.modalJobId }] : []),
    ...(gpuCost.batch?.modalBatchId ? [{ label: tHistory("detail.gpuModalBatchId"), value: gpuCost.batch.modalBatchId }] : []),
    ...(gpuCost.batch ? [{ label: tHistory("detail.gpuModalItemId"), value: gpuCost.batch.modalItemId }] : []),
  ] : [];

  const renderMediaPreview = ({
    label,
    url,
    type,
    empty,
    asset,
    assetId,
  }: {
    label: string;
    url: string | null;
    type: GenerationHistoryItem["type"];
    empty: string;
    asset?: MediaAssetDto;
    assetId?: string | null;
  }) => (
    <div className="rounded-xl border border-white/10 bg-black/18 p-3">
      <div className="mb-2 flex items-center justify-between gap-3 text-xs font-bold uppercase tracking-widest text-gray-500">
        <span>{label}</span>
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="text-[10px] font-semibold tracking-normal text-white/48 hover:text-primary"
          >
            {tHistory("detail.openAsset")}
          </a>
        ) : null}
      </div>
      {url ? (
        type === "audio" ? (
          <div className="flex min-h-24 items-center rounded-lg bg-black/45 p-3">
            <GenerationAudioPreview controls className="w-full" src={url} asset={asset} assetId={assetId} />
          </div>
        ) : type === "video" ? (
          <AppVideoPlayer
            controls
            className="h-36 w-full rounded-lg bg-black/45 object-contain"
            src={url}
          />
        ) : (
          <AppPreviewImage
            src={url}
            alt={label}
            loading="lazy"
            className="h-36 w-full rounded-lg bg-black/45 object-contain"
          />
        )
      ) : (
        <div className="flex h-24 items-center justify-center rounded-lg border border-dashed border-white/10 text-sm text-white/36">
          {empty}
        </div>
      )}
    </div>
  );



  const renderRows = (rows: Array<{ label: string; value: import("react").ReactNode }>) => (
    <dl className="grid gap-3 text-sm">
      {rows.map((row) => (
        <div
          key={row.label}
          className="grid grid-cols-[7rem_minmax(0,1fr)] items-start gap-3"
        >
          <dt className="text-white/42">{row.label}</dt>
          <dd className="min-w-0 break-words text-right font-semibold text-white">
            {row.value}
          </dd>
        </div>
      ))}
    </dl>
  );

  const appliedPreset = cinemaHistory.data?.promptPreset;
  const presetName = appliedPreset ? promptPresetDisplayName(appliedPreset, tPresets) : "";
  const promptTab = isText ? <div className="grid gap-5">
    {[{label:tHistory("detail.fullPrompt"),text:item.prompt},{label:tHistory("assistant.inputText"),text:item.inputText}].map(({label,text})=><AppDetailSection key={label} className="space-y-3 p-4">
      <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-medium">{label}</h3><AppButton type="button" size="icon-sm" variant="ghost" aria-label={tActions("copy")+" · "+label} disabled={!text} onClick={()=>text&&void copy(text)}><Copy className="size-4"/></AppButton></div>
      <AppExpandableText textValue={text??""} collapsedLines={4} showMoreLabel={tHistory("detail.showMore")} showLessLabel={tHistory("detail.showLess")} bodyClassName="whitespace-pre-wrap break-words text-sm leading-6">{text||"—"}</AppExpandableText>
    </AppDetailSection>)}
  </div> : item.origin === "edit" ? <AppPromptMessage>{tHistory("detail.promptNotUsed")}</AppPromptMessage> : (
    <div className="grid gap-5">

      {cinemaHistory.error && <AppPromptMessage>{tCinema("restoreFailed")}</AppPromptMessage>}
      {[
        ...(detail?.promptProvenance?.connectedPrompt != null ? [{ label: tHistory("detail.localPrompt"), text: detail.promptProvenance.localPrompt, preset: undefined, unavailable: undefined }] : []),
        { label: tHistory("detail.inputPrompt"), text: cinemaHistory.data?.inputPrompt ?? detail?.inputPrompt, preset: appliedPreset, unavailable: cinemaHistory.loading ? tHistory("detail.promptLoading") : tHistory("detail.inputPromptUnknown") },
        { label: tHistory("detail.fullPrompt"), text: hydratedItem.prompt },
      ].map(({ label, text, preset, unavailable }) => {
        const copyText = preset ? (text ?? "").slice(0, preset.tokenOffset) + "[" + presetName + "] " + (text ?? "").slice(preset.tokenOffset) : text;
        return <div key={label} className="grid gap-3">
        <div className="flex items-center justify-between gap-3 text-sm font-semibold text-white">
          <span>{label}</span>
          <AppButton type="button" variant="surface" size="sm" disabled={!copyText} onClick={() => copyText && copy(copyText)} className="h-8 rounded-lg px-2.5 text-xs">
            <Copy className="h-3.5 w-3.5" />{tActions("copy")}
          </AppButton>
        </div>
        <AppExpandableText textValue={copyText ?? ""} collapsedLines={4} showMoreLabel={tHistory("detail.showMore")} showLessLabel={tHistory("detail.showLess")}
          className="rounded-xl border border-white/10 bg-black/18 p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]" bodyClassName="text-sm leading-6 text-white/68">
          {preset ? <PromptPresetInputText preset={preset} text={text ?? ""} /> : text == null ? unavailable : text || tHistory("detail.noInputPrompt")}
        </AppExpandableText>
      </div>; })}

      {hydratedItem.referenceText ? (
        <div className="grid gap-3">
          <div className="text-sm font-semibold text-white">
            {tHistory("detail.referenceText")}
          </div>
          <AppExpandableText
            collapsedLines={3}
            showMoreLabel={tHistory("detail.showMore")}
            showLessLabel={tHistory("detail.showLess")}
            className="rounded-xl border border-white/10 bg-black/18 p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]"
            bodyClassName="text-sm leading-6 text-white/68"
          >
            {hydratedItem.referenceText}
          </AppExpandableText>
        </div>
      ) : null}
    </div>
  );

  const settingsTab = (
    <AppDetailSection className="p-4">
      {renderRows(settingsRows)}
      {!isText && cinemaHistory.data?.cinema && <CinemaHistoryDetails snapshot={cinemaHistory.data.cinema} />}
      {!isText && <HistoryRequestSettings parameters={detail?.requestParameters} loading={detailQuery.isLoading} error={detailQuery.isError} />}
    </AppDetailSection>
  );

  const metadataTab = (
    <AppDetailSection className="space-y-4 p-4">
      {batch && <div className="space-y-3">
        {renderRows([
          { label: tHistory("batch.id"), value: batch.batchId },
          { label: tHistory("batch.itemKey"), value: batch.comboKey },
          { label: tHistory("batch.positionLabel"), value: tHistory("batch.position", { position: batch.position + 1, total: batch.total }) },
          { label: tHistory("batch.attemptLabel"), value: String(batch.ordinal) },
        ])}
        {output && onViewAssetBatch
          ? <AppButton variant="surface" size="sm" type="button" onClick={() => onViewAssetBatch(batch.batchId)}>{tHistory("batch.viewAssets")}</AppButton>
          : <AppButton variant="surface" size="sm" asChild><Link href={(output ? "/assets" : "/history") + "?batchId=" + encodeURIComponent(batch.batchId)}>
          {tHistory(output ? "batch.viewAssets" : "batch.viewHistory")}
        </Link></AppButton>}
      </div>}
      {gpuRows.length > 0 && renderRows(gpuRows)}
      {calculationRows.length > 0 && (
        <details className="border-t border-white/10 pt-3 text-sm">
          <summary className="cursor-pointer rounded-sm text-white/70 focus-visible:outline-2 focus-visible:outline-offset-2">
            {tHistory("detail.gpuCalculation")}
          </summary>
          <div className="mt-3">{renderRows(calculationRows)}</div>
        </details>
      )}
      {renderRows(metadataRows)}
    </AppDetailSection>
  );

  const sourceRows = [
    { label: tHistory("detail.origin"), value: output?.origin === "upload" ? tHistory("origins.upload") : tHistory(`origins.${item.origin ?? (output?.origin === "media_operation" ? "edit" : "generation")}`) },
    { label: tHistory(record ? "detail.requestedAt" : "detail.recordedAt"), value: formatDateTime(record ? hydratedItem.createdAt : output?.createdAt) },
    ...(record ? [{ label: tHistory("detail.sourceRecord"), value: item.operation?.id ?? item.id }, { label: tHistory("detail.graphId"), value: formatFallback(item.graphId) }, ...(item.type==="assistant"?[{label:tHistory("detail.graphNodeId"),value:formatFallback(item.graphNodeId)}]:[]), { label: tHistory("detail.sourceAssets"), value: item.sourceAssetIds?.join(", ") || "-" }] : []),
  ];
  const provenance = <AppDetailSection className="p-4">{renderRows(sourceRows)}</AppDetailSection>;
  const renderPromptSources = (sources: PromptSource[]): import("react").ReactNode => <ul className="grid gap-2">
    {sources.map((source, index) => <li key={source.nodeId + ":" + source.portId + ":" + index} className="break-all text-xs text-white/65">
      <span>{source.nodeId} · {source.portId}</span>
      {source.executionId && <p>{tHistory("detail.sourceRecord")}: {source.executionId}</p>}
      {source.selectedItemId && <p>{tHistory("detail.selectedItem")}: {source.selectedItemId}</p>}
      {source.sources?.length ? <div className="mt-2 border-l border-white/10 pl-3">{renderPromptSources(source.sources)}</div> : null}
    </li>)}
  </ul>;
  const historyTab = isText ? <div className="grid gap-3">{provenance}</div> : (
    <div className="grid gap-3">
      {provenance}
      {detail?.promptProvenance?.sources.length ? <AppDetailSection className="p-4">
        <h3 className="mb-3 text-sm font-semibold">{tHistory("detail.promptSources")}</h3>
        {renderPromptSources(detail.promptProvenance.sources)}
      </AppDetailSection> : null}
      {detail && hydratedItem.graphNodeId && item.origin !== "edit" && !detail.promptProvenance
        ? <p className="text-xs text-white/45">{tHistory("detail.promptSourcesUnknown")}</p> : null}
      {inputMedia.length ? inputMedia.map((input, index) => <div key={input.role + ":" + input.sortOrder + ":" + index}>
        {renderMediaPreview({ label: `${tHistory(input.type === "video" ? "detail.inputVideo" : input.type === "audio" ? "detail.inputAudio" : "detail.inputImage")} · ${input.role} ${input.sortOrder + 1}`,
          url: input.url, type: input.type, assetId: input.assetId, empty: tHistory("detail.noInputAsset") })}
        {input.assetId && <p className="mt-1 break-all text-xs text-white/40">{tHistory("detail.assetId")}: {input.assetId}</p>}
      </div>) : <p className="text-sm text-white/40">{tHistory("detail.noInputAsset")}</p>}
      {hydratedItem.errorMessage ? (
        <div className="grid gap-2">
          <div className="text-sm font-semibold text-red-100">
            {tHistory("detail.errorMessage")}
          </div>
          <AppExpandableText
            collapsedLines={3}
            showMoreLabel={tHistory("detail.showMore")}
            showLessLabel={tHistory("detail.showLess")}
            className="rounded-xl border border-red-300/20 bg-red-500/10 p-4"
            bodyClassName="text-sm leading-6 text-red-50/80"
          >
            {hydratedItem.errorMessage}
          </AppExpandableText>
        </div>
      ) : null}
      {warningMessage ? (
        <div className="grid gap-2">
          <div className="text-sm font-semibold text-amber-100">
            {tHistory("detail.warningMessage")}
          </div>
          <AppExpandableText
            collapsedLines={3}
            showMoreLabel={tHistory("detail.showMore")}
            showLessLabel={tHistory("detail.showLess")}
            className="rounded-xl border border-amber-300/20 bg-amber-400/10 p-4"
            bodyClassName="text-sm leading-6 text-amber-50/80"
          >
            {warningMessage}
          </AppExpandableText>
        </div>
      ) : null}
      {hydratedItem.operation ? (
        <div className="grid gap-2 rounded-xl border border-white/10 bg-black/18 p-4">
          <div className="text-sm font-semibold text-white">
            {tHistory("detail.operationParameters")}
          </div>
          <p className="text-xs text-white/55">
            {hydratedItem.operation.type} · v
            {hydratedItem.operation.configVersion}
          </p>
          <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all text-[11px] leading-5 text-white/58">
            {JSON.stringify(hydratedItem.operation.parameters, null, 2)}
          </pre>
        </div>
      ) : null}
      {renderMediaPreview({
        label: resultLabel,
        url: hydratedItem.type === "image" ? thumbnailUrl ?? resultUrl : resultUrl ?? thumbnailUrl,
        type: hydratedItem.type,
        asset: output,
        assetId: output?.id ?? hydratedItem.assetId,
        empty: tHistory("detail.noResultAsset"),
      })}
    </div>
  );

  const tabs: AppTabItem[] = [{value:"prompt",label:tHistory("detail.tabPrompt"),content:promptTab},{value:"settings",label:tHistory("detail.tabSettings"),content:settingsTab},{value:"metadata",label:tHistory("detail.tabMetadata"),content:metadataTab},{value:"history",label:tHistory("detail.tabHistory"),content:historyTab}];
  return { item: hydratedItem, detailQuery, previewUrl, tabs: record ? tabs : tabs.map(tab => ({...tab,content:tab.value === "history" && output ? provenance : <p className="text-sm text-muted-foreground">{emptyLabel}</p>})) };
}
