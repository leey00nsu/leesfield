import { getToolTextHistory } from "@/server/history/editing-tool-history";
import { getAssistantHistoryItem } from "@/server/history/assistant-history";
import { getHistoryRecordItem } from "@/server/history/handlers/get-history";
import { getOwnedHistoryRecord, deleteOwnedHistoryRecord } from "@/server/history/history-record";
import { externalHistorySelectorSchema } from "@/shared/api/platform-contract";
import { getSession } from "@/server/auth/session";
import { jsonWithNoStore } from "@/server/http/response";
import { assertSessionMutationOrigin } from "@/server/http/request-origin";
import {
  GENERATION_OUTPUT_LIMITS,
  limitReadableStream,
} from "@/server/http/bounded-io";
import { requestRemoteStream } from "@/server/http/safe-remote";
import { historyPromptAuthoring } from "@/server/history/history-prompt-authoring";
import { historyAuthoringReferences, historyAuthoringOptions } from "@/server/history/history-authoring-references";
import { getExternalHistoryDetail } from "@/server/history/external-history-detail";
import { readHistoryGpuCost } from "@/server/history/history-gpu-cost";
import { readHistoryBatchRefs } from "@/server/history/history-batches";

export const dynamic = "force-dynamic";
type Context = {params: Promise<{historyId: string}>};
async function ownedRecord(request: Request, context: Context) {
  const session = await getSession();
  if (!session.isLoggedIn || !session.adminEmail) return { error: new Response(null, { status: 401 }) };
  const { historyId } = await context.params;
  const query = new URL(request.url).searchParams;
  const parsed = externalHistorySelectorSchema.safeParse({ type: query.get("type"), origin: query.get("origin") ?? undefined });
  if (!parsed.success) return { error: new Response(null, { status: 400 }) };
  return getOwnedHistoryRecord(session.adminEmail, historyId, parsed.data);
}
async function getObservedHandler(request: Request, context: Context) {
  const search=new URL(request.url).searchParams;
  if (search.get("type") === "text") {
    const session = await getSession(); if (!session.isLoggedIn || !session.adminEmail) return new Response(null, { status: 401 });
    if (search.get("origin") !== "edit" || !["item", "detail"].includes(search.get("view") ?? "")) return new Response(null, { status: 400 });
    const item = await getToolTextHistory(session.adminEmail, (await context.params).historyId);
    return item ? jsonWithNoStore({ item }) : new Response(null, { status: 404 });
  }
  if(search.get("type")==="assistant") {
    const session=await getSession();if(!session.isLoggedIn||!session.adminEmail)return new Response(null,{status:401});
    if(!["item","detail"].includes(search.get("view")??""))return new Response(null,{status:400});
    const item=await getAssistantHistoryItem(session.adminEmail,(await context.params).historyId);
    return item?jsonWithNoStore({item}):new Response(null,{status:404});
  }
  const result = await ownedRecord(request, context);
  if ("error" in result) return result.error;
  if (new URL(request.url).searchParams.get("view") === "detail") {
    if (!result.record) return new Response(null, { status: 404 });
    const detail = await getExternalHistoryDetail(result.ownerEmail, (await context.params).historyId, { type: result.type, origin: result.origin });
    if (!detail) return new Response(null, { status: 404 });
    if (!("requestId" in result.record)) return jsonWithNoStore(detail);
    const recordId = result.record.requestId;
    const [gpuCost, refs] = await Promise.all([
      readHistoryGpuCost(result.record, result.type),
      result.record.apiKeyId || ("batchId" in result.record && result.record.batchId)
        ? readHistoryBatchRefs(result.ownerEmail, [{ id: recordId, type: result.type }]) : null,
    ]);
    const batch = refs?.get(result.type + ":" + recordId);
    return jsonWithNoStore({ ...detail, ...(gpuCost ? { gpuCost } : {}), ...(batch ? { batch } : {}) });
  }
  if (new URL(request.url).searchParams.get("view") === "item") {
    const item = await getHistoryRecordItem(result.ownerEmail, (await context.params).historyId, {type:result.type,origin:result.origin});
    return item ? jsonWithNoStore({ item }) : new Response(null,{status:404});
  }
  if (new URL(request.url).searchParams.get("view") === "authoring") {
    if (!result.record || result.origin === "edit" || !("requestParams" in result.record)) return new Response(null, { status: 404 });
    const raw = result.record.requestParams;
    const cinema = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.cinema ?? null : null;
    try {
      const references = await historyAuthoringReferences(result.ownerEmail, result.type, result.record.modelKey, raw);
      const options = await historyAuthoringOptions(result.type, result.record.modelKey, raw);
      const authoring = historyPromptAuthoring(raw, result.record.prompt);
      return jsonWithNoStore({ cinema, ...authoring, prompt: result.record.prompt, model: result.record.modelKey, references, options });
    } catch { return new Response(null, { status: 404 }); }
  }
  if (!result.record || !result.url) return new Response(null, {status: 404});
  try {
    const url = new URL(result.url);
    if (!["http:", "https:"].includes(url.protocol)) return new Response(null, {status: 422});
    const maxBytes = GENERATION_OUTPUT_LIMITS[result.type as "image" | "video" | "audio"];
    const upstream = await requestRemoteStream(url.toString(), {
      timeoutMs: 120_000,
      maxRedirects: 3,
      maxBytes,
      signal: request.signal,
      allowInsecureHttp: process.env.NODE_ENV !== "production",
    });
    if (upstream.status < 200 || upstream.status >= 300) {
      await upstream.body.cancel().catch(() => undefined);
      return new Response(null, {status: 502});
    }
    const declared = Number(upstream.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await upstream.body.cancel().catch(() => undefined);
      return new Response(null, {status: 502});
    }
    const mime = upstream.headers["content-type"]?.split(";")[0] ?? "application/octet-stream";
    const extensions: Record<string,string> = {"image/png":"png", "image/jpeg":"jpg", "image/webp":"webp", "image/gif":"gif", "image/avif":"avif", "video/mp4":"mp4", "video/webm":"webm", "audio/mpeg":"mp3", "audio/wav":"wav", "audio/ogg":"ogg", "audio/flac":"flac"};
    const filename = "leesfield-" + result.type + "." + (extensions[mime] ?? "bin");
    return new Response(limitReadableStream(upstream.body, {
      maxBytes,
      signal: request.signal,
    }), {headers: {"Content-Type": mime, "Content-Disposition": 'attachment; filename="'+filename+'"', "Cache-Control": "private, no-store", "X-Content-Type-Options":"nosniff"}});
  } catch {return new Response(null, {status: 502});}
}
async function deleteObservedHandler(request: Request, context: Context) {
  const originError = assertSessionMutationOrigin(request);
  if (originError) return originError;
  const result = await ownedRecord(request, context);
  if ("error" in result) return result.error;
  return new Response(null, { status: await deleteOwnedHistoryRecord(result) });
}

import { withRequestObservability } from "@/server/observability/request-observability";
export const GET = withRequestObservability("/api/history/[historyId]", getObservedHandler);
export const DELETE = withRequestObservability("/api/history/[historyId]", deleteObservedHandler);
