import { useState } from "react";
import { Archive } from "lucide-react";
import { useTranslations } from "next-intl";
import type { GenerationHistoryItem } from "@/entities/generation/model/types";
import {
  HistoryItem,
  HistoryItemSkeleton,
} from "@/features/generation-history/ui/history-item";
import { cn } from "@/shared/lib/utils";
import { AppMediaGallery, AppMediaGalleryEmpty, appMediaGalleryTileClassName } from "@/shared/ui/app-media-gallery";
import { AppButton } from "@/shared/ui/app-button";
import { useHistoryQuery, type UseHistoryQueryParams } from "../hook/use-history-query";

type GroupFilters = Pick<UseHistoryQueryParams, "model" | "prompt" | "sort" | "hidden" | "status">;

type HistoryListProps = {
  items: GenerationHistoryItem[];
  autoplay?: boolean;
  fit?: "cover" | "contain";
  isLoading?: boolean;
  emptyMessage?: string;
  onDeleteItem?: (item: Pick<GenerationHistoryItem, "id" | "type">) => void;
  onSelectItem?: (item: GenerationHistoryItem) => void;
  groupFilters?: GroupFilters;
};

export function HistoryList({
  items,
  autoplay = true,
  fit = "cover",
  isLoading = false,
  emptyMessage,
  onDeleteItem,
  onSelectItem,
  groupFilters,
}: HistoryListProps) {
  const tEmpty = useTranslations("history.empty");
  const resolvedEmptyMessage = emptyMessage ?? tEmpty("default");

  if (isLoading) {
    return (
      <AppMediaGallery>
        {Array.from({ length: 12 }).map((_, index) => (
          <HistoryItemSkeleton
            key={`history-skeleton-${index}`}
            className={appMediaGalleryTileClassName}
          />
        ))}
      </AppMediaGallery>
    );
  }

  if (items.length === 0) {
    return (
      <AppMediaGalleryEmpty icon={<Archive className="h-6 w-6 text-gray-500" />} title={tEmpty("title")} description={resolvedEmptyMessage} />
    );
  }

  return (
    <AppMediaGallery
      data-testid="history-gallery-grid"
    >
      {items.map((item) => item.batchGroup && groupFilters
        ? <HistoryBatchGroup key={item.id} item={item} filters={groupFilters} fit={fit} autoplay={autoplay}
            onSelectItem={onSelectItem} onDeleteItem={onDeleteItem}/>
        : (
        <HistoryItem
          key={`${item.origin ?? "generation"}-${item.type}-${item.id}`}
          item={item}
          autoplay={autoplay}
          fit={fit}
          onDeleted={onDeleteItem}
          onSelect={onSelectItem}
          className={cn("min-h-0", appMediaGalleryTileClassName)}
        />
      ))}
    </AppMediaGallery>
  );
}

function HistoryBatchGroup({ item, filters, ...listProps }: {
  item: GenerationHistoryItem; filters: GroupFilters;
} & Pick<HistoryListProps, "fit" | "autoplay" | "onSelectItem" | "onDeleteItem">) {
  const t = useTranslations("history.batch");
  const [open, setOpen] = useState(false);
  const group = item.batchGroup!;
  return <details className="col-span-full rounded-lg border border-border p-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer break-words text-sm">
      <span className="font-semibold">{t("groupTitle", { total: group.total })}</span>
      <span className="ml-2 text-muted-foreground">{t("matchingRuns", { count: group.matchingRuns })}</span>
      <code className="ml-2 break-all text-xs">{group.id}</code>
    </summary>
    {open && <BatchRuns batchId={group.id} type={item.type} filters={filters} {...listProps}/>}
  </details>;
}

function BatchRuns({ batchId, type, filters, ...listProps }: {
  batchId: string; type: GenerationHistoryItem["type"]; filters: GroupFilters;
} & Pick<HistoryListProps, "fit" | "autoplay" | "onSelectItem" | "onDeleteItem">) {
  const t = useTranslations("history");
  const query = useHistoryQuery({ ...filters, type, batchId, query: "", limit: 24 });
  const runs = query.data?.pages.flatMap(page => page.items) ?? [];
  return <div className="mt-3 space-y-3">
    {query.error ? <p role="alert">{query.error}</p> : <HistoryList items={runs} isLoading={query.isLoading} {...listProps}/>}
    {(query.hasNextPage || query.isError) && <AppButton size="sm" variant="surface"
      disabled={query.isFetching} onClick={() => void (query.isError && !query.isFetchNextPageError ? query.refetch() : query.fetchNextPage())}>
      {t(query.isError ? "batch.retry" : "batch.loadMore")}
    </AppButton>}
  </div>;
}
