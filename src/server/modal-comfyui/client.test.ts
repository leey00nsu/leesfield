// @vitest-environment node
import {afterEach,describe,expect,it,vi} from "vitest";
import {createModalClient,modalConnection,readModalBytes} from "./client";
import { createModalBatchClient } from "./batch-client";
import { imageFormatFixtures } from "@/test-utils/image-format-fixtures";
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=","base64");
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
const setup=()=>{vi.stubEnv("MODAL_COMFY_URL","https://example.modal.run");vi.stubEnv("MODAL_COMFY_API_KEY","private-token");};
describe("Modal authenticated transport",()=>{
 it("accepts empty UTF-8 text but rejects invalid bytes and MIME",async()=>{
  setup();const fetch=vi.fn(async()=>new Response("",{headers:{"content-type":"text/plain"}}));vi.stubGlobal("fetch",fetch);
  expect((await createModalClient().download("job","text","text",81920)).buffer).toHaveLength(0);
  fetch.mockImplementation(async()=>new Response(new Uint8Array([255]),{headers:{"content-type":"text/plain"}}));
  await expect(createModalClient().download("job","text","text",81920)).rejects.toThrow("MODAL_OUTPUT_TEXT_INVALID");
  fetch.mockImplementation(async()=>new Response("hello",{headers:{"content-type":"text/html"}}));
  await expect(createModalClient().download("job","text","text",81920)).rejects.toThrow("MODAL_OUTPUT_MEDIA");
 });
 it("normalizes a WAV MIME alias after verifying the actual audio bytes",async()=>{
  setup();const wav=Buffer.alloc(48);wav.write("RIFF");wav.writeUInt32LE(40,4);wav.write("WAVE",8);wav.write("fmt ",12);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(48000,24);wav.writeUInt32LE(96000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write("data",36);wav.writeUInt32LE(4,40);
  vi.stubGlobal("fetch",vi.fn(async()=>new Response(wav,{headers:{"content-type":"audio/x-wav"}})));
  expect((await createModalClient().download("job","vocals","audio",1024)).contentType).toBe("audio/wav");
 });
 it("allows cold-start upload time while respecting the total deadline",async()=>{
  setup();
  const timeout=vi.spyOn(AbortSignal,"timeout");
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({name:"input.png",media_type:"image"})));
  await createModalClient(900_000).upload("data:image/png;base64,"+png.toString("base64"));
  expect(timeout).toHaveBeenLastCalledWith(120_000);
  await createModalClient(5_000).upload("data:image/png;base64,"+png.toString("base64"));
  expect(timeout.mock.lastCall![0]).toBeLessThanOrEqual(5_000);
 });
 it("rejects arbitrary destinations and credentials in URL",()=>{
  setup();
  for(const value of ["http://example.modal.run","https://example.modal.run.evil.com","https://127.0.0.1","https://user:pass@example.modal.run","https://example.modal.run/path","https://example.modal.run?key=secret"]) {
   vi.stubEnv("MODAL_COMFY_URL",value);expect(()=>modalConnection()).toThrow("CONNECTION_INVALID");
  }
 });
 it("uses same-origin server-built paths, blocks redirects and reads actual image bytes",async()=>{
  setup();const fetch=vi.fn(async()=>new Response(png,{headers:{"content-type":"image/png"}}));vi.stubGlobal("fetch",fetch);
  const c=createModalClient();
  expect(await c.download("job-1",0,"image",1024)).toEqual({buffer:png,contentType:"image/png",bytes:png.length});
  expect(fetch.mock.calls[0]).toEqual(["https://example.modal.run/api/jobs/job-1/assets/0",expect.objectContaining({redirect:"error",headers:{Authorization:"Bearer private-token"}})]);
  await expect(c.json("/api/jobs/../../health")).rejects.toThrow("PATH_INVALID");
  await expect(c.download("job",0,"video",1024)).rejects.toThrow("OUTPUT_MEDIA");
 });
 it("validates MP4 bytes independently of ComfyUI output collection names",async()=>{
  setup();
  const mp4=Buffer.from("000000186674797069736f6d0000020069736f6d69736f32","hex");
  vi.stubGlobal("fetch",vi.fn(async()=>new Response(mp4,{headers:{"content-type":"video/mp4"}})));
  expect(await createModalClient().download("job",0,"video",1024)).toEqual({buffer:mp4,contentType:"video/mp4",bytes:mp4.length});
  await expect(createModalClient().download("job",0,"image",1024)).rejects.toThrow("MODAL_OUTPUT_MEDIA");
  vi.stubGlobal("fetch",vi.fn(async()=>new Response(png,{headers:{"content-type":"video/mp4"}})));
  await expect(createModalClient().download("job",0,"video",1024)).rejects.toThrow("MODAL_OUTPUT_MEDIA");
 });
 it("uploads bytes, validates MIME and returns only validated filenames",async()=>{
  setup();let body:FormData|undefined;
  vi.stubGlobal("fetch",vi.fn(async(_url,init)=>{body=init.body;return Response.json({name:"input-123.png",media_type:"image"});}));
  const c=createModalClient();
  expect(await c.upload("data:image/png;base64,"+png.toString("base64"),"image","upload-key")).toBe("input-123.png");
  expect(await (body!.get("file") as Blob).arrayBuffer()).toEqual(png.buffer.slice(png.byteOffset,png.byteOffset+png.byteLength));
  expect((vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({"Idempotency-Key":"upload-key"});
  await expect(c.upload("data:image/jpeg;base64,"+png.toString("base64"))).rejects.toThrow("IMAGE_INVALID");
 });
 it.each([[429,true],[500,true],[503,true],[400,false]])("classifies upstream %s for retry policy",async(status,retryable)=>{
  setup();
  vi.stubGlobal("fetch",vi.fn(async()=>new Response("upstream",{status})));
  await expect(createModalClient().json("/api/workflows")).rejects.toMatchObject({
   code:"MODAL_HTTP_"+status,
   retryable,
  });
 });
 it("limits chunked and declared responses and sanitizes remote errors",async()=>{
  setup();
  await expect(readModalBytes(new Response(png),4)).rejects.toThrow("TOO_LARGE");
  await expect(readModalBytes(new Response(png,{headers:{"content-length":"9999"}}),4)).rejects.toThrow("TOO_LARGE");
  vi.stubGlobal("fetch",vi.fn(async()=>new Response("private-token",{status:401})));
  await expect(createModalClient().json("/api/workflows")).rejects.toThrow("MODAL_HTTP_401");
 });
});

describe("Modal batch transport", () => {
 const workflowId = "z-image-turbo-t2i";
 const submitPath = "/api/workflows/" + workflowId + "/batches";
 const statusPath = "/api/batches/batch-1";
 const requestId = "1e55fc87-c899-4bb6-ad87-dcde23a9bd92";
 const image = {
  asset_id: "image",
  output_name: "image",
  content_type: "image/png",
  role: "result",
  download_path: statusPath + "/items/" + requestId + "/assets/image",
 };
 const receipt = {
  batch_id: "batch-1", status_path: statusPath, workflow_id: workflowId, workflow_version: "v1",
  created_at: 100, status: "pending",
  counts: { total: 1, pending: 1, completed: 0, failed: 0 },
  items: [{ item_id: requestId, status: "pending" }],
 };

 it("sends the frozen body and accepts first submission and replay", async () => {
  setup();
  const fetch = vi.fn()
   .mockResolvedValueOnce(Response.json(receipt, { status: 202 }))
   .mockResolvedValueOnce(Response.json(receipt, { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const client = createModalBatchClient({});
  const body = JSON.stringify({ workflow_version: "v1", items: [{ item_id: requestId, inputs: { prompt: "udon" } }] });
  for (let i = 0; i < 2; i++) {
   expect(await client.submit(workflowId, submitPath, "same-key", body)).toEqual(receipt);
  }
  expect(fetch.mock.calls).toEqual(Array.from({ length: 2 }, () => [
   "https://example.modal.run" + submitPath,
   expect.objectContaining({
    method: "POST", body, redirect: "error",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "same-key", Authorization: "Bearer private-token" },
   }),
  ]));
 });

 it("collects the completed result of a partial batch by ID", async () => {
  setup();
  const complete = {
   ...receipt, status: "partial",
   counts: { total: 2, pending: 0, completed: 1, failed: 1 },
   items: [
    { item_id: "another-id", status: "failed", error: { code: "generation_failed", retryable: false } },
    { item_id: requestId, status: "completed", assets: [image] },
   ],
  };
  const fetch = vi.fn()
   .mockResolvedValueOnce(Response.json(complete))
   .mockResolvedValueOnce(new Response(png, { headers: { "content-type": "image/png" } }))
   .mockResolvedValueOnce(new Response("bad png", { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetch);
  const client = createModalBatchClient({});
  expect(await client.status(workflowId, receipt.batch_id, statusPath)).toEqual(complete);
  expect(await client.download(receipt.batch_id, requestId, image, 1024)).toEqual({ buffer: png, contentType: "image/png", bytes: png.length });
  await expect(client.download(receipt.batch_id, requestId, image, 1024)).rejects.toThrow("MODAL_OUTPUT_MEDIA");
  await expect(client.download(receipt.batch_id, "different-item", image, 1024)).rejects.toThrow("MODAL_BATCH_PATH_INVALID");
  expect(fetch.mock.calls[1]).toEqual([
   "https://example.modal.run" + image.download_path,
   expect.objectContaining({ headers: { Authorization: "Bearer private-token" } }),
  ]);
  expect(fetch).toHaveBeenCalledTimes(3);
 });

 it("rejects mismatched paths and preserves provider Retry-After", async () => {
  setup();
  const fetch = vi.fn()
   .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "60" } }))
   .mockResolvedValueOnce(Response.json({ ...receipt, status_path: "/api/batches/different-id" }));
  vi.stubGlobal("fetch", fetch);
  const client = createModalBatchClient({});
  await expect(client.status(workflowId, receipt.batch_id, "https://elsewhere.modal.run" + statusPath))
   .rejects.toThrow("MODAL_BATCH_PATH_INVALID");
  await expect(client.status(workflowId, receipt.batch_id, statusPath)).rejects.toMatchObject({
   code: "MODAL_HTTP_429", retryable: true, retryAfterMs: 60_000,
  });
  await expect(client.status(workflowId, receipt.batch_id, statusPath)).rejects.toThrow("MODAL_BATCH_RESPONSE_MISMATCH");
  expect(fetch).toHaveBeenCalledTimes(2);
 });

 it.each(imageFormatFixtures)("collects $mime without changing its bytes", async ({ mime, base64 }) => {
  setup();
  const bytes = Buffer.from(base64, "base64");
  const asset = { ...image, content_type: mime === "image/jpeg" ? "image/jpg" : mime };
  vi.stubGlobal("fetch", vi.fn()
   .mockResolvedValueOnce(Response.json(completedBatch([asset])))
   .mockResolvedValueOnce(new Response(new Uint8Array(bytes), { headers: { "content-type": mime + "; x-source=modal" } })));
  const client = createModalBatchClient({});
  const status = await client.status(workflowId, receipt.batch_id, statusPath);
  expect(status.items[0]!.assets![0]!.content_type).toBe(mime);
  expect(await client.download(receipt.batch_id, requestId, status.items[0]!.assets![0]!, 1024))
   .toEqual({ buffer: bytes, contentType: mime, bytes: bytes.length });
 });

 it.each([
  ["unsupported", [{ ...image, content_type: "image/svg+xml" }]],
  ["duplicate", [image, image]],
  ["missing", []],
  ["wrong path", [{ ...image, download_path: statusPath + "/items/other/assets/image" }]],
 ])("rejects a completed item with %s assets", async (_case, assets) => {
  setup();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(completedBatch(assets))));
  await expect(createModalBatchClient({}).status(workflowId, receipt.batch_id, statusPath)).rejects.toThrow("MODAL_BATCH_IMAGE_INVALID");
 });

 it.each([
  { claimed: "image/webp", header: "image/png", bytes: png },
  { claimed: "image/png", header: "image/webp", bytes: png },
  { claimed: "image/webp", header: "image/webp", bytes: png },
 ])("rejects a declaration, header or signature mismatch", async ({ claimed, header, bytes }) => {
  setup();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new Uint8Array(bytes), { headers: { "content-type": header } })));
  await expect(createModalBatchClient({}).download(receipt.batch_id, requestId, { ...image, content_type: claimed }, 1024))
   .rejects.toThrow("MODAL_OUTPUT_MEDIA");
 });

 function completedBatch(assets: Array<typeof image>) {
  return {
   ...receipt, status: "completed", counts: { total: 1, pending: 0, completed: 1, failed: 0 },
   items: [{ item_id: requestId, status: "completed", assets }],
  };
 }
});
