"use client";
import { useLocale, useTranslations } from "next-intl";
import { ImageIcon, LoaderCircle } from "lucide-react";
import type { ConsoleJobDetail } from "@/shared/api/job-queue-console-contract";
import type { useMonitoringRequestDetail } from "@/features/monitoring-dashboard/hook/use-monitoring-dashboard";
import { VariantImage } from "@/shared/media-assets/variant-image";
import { AppVideoPlayer } from "@/shared/ui/app-video-player";
import { AppAudioPlayer } from "@/shared/ui/app-audio-player";
import { cn } from "@/shared/lib/utils";
import { ConsoleTime } from "./console-common";
import { ConsoleAttemptDuration, ConsoleDuration, cycleAdmission, cycleStart, waitingUntil } from "./queue-times";

export function QueueExecutionSummary({job}:{job:ConsoleJobDetail}) {
  const t=useTranslations("queueMonitoring");
  return <dl className="grid grid-cols-3 divide-x divide-border rounded-lg border border-border">
    <div className="p-3 sm:p-4"><dt className="text-[10px] text-muted-foreground sm:text-xs">{t("cycleWaiting")}</dt><dd className="mt-2 text-sm font-medium sm:text-xl"><ConsoleDuration start={cycleAdmission(job)} end={waitingUntil(job,job.sampledAt)}/></dd></div>
    <div className="p-3 sm:p-4"><dt className="text-[10px] text-muted-foreground sm:text-xs">{t("currentAttemptElapsed")}</dt><dd className="mt-2 text-sm font-medium sm:text-xl"><ConsoleAttemptDuration job={job} sampledAt={job.sampledAt}/></dd></div>
    <div className="p-3 sm:p-4"><dt className="text-[10px] text-muted-foreground sm:text-xs">{t("phase")}</dt><dd className="mt-2 break-words text-xs font-medium sm:text-sm">{t.has("phases."+job.phase)?t("phases."+job.phase):t.has("statuses."+job.phase)?t("statuses."+job.phase):t("unknown")}</dd></div>
  </dl>;
}

export function QueueJobFlow({job}:{job:ConsoleJobDetail}) {
  const t=useTranslations("queueMonitoring");
  const first=cycleStart(job);
  const events=[{label:t("admitted"),at:job.createdAt},
    ...(job.cycle>1?[{label:t("redriveAdmitted"),at:cycleAdmission(job)}]:[]),
    ...(first&&first!==job.attempt?.startedAt?[{label:t("cycleFirstStarted"),at:first}]:[]),
    ...(job.attempt?[{label:t("attemptStarted"),at:job.attempt.startedAt}]:[]),
    {label:t("localFinished"),at:job.attempt?.finishedAt??null}];
  return <QueueTimeline events={events} active={job.status==="active"} notice={job.status==="reconciliation_required"?t("remoteFinishUnknown"):undefined}/>;
}

export function QueueTimeline({events,active,notice}:{events:{label:string;at:string|null}[];active?:boolean;notice?:string}) {
  const t=useTranslations("queueMonitoring"),locale=useLocale();
  const latest=events.findLastIndex(event=>Boolean(event.at));
  const time=new Intl.DateTimeFormat(locale,{hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false});
  return <div className="space-y-6 rounded-lg border border-border p-5 sm:p-6">
    <ol aria-label={t("detailTabs.flow")} className="mx-1.25 flex pt-2">
      {events.map((event, index) => {
        const first = index === 0;
        const next = events[index + 1];
        // Half-width end columns align the outer points with the track edges.
        return <li key={event.label} aria-current={index === latest && active ? "step" : undefined}
          className={cn("relative min-w-0 pt-5 text-[11px]", first ? "flex-1 text-left" : next ? "flex-[2] text-center" : "flex-1 text-right")}>
          {next && <span data-timeline-connector="" aria-hidden="true"
            className={cn("absolute top-0 border-t-2", first ? "left-0 w-[200%]" : "left-1/2 w-full", next.at ? "border-data-accent" : "border-dashed border-border")}/>}
          <span data-timeline-point="" aria-hidden="true"
            className={cn("absolute -top-1 size-2.5 -translate-x-1/2 rounded-full",
              first ? "left-0" : next ? "left-1/2" : "left-full", event.at ? "bg-data-accent" : "bg-muted-foreground")}/>
          <div className={first ? "pr-1" : next ? "px-1" : "pl-1"}>
            <p className="break-words font-medium">{event.label}</p>
            <p className="mt-2 text-[10px] text-muted-foreground tabular-nums">{event.at ? time.format(new Date(event.at)) : !next && active ? t("statuses.active") : t("unknownTime")}</p>
          </div>
        </li>;
      })}
    </ol>
    <dl className="divide-y divide-border text-xs">{events.map(event=><div key={event.label} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-3 first:pt-0 last:pb-0"><dt>{event.label}</dt><dd className="text-muted-foreground"><ConsoleTime value={event.at}/></dd></div>)}</dl>
    {notice&&<p className="text-xs text-warning-foreground">{notice}</p>}
  </div>;
}

export function QueueResultSummary({job,query}:{job:ConsoleJobDetail;query:ReturnType<typeof useMonitoringRequestDetail>}) {
  const t=useTranslations("queueMonitoring");
  if(!["generate_image","generate_video","generate_audio"].includes(job.kind))return null;
  const detail=query.data,asset=detail?.assets[0];
  return <section aria-label={t("resultPreview")} className="space-y-3">
    <h3 className="text-sm font-semibold">{t("resultPreview")}</h3>
    <div className="space-y-3 rounded-lg border border-border p-4 sm:p-5">
      <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-muted-foreground"><span>{t("filters.model")} · {detail?.model??job.model??"—"}</span><span>{t("requestId")} · {job.requestId??"—"}</span></div>
      {detail?.errorMessage&&<p className="break-words text-sm text-destructive">{detail.errorMessage.slice(0,300)}</p>}
      {asset?<div className="overflow-hidden rounded-md bg-muted/20">{detail.type==="image"?<VariantImage asset={asset} alt={t("resultPreview")} className="max-h-60 w-full object-contain" loading="lazy"/>:detail.type==="video"?<AppVideoPlayer src={asset.url} controls className="max-h-60 w-full object-contain"/>:<div className="p-3"><AppAudioPlayer src={asset.url} controls className="w-full"/></div>}<p className="p-3 text-xs text-muted-foreground">{t("outputsCount",{count:detail.assets.length})}</p></div>:<div className="flex min-h-28 items-center justify-center gap-3 rounded-md bg-muted/20 text-muted-foreground">{job.status==="active"?<LoaderCircle className="size-5 animate-spin"/>:<ImageIcon className="size-6"/>}<span className="text-xs">{!job.requestId?t("resultMissing"):query.isError?t("resultError"):query.isPending?t("loading"):job.status==="active"?t("resultWaiting"):t("resultMissing")}</span></div>}
    </div>
  </section>;
}
