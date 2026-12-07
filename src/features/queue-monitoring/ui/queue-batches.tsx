"use client";

import { useId, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { z } from "zod";
import {
  consoleBatchStatuses,
  type ConsoleBatchDetail, type ConsoleBatchInput, type ConsoleBatchItem,
  type ConsoleBatchListItem, type ConsoleBatchMedia,
} from "@/shared/api/job-queue-batch-contract";
import type { ConsolePage } from "@/shared/api/job-queue-console-contract";
import { AppButton } from "@/shared/ui/app-button";
import { AppInput } from "@/shared/ui/app-input";
import { AppAudioPlayer } from "@/shared/ui/app-audio-player";
import { AppVideoPlayer } from "@/shared/ui/app-video-player";
import { VariantImage } from "@/shared/media-assets/variant-image";
import { useQueueConsole } from "../hook/use-queue-console";
import { useConsolePagination } from "../hook/use-console-pagination";
import { ConsoleError, ConsoleOperationReason, ConsolePagination, ConsoleTime } from "./console-common";
import { QueueTimeline } from "./queue-execution-summary";
import { ConsoleDuration } from "./queue-times";
import { BatchCostAttempts, BatchCostSummary } from "./queue-batch-cost";

export function QueueBatches({ onSelect }: { onSelect: (id: string) => void }) {
  const t = useTranslations("queueMonitoring");
  const [text, setText] = useState("");
  const [batchId, setBatchId] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const query = { batchId };
  const { cursors, setCursors } = useConsolePagination(query);
  const list = useQueueConsole<ConsolePage<ConsoleBatchListItem>>("batches", { ...query, cursor: cursors.at(-1) });
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = text.trim().toLowerCase();
    if (id && !z.uuid().safeParse(id).success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setBatchId(id || undefined);
  }
  return <section className="space-y-4" aria-label={t("tabs.batches")}>
    <form onSubmit={search} className="flex flex-wrap items-center gap-2">
      <AppInput aria-label={t("batch.id")} value={text} onChange={event => setText(event.target.value)}
        aria-invalid={invalid || undefined} placeholder={t("batch.id")} className="w-full sm:w-96"/>
      <AppButton type="submit" variant="surface">{t("batch.search")}</AppButton>
      <AppButton type="button" variant="ghost" disabled={!text && !batchId} onClick={() => { setText(""); setBatchId(undefined); setInvalid(false); }}>{t("batch.clearSearch")}</AppButton>
    </form>
    {invalid && <p role="alert" className="text-sm text-warning-foreground">{t("errors.input")}</p>}
    {list.isPending && <p role="status">{t("loading")}</p>}
    {list.isError && <ConsoleError error={list.error} stale={Boolean(list.data)} retry={() => void list.refetch()}/>}
    {list.data && <div className="overflow-hidden rounded-lg border border-border">
      {!list.data.items.length && <p className="p-4 text-sm text-muted-foreground">{t("batch.noBatches")}</p>}
      <ul className="divide-y divide-border">{list.data.items.map(batch => <li key={batch.id}>
        <button type="button" onClick={() => onSelect(batch.id)}
          className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left hover:bg-muted/30 focus-visible:outline-ring">
          <span className="min-w-0">
            <span className="block text-sm font-semibold">{t("batch.label", { media: t(`batch.media.${batch.mediaType}`), count: batch.itemCount })}</span>
            <code className="block break-all text-xs text-muted-foreground">{batch.id}</code>
          </span>
          <span className="text-xs text-muted-foreground">{batch.model} · <ConsoleTime value={batch.acceptedAt}/></span>
        </button>
      </li>)}</ul>
      <ConsolePagination page={cursors.length - 1} busy={list.isFetching}
        previous={() => setCursors(old => old.slice(0, -1))}
        next={list.data.nextCursor ? () => setCursors(old => [...old, list.data!.nextCursor!]) : null}/>
    </div>}
  </section>;
}

export function useConsoleBatch(batchId: string | null) {
  return useQueueConsole<ConsoleBatchDetail>(`batches/${batchId}`, {}, { enabled: !!batchId, poll: true });
}

function InputSettings({ values }: { values: ConsoleBatchInput }) {
  const t = useTranslations("queueMonitoring");
  const inputs = Object.entries(values);
  return inputs.length ? <dl className="grid grid-cols-2 gap-3 text-xs">
    {inputs.map(([key, value]) => <div key={key}>
      <dt className="text-muted-foreground">{t.has("batch.input." + key) ? t("batch.input." + key) : key}</dt>
      <dd>{String(value)}</dd>
    </div>)}
  </dl> : null;
}

export function QueueBatchOverview({ batch }: { batch: ConsoleBatchDetail }) {
  const t = useTranslations("queueMonitoring");
  const tBatch = useTranslations("history.batch");
  const active = batch.counts.waiting + batch.counts.queued + batch.counts.running + batch.counts.saving > 0;
  return <section className="space-y-4">
    <div>
      <h2 className="text-lg font-semibold">{t("batch.label", { media: t(`batch.media.${batch.mediaType}`), count: batch.itemCount })}</h2>
      <p className="mt-1 text-xs text-muted-foreground">{t("batch.id")} <code className="break-all">{batch.id}</code></p>
      <p className="text-xs text-muted-foreground">{batch.model}</p>
    </div>
    <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border p-4 text-xs">
      {consoleBatchStatuses.map(status => <div key={status}>
        <dt className="text-muted-foreground">{t("batch.status." + status)}</dt>
        <dd className="mt-1 text-sm font-medium tabular-nums">{batch.counts[status]}</dd>
      </div>)}
      <div><dt className="text-muted-foreground">{t("batch.savedResults")}</dt><dd>{batch.resultCount}</dd></div>
      <div><dt className="text-muted-foreground">{t("batch.totalDuration")}</dt>
        <dd><ConsoleDuration start={batch.acceptedAt} end={batch.resultsFinalizedAt}/></dd></div>
    </dl>
    {batch.cost && <BatchCostSummary cost={batch.cost}/>}
    <div className="flex flex-wrap gap-2">
      <AppButton variant="surface" size="sm" asChild><Link href={"/history?batchId=" + encodeURIComponent(batch.id)}>
        {tBatch("viewHistory")}
      </Link></AppButton>
      {batch.resultCount > 0 && <AppButton variant="surface" size="sm" asChild><Link href={"/assets?batchId=" + encodeURIComponent(batch.id)}>
        {tBatch("viewAssets")}
      </Link></AppButton>}
    </div>
    {Object.keys(batch.commonInput).length > 0 && <section className="space-y-2">
      <h3 className="text-sm font-semibold">{t("batch.commonInput")}</h3><InputSettings values={batch.commonInput}/>
    </section>}
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">{t("detailTabs.flow")}</h3>
      <QueueTimeline active={active} events={[
        { label: t("batch.receivedAt"), at: batch.acceptedAt },
        { label: t("batch.executionEndedAt"), at: batch.executionEndedAt },
        { label: t("batch.resultsFinalizedAt"), at: batch.resultsFinalizedAt },
      ]}/>
    </section>
  </section>;
}

export function QueueBatchItems({ batch, onJob }: { batch: ConsoleBatchDetail; onJob?: (id: string) => void }) {
  const t = useTranslations("queueMonitoring");
  const [input, setInput] = useState("");
  const [q, setQ] = useState("");
  const options = { id: batch.id, q };
  const { cursors, setCursors } = useConsolePagination(options);
  const items = useQueueConsole<ConsolePage<ConsoleBatchItem>>(`batches/${batch.id}/items`,
    { q, cursor: cursors.at(-1) }, { poll: !batch.resultsFinalizedAt });
  const inputId = useId();
  return <section className="space-y-3" aria-label={t("batch.items")}>
    <h3 className="text-sm font-semibold">{t("batch.items")}</h3>
    <div role="search" className="flex gap-2">
      <label htmlFor={inputId} className="sr-only">{t("batch.itemSearch")}</label>
      <AppInput id={inputId} type="search" value={input} onChange={event => setInput(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); setQ(input.trim()); } }}
        placeholder={t("batch.itemSearch")} maxLength={200}/>
      <AppButton type="button" variant="surface" size="sm" onClick={() => setQ(input.trim())}>{t("batch.search")}</AppButton>
    </div>
    {items.isPending && <p role="status">{t("loading")}</p>}
    {items.isError && <ConsoleError error={items.error} stale={Boolean(items.data)} retry={() => void items.refetch()}/>}
    {items.data && <div className="overflow-hidden rounded-lg border border-border">
      {!items.data.items.length && <p className="p-4 text-sm text-muted-foreground">{t("batch.noItems")}</p>}
      <ol className="divide-y divide-border">
        {items.data.items.map(item => <li key={item.id}><BatchItem item={item} media={batch.mediaType} onJob={onJob}/></li>)}
      </ol>
      <ConsolePagination page={cursors.length - 1} busy={items.isFetching}
        previous={() => setCursors(old => old.slice(0, -1))}
        next={items.data.nextCursor ? () => setCursors(old => [...old, items.data!.nextCursor!]) : null}/>
    </div>}
  </section>;
}

