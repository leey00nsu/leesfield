import type { BinaryMediaOutput } from "@/server/media-assets/binary-media-output";
import { logSafeError } from "@/server/observability/request-observability";
import { createHash } from "node:crypto";
import { z } from "zod";
import { modalConfigSchema, modalManagedConfigSchema, modalManagedInputContract, modalExecutionLimits, type ModalManagedConfig } from "@/shared/model-catalog/modal-comfyui-contract";
import { TOOL_TEXT_MAX_BYTES } from "@/shared/editing-tools/tool-contract";
import { gradioInputValues } from "@/shared/model-catalog/gradio-contract";
import { prepareModalWorkflowInputs } from "./workflow-inputs";
import { GENERATION_OUTPUT_LIMITS, GENERATION_OUTPUT_MAX_TOTAL_BYTES } from "@/server/http/bounded-io";
import { createModalClient, ModalApiError, type ModalClient } from "./client";
import type { ModalJobRepository, ModalSubmission } from "./job-repository";
import { modalInputUploadBudget } from "./input-upload-policy";
import { recordModalGpuCosts } from "./gpu-cost-log";

const jobSchema=z.object({id:z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128),status:z.enum(["pending","in_progress","completed","failed","cancelled"]),error:z.string().optional(),usage:z.unknown().optional()});
const assetsSchema=z.object({
 job_id:z.string(),
 assets:z.array(z.object({output_key:z.enum(["images","video","gifs","audio","files"]),id:z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),asset_id:z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),media_type:z.enum(["image","video","audio","text"]).optional(),role:z.enum(["result","preview"]).optional(),output_name:z.string().max(128).optional(),node_id:z.string().max(128).optional()})),
 pagination:z.object({has_more:z.literal(false)}),
});
function responseContract<T>(schema:z.ZodType<T>, value:unknown, stage:string):T {
 const parsed=schema.safeParse(value);
 if(!parsed.success) {
  throw new ModalApiError("MODAL_"+stage+"_RESPONSE_INVALID",false,{cause:parsed.error});
 }
 return parsed.data;
}
function stable(value:unknown):unknown {
 if(Array.isArray(value)) return value.map(stable);
 if(value && typeof value==="object") return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)]));
 return value;
}
type ModalExecutionDependencies={client?:ModalClient;sleep?:(ms:number)=>Promise<void>;now?:()=>number;random?:()=>number;signal?:AbortSignal};
export async function executeModalWorkflow(
 configInput:unknown,payload:{prompt?:string;model?:string;dynamicParams?:Record<string,unknown>},requestId:string,
 repository:ModalJobRepository,dependencies:ModalExecutionDependencies={},
) {
 const result=await executeModalJob(configInput,payload,requestId,repository,{...dependencies,generationOnly:true});
 return {jobId:result.jobId,outputs:result.outputs.map(({buffer,contentType}):BinaryMediaOutput=>({buffer,contentType}))};
}
export async function executeModalJob(
 configInput:unknown,payload:{prompt?:string;model?:string;dynamicParams?:Record<string,unknown>},requestId:string,
 repository:ModalJobRepository,
 dependencies:ModalExecutionDependencies&{generationOnly?:boolean;outputNames?:readonly string[]}={},
) {
 const previous=await repository.find?.(requestId);
 const frozen=(previous?.submission as ModalSubmission|null)?.execution;
 const config:ModalManagedConfig=dependencies.generationOnly?modalConfigSchema.parse(frozen?.config??configInput):modalManagedConfigSchema.parse(frozen?.config??configInput);
 const selectedNames=dependencies.outputNames;
 if(selectedNames && (!selectedNames.length || new Set(selectedNames).size!==selectedNames.length || selectedNames.some(name=>
  !Object.values(config.workflow.outputs??{}).some(output=>output.role==="result"&&output.output_name===name))))throw new ModalApiError("MODAL_OUTPUT_SELECTION_INVALID");
 const contract=modalManagedInputContract(config.workflow);
 const values=frozen?.values??gradioInputValues(contract,payload);
 const limits=modalExecutionLimits(config);
 const outputMedia=config.workflow.output_media[0];
 const mediaOutputLimit=outputMedia==="text"?TOOL_TEXT_MAX_BYTES:GENERATION_OUTPUT_LIMITS[outputMedia];
 const totalOutputLimit=Math.min(limits.max_output_bytes,GENERATION_OUTPUT_MAX_TOTAL_BYTES);
 const client=dependencies.client??createModalClient(config.timeout_ms,{...limits,max_input_bytes:modalInputUploadBudget(config)},dependencies.signal);
 const now=dependencies.now??Date.now;
 const sleep=dependencies.sleep??(ms=>new Promise(resolve=>setTimeout(resolve,ms)));
 const random=dependencies.random??Math.random;
 if(frozen && frozen.origin!==client.origin)throw new ModalApiError("MODAL_REQUEST_ORIGIN_CHANGED");
 // Request IDs are allocated and authorized by the server. An existing remote
 // job is collected with its persisted contract; it is never submitted again.
 const fingerprint=previous?.jobId ? previous.fingerprint : createHash("sha256").update(JSON.stringify(stable({origin:client.origin,workflow:config.workflow,values}))).digest("hex");
 const record=await repository.acquire(requestId,fingerprint,config.timeout_ms+120_000);
 const deadline=now()+config.timeout_ms;
 let jobId=record.jobId;
 let phase="input.prepare";
 let submitAttempted=false;
 let terminalStatus: ModalApiError["remoteStatus"];
 let submission=record.submission as ModalSubmission|null;
 const recordCost = (job: z.infer<typeof jobSchema>) => dependencies.generationOnly
  ? recordModalGpuCosts(client.origin, [{
    requestId, jobId: job.id, workflowId: config.workflow_id, modelKey: payload.model, status: job.status, usage: job.usage,
  }]) : Promise.resolve();
 const remaining=()=>{if(dependencies.signal?.aborted)throw new ModalApiError("MODAL_ABORTED");if(now()>=deadline) throw new ModalApiError("MODAL_TIMEOUT");};
 async function retry<T>(fn:()=>Promise<T>):Promise<T> {
  for(let attempt=0;;attempt++) {
   remaining();
   try {return await fn();} catch(error) {
    if(!(error instanceof ModalApiError) || !error.retryable || attempt>=2) throw error;
    const baseDelay=1000*2**attempt;
    const jitter=Math.floor(Math.max(0,Math.min(250,baseDelay*0.25))*random());
    await sleep(Math.min(baseDelay+jitter,Math.max(1,deadline-now())));
   }
  }
 }
 const submit=()=>client.json("/api/workflows/"+config.workflow_id+"/jobs",{
  method:"POST",headers:{"Content-Type":"application/json","Idempotency-Key":"leesfield-"+requestId},body:JSON.stringify({inputs:submission?.inputs,advanced:submission?.advanced,...(config.workflow.version?{workflow_version:config.workflow.version,result_timeout_ms:limits.result_timeout_ms}:{})}),
 });
 try {
  if(!jobId) {
   if(!submission) {
    const inputs=await prepareModalWorkflowInputs(config,contract,values,(source,media,field,index)=>{
     phase="input.upload";
     return retry(()=>client.upload(source,media,`leesfield-${requestId}-${field}-${index}`));
    });
    submission={...inputs,execution:{config,values,origin:client.origin}};
    await repository.save(requestId,record.lease,{submission});
   }
   phase="job.submit";
   submitAttempted=true;
   const job=responseContract(jobSchema,await retry(submit),"SUBMIT");jobId=job.id;
   await repository.save(requestId,record.lease,{jobId});
  }
  while(true) {
   remaining();
   phase="job.poll";
   const job=responseContract(jobSchema,await retry(()=>client.json("/api/jobs/"+jobId)),"STATUS");
   if(job.id!==jobId) throw new ModalApiError("MODAL_JOB_MISMATCH");
   if(job.status==="completed") {
    terminalStatus=job.status;
    await recordCost(job);
    break;
   }
   if(job.status==="failed" || job.status==="cancelled") {
     terminalStatus=job.status;
    await recordCost(job);
    throw new ModalApiError(job.error==="OUTPUT_SYNC_TIMEOUT"?"MODAL_OUTPUT_SYNC_TIMEOUT":"MODAL_JOB_"+job.status.toUpperCase());
   }
   await sleep(Math.min(2500,Math.max(1,deadline-now())));
  }
  // Completed jobs may precede the proxy's history/Volume visibility. Never
  // resubmit generation when only the result is still being synchronized.
  const resultDeadline=Math.min(deadline,now()+limits.result_timeout_ms);
  const waitForResult=async()=>{
   if(now()>=resultDeadline) throw new ModalApiError("MODAL_OUTPUT_SYNC_TIMEOUT");
   await sleep(Math.min(2000,resultDeadline-now()));
  };
  let assets:z.infer<typeof assetsSchema>;
  for(;;) {
   remaining();
   phase="result.assets";
   assets=responseContract(assetsSchema,await retry(()=>client.json("/api/jobs/"+jobId+"/assets")),"ASSETS");
   if(assets.job_id!==jobId) throw new ModalApiError("MODAL_JOB_MISMATCH");
   if(assets.assets.length) break;
   await waitForResult();
  }
  if(assets.job_id!==jobId) throw new ModalApiError("MODAL_JOB_MISMATCH");
  if(assets.assets.length>limits.max_assets)throw new ModalApiError("MODAL_OUTPUT_COUNT_LIMIT");
  const required=selectedNames??config.workflow.required_outputs??[];
  if(required.some(name=>assets.assets.filter(asset=>asset.role!=="preview"&&asset.output_name===name).length!==1))throw new ModalApiError("MODAL_REQUIRED_OUTPUT_INVALID");
  const outputs:Array<BinaryMediaOutput&{outputName?:string;nodeId?:string;mediaType:typeof outputMedia}>=[];
  let bytes=0;
  for(const [index,asset] of assets.assets.entries()) {
   remaining();
   if(asset.role==="preview")continue;
   if(selectedNames && !selectedNames.includes(asset.output_name??""))continue;
   if(asset.media_type && asset.media_type!==outputMedia)throw new ModalApiError("MODAL_OUTPUT_MEDIA");
   // ComfyUI video nodes can publish MP4 in their "images" or "gifs" collection.
   // This key is not a MIME type; download validates the actual bytes and header.
   const compatibleKey = (outputMedia==="image"||outputMedia==="video")&&asset.output_key === "images" ||
    (outputMedia === "video" && ["video","gifs"].includes(asset.output_key)) ||
    outputMedia==="audio"&&asset.output_key==="audio" || outputMedia==="text"&&asset.output_key==="files";
   if (!compatibleKey) throw new ModalApiError("MODAL_OUTPUT_MEDIA");
  let result:Awaited<ReturnType<ModalClient["download"]>>;
  for(;;) {
   try {
     if(bytes>=totalOutputLimit) throw new ModalApiError("MODAL_OUTPUT_TOO_LARGE");
     phase="result.download";
     result=await retry(()=>client.download(jobId!,asset.asset_id??asset.id??index,outputMedia,Math.min(mediaOutputLimit,totalOutputLimit-bytes)));
     break;
    } catch(error) {
     if(!(error instanceof ModalApiError)) throw new ModalApiError("MODAL_DOWNLOAD_FAILED",false,{cause:error});
     if(error.code!=="MODAL_HTTP_404") throw error;
     await waitForResult();
    }
   }
   if(result.bytes>mediaOutputLimit || bytes+result.bytes>totalOutputLimit)throw new ModalApiError("MODAL_OUTPUT_TOO_LARGE");
   outputs.push({buffer:result.buffer,contentType:result.contentType,outputName:asset.output_name,nodeId:asset.node_id,mediaType:outputMedia});bytes+=result.bytes;
  }
  if(!outputs.length)throw new ModalApiError("MODAL_OUTPUT_EMPTY");
  return {outputs,jobId};
 } catch(error) {
  logSafeError("modal.execution.failed", error, { requestId, jobId: jobId ?? undefined, provider: "modal_comfyui", phase });
  // Reconcile an uncertain POST with the exact durable payload/key before cancellation.
  if(!jobId && submitAttempted && submission) {
   try {jobId=jobSchema.parse(await submit()).id;await repository.save(requestId,record.lease,{jobId});} catch {}
  }
   if(jobId && !terminalStatus) {
   try {
    const cancellation=dependencies.client??createModalClient(30_000,limits);
    await cancellation.json("/api/jobs/"+jobId,{method:"DELETE"});
     const status=jobSchema.parse(await cancellation.json("/api/jobs/"+jobId));
     if(status.id!==jobId || (status.status!=="failed" && status.status!=="cancelled" && status.status!=="completed"))
      throw new ModalApiError("MODAL_FAILED_CANCEL_UNCONFIRMED");
     terminalStatus=status.status;
     await recordCost(status);
   } catch(cancelError) {logSafeError("modal.cancel.failed",cancelError,{requestId,jobId,provider:"modal_comfyui",phase:"job.cancel"});const failure=new ModalApiError("MODAL_FAILED_CANCEL_UNCONFIRMED",false,{cause:error});failure.remoteStopped=false;throw failure;}
  }
   if(error instanceof ModalApiError) {
    error.remoteStopped=Boolean(terminalStatus)||!submitAttempted&&!jobId;
    error.remoteStatus=terminalStatus;
   }
  throw error;
 } finally {await repository.release(requestId,record.lease);}
}
