import { useState } from "react";
import { Archive, ArrowUpRight, Layers } from "lucide-react";
import { useTranslations } from "next-intl";
import type { GenerationHistoryItem } from "@/entities/generation/model/types";
import {
  HistoryItem,
  HistoryItemSkeleton,
} from "@/features/generation-history/ui/history-item";
import { cn } from "@/shared/lib/utils";
import { AppMediaGallery, AppMediaGalleryEmpty, appMediaGalleryTileClassName } from "@/shared/ui/app-media-gallery";
import { AppPreviewImage } from "@/shared/ui/app-preview-image";

type BatchGroup = NonNullable<GenerationHistoryItem["batchGroup"]>;

type HistoryListProps = {
  items: GenerationHistoryItem[];
  autoplay?: boolean;
  fit?: "cover" | "contain";
  isLoading?: boolean;
  emptyMessage?: string;
  onDeleteItem?: (item: Pick<GenerationHistoryItem, "id" | "type">) => void;
  onSelectItem?: (item: GenerationHistoryItem) => void;
  onOpenBatch?: (group: BatchGroup) => void;
};

export function HistoryList({
  items,
  autoplay = true,
  fit = "cover",
  isLoading = false,
  emptyMessage,
  onDeleteItem,
  onSelectItem,
  onOpenBatch,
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
      {items.map((item) => item.batchGroup
        ? <HistoryBatchCard key={item.id} group={item.batchGroup} type={item.type}
            thumbnailUrl={item.thumbnailUrl} fit={fit} onOpen={onOpenBatch}/>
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

function HistoryBatchCard({ group, type, thumbnailUrl, fit, onOpen }: {
  group: BatchGroup;
  type: GenerationHistoryItem["type"];
  thumbnailUrl: string | null;
  fit: HistoryListProps["fit"];
  onOpen?: HistoryListProps["onOpenBatch"];
}) {
  const t = useTranslations("history");
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const previewUrl = thumbnailUrl === failedUrl ? null : thumbnailUrl;

  return (
    <button
      type="button"
      data-history-batch-id={group.id}
      aria-label={t("batch.open", { type: t(`types.${type}`), total: group.total })}
      disabled={!onOpen}
      onClick={() => onOpen?.(group)}
      className={cn(
        "group relative text-start enabled:cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        appMediaGalleryTileClassName,
      )}
    >
      <span aria-hidden="true" className="absolute inset-[0_0_10px_10px] border border-border bg-accent" />
      <span aria-hidden="true" className="absolute inset-[4px_4px_5px_5px] border border-border bg-muted" />
      <span aria-hidden="true" className="absolute inset-[8px_8px_0_0] grid place-items-center overflow-hidden border border-border bg-card group-hover:border-muted-foreground">
        {previewUrl ? (
          <AppPreviewImage
            src={previewUrl}
            className="absolute inset-0"
            style={{ objectFit: fit }}
            loading="lazy"
            showError={false}
            onError={() => setFailedUrl(previewUrl)}
          />
        ) : (
          <Layers className="size-7 text-muted-foreground" data-testid="history-batch-preview-fallback" />
        )}
        <span className="absolute end-1.5 top-1.5 rounded bg-black/85 px-1.5 py-0.5 text-xs font-semibold text-white">
          {t("batch.itemCount", { total: group.total })}
        </span>
        <span className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-1 bg-linear-to-t from-black/95 to-transparent px-2 pb-2 pt-6 text-xs font-semibold text-white sm:text-sm">
          {t("batch.groupLabel")}
          <ArrowUpRight className="size-3.5 shrink-0" />
        </span>
      </span>
    </button>
  );
}