function BatchItem({ item, media, onJob }: {
  item: ConsoleBatchItem; media: ConsoleBatchMedia; onJob?: (id: string) => void;
}) {
  const t = useTranslations("queueMonitoring");
  const [expanded, setExpanded] = useState(false);
  const preview = item.outputs[0];
  return <details className="p-3" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer rounded text-xs font-medium focus-visible:outline-ring">
      <span>{t("batch.position", { position: item.position + 1 })} · {t("batch.status." + item.status)}</span>
      <code className="block break-all text-[11px] text-muted-foreground">{item.comboKey}</code>
      {item.prompt && <span className="line-clamp-2 break-words text-muted-foreground">{item.prompt}</span>}
      {preview && <span className="mt-2 flex items-center gap-2">
        {media === "image" && <VariantImage asset={preview} purpose="list" loading="lazy"
          alt="" className="size-12 rounded object-cover"/>}
        {t("outputsCount", { count: item.outputs.length })}
      </span>}
    </summary>
    {expanded && <div className="mt-3 space-y-3 text-xs">
      {item.prompt && <p className="whitespace-pre-wrap break-words">{item.prompt}</p>}
      <InputSettings values={item.input}/>
      {item.attempt && <p>{t("batch.attempt", { count: item.attempt })}</p>}
      {!!item.costAttempts?.length && <BatchCostAttempts attempts={item.costAttempts}/>}
      {item.failureCode && <ConsoleOperationReason code={item.failureCode}/>}
      {item.requestId && <p className="break-all">{t("requestId")} <code>{item.requestId}</code></p>}
      {item.requestId && <AppButton variant="surface" size="sm" asChild>
        <Link href={"/history?" + new URLSearchParams({ historyId: item.requestId, type: media })}>{t("batch.openRequest")}</Link>
      </AppButton>}
      {item.jobId && onJob && <AppButton variant="surface" size="sm" onClick={() => onJob(item.jobId!)}>{t("batch.openJob")}</AppButton>}
      {item.outputs.map(asset => <div key={asset.assetId} className="overflow-hidden rounded bg-muted/20">
        {media === "image" ? <VariantImage asset={asset} purpose="list" alt={t("resultPreview")} loading="lazy" className="max-h-48 w-full object-contain"/>
          : media === "video" ? <AppVideoPlayer src={asset.url} controls className="max-h-48 w-full object-contain"/>
            : <AppAudioPlayer src={asset.url} controls/>}
      </div>)}
    </div>}
  </details>;
}
