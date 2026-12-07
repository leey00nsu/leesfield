"use client";

import { useLocale, useTranslations } from "next-intl";
import type { ConsoleBatchCost, ConsoleBatchCostAttempt } from "@/shared/api/job-queue-batch-contract";

function useBatchCostLabel() {
  const locale = useLocale();
  const t = useTranslations("queueMonitoring.batch.cost");
  const formatter = new Intl.NumberFormat(locale, { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  return (usd: number | null, status: ConsoleBatchCostAttempt["status"]) => {
    if (usd === null) return t(status === "estimated" || status === "no_gpu" ? "unknown" : status);
    if (status === "no_gpu") return t("no_gpu");
    const small = usd > 0 && usd < 0.0001;
    return t(small ? "smallUsd" : "usd", { amount: formatter.format(small ? 0.0001 : usd) });
  };
}

export function BatchCostSummary({ cost }: { cost: ConsoleBatchCost }) {
  const t = useTranslations("queueMonitoring.batch.cost");
  const label = useBatchCostLabel();
  const partial = cost.measured > 0 && cost.measured < cost.total;
  const status = !cost.total ? "not_applicable"
    : cost.usd === null ? cost.unknown ? "unknown" : "pending"
      : cost.measured === cost.total && cost.noGpu === cost.total ? "no_gpu" : "estimated";
  return <section className="space-y-1 rounded-lg border border-border p-4" aria-label={t("heading")}>
    <h3 className="text-sm font-semibold">{t(partial ? "subtotal" : "heading")}</h3>
    <p className="text-lg font-medium tabular-nums">{label(cost.usd, status)}</p>
    {cost.total > 0 && <p className="text-xs text-muted-foreground">
      {t("coverage", { measured: cost.measured, total: cost.total })}
      {cost.pending > 0 && <> · {t("pendingCount", { count: cost.pending })}</>}
      {cost.unknown > 0 && <> · {t("unknownCount", { count: cost.unknown })}</>}
    </p>}
  </section>;
}

export function BatchCostAttempts({ attempts }: { attempts: ConsoleBatchCostAttempt[] }) {
  const t = useTranslations("queueMonitoring.batch.cost");
  const label = useBatchCostLabel();
  return <dl className="space-y-1 rounded border border-border p-2">
    {attempts.map(attempt => <div key={attempt.ordinal} className="flex flex-wrap items-baseline justify-between gap-x-2">
      <dt>{t("attempt", { ordinal: attempt.ordinal })}{attempt.reused && <> · {t("reused")}</>}</dt>
      <dd>{label(attempt.usd, attempt.status)}</dd>
    </div>)}
  </dl>;
}
