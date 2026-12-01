import { modalExecutionLimitsSchema } from "@/shared/model-catalog/modal-comfyui-contract";
import { z } from "zod";
import { fileTypeFromBuffer } from "file-type";
import { resolveInputImageBuffer } from "@/server/shared/input-image-resolver";
import { measureProvider } from "@/server/observability/request-observability";
import { mediaUploadLimits } from "@/shared/media-assets/media-upload-limits.mjs";

export class ModalApiError extends Error {
 remoteStopped?:boolean;
 remoteStatus?:"completed"|"failed"|"cancelled";
 constructor(public code:string,public retryable=false, options?: ErrorOptions) {super(code, options);this.name="ModalApiError";}
}
export function modalConnection() {
 const value=process.env.MODAL_COMFY_URL, key=process.env.MODAL_COMFY_API_KEY;
 if(!value || !key) throw new ModalApiError("MODAL_NOT_CONFIGURED");
 let url:URL;
 try {url=new URL(value);} catch {throw new ModalApiError("MODAL_CONNECTION_INVALID");}
 if(url.protocol!=="https:" || !/^[a-z0-9-]+\.modal\.run$/.test(url.hostname) ||
  url.port || url.username || url.password || url.search || url.hash || url.pathname!=="/")
  throw new ModalApiError("MODAL_CONNECTION_INVALID");
 return {origin:url.origin,key};
}
export async function readModalBytes(response:Response,maxBytes:number,allowEmpty=false) {
 if(Number(response.headers.get("content-length"))>maxBytes) throw new ModalApiError("MODAL_RESPONSE_TOO_LARGE");
 if(!response.body){if(allowEmpty)return Buffer.alloc(0);throw new ModalApiError("MODAL_EMPTY_RESPONSE");}
 const reader=response.body.getReader(), chunks:Uint8Array[]=[];
 let size=0;
 try {
  while(true) {
   const {done,value}=await reader.read(); if(done) break;
   size+=value.byteLength;
   if(size>maxBytes) throw new ModalApiError("MODAL_RESPONSE_TOO_LARGE");
   chunks.push(value);
  }
 } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
 if(!size&&!allowEmpty) throw new ModalApiError("MODAL_EMPTY_RESPONSE");
 return Buffer.concat(chunks);
}
export function createModalClient(timeoutMs=30_000, options: Partial<z.infer<typeof modalExecutionLimitsSchema>> = {}, signal?:AbortSignal) {
 const limits=modalExecutionLimitsSchema.parse(options);
 const connection=modalConnection();
 const deadline=Date.now()+timeoutMs;
 const remaining=()=>Math.max(1,deadline-Date.now());
 async function requestUnobserved(path:string,init:RequestInit={},limit=2*1024*1024,allowEmpty=false) {
  if(!/^\/(health|api\/(workflows|jobs|uploads))(\/[-a-zA-Z0-9_]+)*$/.test(path)) throw new ModalApiError("MODAL_PATH_INVALID");
  const requestLimit=path.startsWith("/api/uploads/") && init.method==="POST"?limits.upload_timeout_ms:limits.request_timeout_ms;
  const timer=AbortSignal.timeout(init.method==="DELETE"?30_000:Math.min(remaining(),requestLimit));
  try {
   const response=await fetch(connection.origin+path,{
    ...init, headers:{...init.headers,Authorization:"Bearer "+connection.key},
    redirect:"error",signal:signal&&init.method!=="DELETE"?AbortSignal.any([timer,signal]):timer,
   });
   if(!response.ok) {
    await response.body?.cancel();
    throw new ModalApiError("MODAL_HTTP_"+response.status,response.status===429 || response.status>=500);
   }
   return {bytes:await readModalBytes(response,limit,allowEmpty),mime:response.headers.get("content-type")?.split(";")[0].toLowerCase()};
  } catch(error) {
   if(error instanceof ModalApiError) throw error;
   throw new ModalApiError(timer.aborted?"MODAL_TIMEOUT":"MODAL_NETWORK",true,{cause:error});
  }
 }
  async function request(path:string,init:RequestInit={},limit=2*1024*1024,allowEmpty=false) {
   return measureProvider("modal", () => requestUnobserved(path, init, limit,allowEmpty));
  }
 async function json(path:string,init:RequestInit={}) {
  const result=await request(path,init);
  try {return JSON.parse(result.bytes.toString()) as unknown;} catch(error) {throw new ModalApiError("MODAL_RESPONSE_INVALID",false,{cause:error});}
 }
 return {
  origin:connection.origin,json,
  async upload(source:string,media:"image"|"video"|"audio"="image",idempotencyKey?:string) {
   const input=await resolveInputImageBuffer(source,{invalidErrorCode:"MODAL_INPUT_INVALID",tooLargeErrorCode:"MODAL_INPUT_TOO_LARGE",timeoutMs:Math.min(remaining(),limits.upload_timeout_ms),maxBytes:Math.min(limits.max_input_bytes,mediaUploadLimits()[media])});
   const file=await fileTypeFromBuffer(input.buffer);
   if(!file || !file.mime.startsWith(media+"/") || normalizeModalMime(file.mime)!==normalizeModalMime(input.mime)) throw new ModalApiError("MODAL_IMAGE_INVALID");
   const form=new FormData();
   form.append("file",new Blob([new Uint8Array(input.buffer)],{type:file.mime}),"input."+file.ext);
   const result=z.object({name:z.string().regex(/^[a-zA-Z0-9_.-]+$/).max(160),media_type:z.literal(media)}).parse(await json("/api/uploads/"+media,{method:"POST",headers:idempotencyKey?{"Idempotency-Key":idempotencyKey}:undefined,body:form}));
   if(result.name==="." || result.name==="..") throw new ModalApiError("MODAL_UPLOAD_INVALID");
   return result.name;
  },
  async download(jobId:string,index:number|string,media:"image"|"video"|"audio"|"text",limit:number) {
   const {bytes,mime}=await request("/api/jobs/"+jobId+"/assets/"+index,{},limit,media==="text");
   if(media==="text") {
    if(mime!=="text/plain")throw new ModalApiError("MODAL_OUTPUT_MEDIA");
    try{new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{throw new ModalApiError("MODAL_OUTPUT_TEXT_INVALID");}
    return {buffer:bytes,contentType:mime,bytes:bytes.length};
   }
   const file=await fileTypeFromBuffer(bytes);
   if(!file || normalizeModalMime(file.mime)!==normalizeModalMime(mime??"") || !file.mime.startsWith(media+"/")) throw new ModalApiError("MODAL_OUTPUT_MEDIA");
   return {buffer:bytes,contentType:normalizeModalMime(file.mime),bytes:bytes.length};
  },
 };
}
export type ModalClient=ReturnType<typeof createModalClient>;
function normalizeModalMime(value:string){return ({"audio/x-wav":"audio/wav","audio/wave":"audio/wav","audio/x-flac":"audio/flac","audio/mp3":"audio/mpeg"} as Record<string,string>)[value]??value;}
