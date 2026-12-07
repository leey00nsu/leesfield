import { MediaLibraryScreen } from "@/screens/media-library/ui/media-library-screen";
export const metadata = { title: "에셋 | leesfield" };
export default async function AssetsPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> } = {}) {
  const raw = (await searchParams)?.batchId;
  const batchId = typeof raw === "string" && /^[a-f0-9-]{36}$/i.test(raw) ? raw.toLowerCase() : undefined;
  return <MediaLibraryScreen key={batchId ?? "assets"} initialBatchId={batchId}/>;
}
