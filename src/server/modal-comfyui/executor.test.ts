// @vitest-environment node
import { describe,it,expect,vi } from "vitest";
import { executeModalWorkflow } from "./executor";
import { ModalApiError, type ModalClient } from "./client";
import type { ModalJobRepository, ModalJobRecord, ModalSubmission } from "./job-repository";
import { buildModalModelDraft } from "./importer";
import workflows from "./fixtures/workflows.json";
import toolWorkflows from "@/server/editing-tools/fixtures/modal-workflows.json";
import { buildModalToolDraft } from "@/server/editing-tools/modal-provider";
import { executeModalJob } from "./executor";
import { recordModalGpuCosts } from "./gpu-cost-log";

vi.mock("./gpu-cost-log", () => ({ recordModalGpuCosts: vi.fn(async () => {}) }));

function repository() {
 let row:ModalJobRecord|null=null;
 return {
  acquire:vi.fn(async(requestId:string,fingerprint:string)=>{
   if(row && row.fingerprint!==fingerprint) throw new ModalApiError("MODAL_REQUEST_CONFLICT");
   row??={requestId,fingerprint,submission:null,jobId:null,createdAt:new Date()};
   return {...row,lease:"lease"};
  }),
  save:vi.fn(async(_id:string,_lease:string,patch:{jobId?:string;submission?:ModalSubmission})=>{Object.assign(row!,patch);}),
  release:vi.fn(async()=>{}),
 } satisfies ModalJobRepository;
}
function client(status="completed",media="images") {
 return {
  origin:"https://test.modal.run",
  json:vi.fn(async(path:string,init?:RequestInit):Promise<unknown>=>{
   if(init?.method==="DELETE") return {id:"job",status:"cancelled"};
   if(path.endsWith("/assets")) return {job_id:"job",assets:[{output_key:media},{output_key:media}],pagination:{has_more:false}};
   return {id:"job",status};
  }),
  upload:vi.fn(async()=>"uploaded.png"),
  download:vi.fn(async(_id:string,index:number)=>({buffer:Buffer.from("data:"+index),contentType:"image/png",bytes:10})),
 } satisfies ModalClient;
}
const config=(id="krea2-t2i")=>buildModalModelDraft(workflows.find(w=>w.id===id)).providerConfig;
describe("Modal generation GPU accounting", () => {
 it.each(["completed", "failed", "cancelled"])("records usage for a confirmed %s job", async status => {
  vi.mocked(recordModalGpuCosts).mockClear();
  const c=client(), normal=c.json.getMockImplementation()!;
  const usage={gpu_type:"L40S",gpu_count:1,gpu_execution_seconds:3.42};
  c.json.mockImplementation(async(path,init)=>path==="/api/jobs/job"
   ? {id:"job",status,usage,executor:"modal-cpu"} : normal(path,init));
  const generation=executeModalWorkflow(config(),{prompt:"private",model:"krea"},"request",repository(),{client:c});
  if (status==="completed") await generation;
  else await expect(generation).rejects.toThrow("MODAL_JOB_"+status.toUpperCase());
  expect(recordModalGpuCosts).toHaveBeenCalledWith(c.origin, [{
   requestId:"request",jobId:"job",workflowId:"krea2-t2i",modelKey:"krea",status,usage,
  }]);
 });
 it("records no cost for a mismatched job ID", async () => {
  vi.mocked(recordModalGpuCosts).mockClear();
  const c=client(), normal=c.json.getMockImplementation()!;
  c.json.mockImplementation(async(path,init)=>path==="/api/jobs/job"&&!init?.method
   ? {id:"another-job",status:"completed",usage:{gpu_count:0}} : normal(path,init));
  await expect(executeModalWorkflow(config(),{prompt:"x"},"request",repository(),{client:c}))
   .rejects.toThrow("MODAL_FAILED_CANCEL_UNCONFIRMED");
  expect(recordModalGpuCosts).not.toHaveBeenCalled();
 });
});
describe("Modal named tool execution",()=>{
 it("keeps names and identities when instrumental precedes vocals",async()=>{
  const c=client(),normal=c.json.getMockImplementation()!;
  c.json.mockImplementation(async(path,init)=>path.endsWith("/assets")?{job_id:"job",assets:[
   {output_key:"audio",media_type:"audio",output_name:"instrumental",asset_id:"inst",node_id:"4"},
   {output_key:"audio",media_type:"audio",output_name:"vocals",asset_id:"voc",node_id:"3"},
  ],pagination:{has_more:false}}:normal(path,init));
  const result=await executeModalJob(buildModalToolDraft(toolWorkflows[1]).providerConfig,{dynamicParams:{audio:"https://media.example/input.wav"}},"audio-tool",repository(),{client:c});
  expect(result.outputs.map(o=>({name:o.outputName,node:o.nodeId,media:o.mediaType}))).toEqual([
   {name:"instrumental",node:"4",media:"audio"},{name:"vocals",node:"3",media:"audio"},
  ]);
  expect(c.download).toHaveBeenNthCalledWith(1,"job","inst","audio",expect.any(Number));
  expect(c.download).toHaveBeenNthCalledWith(2,"job","voc","audio",expect.any(Number));
 });
 it("accepts an empty text file while rejecting a missing or duplicated transcript before downloading",async()=>{
  const c=client(),normal=c.json.getMockImplementation()!;
  let names=["transcript"];
  c.json.mockImplementation(async(path,init)=>path.endsWith("/assets")?{job_id:"job",assets:names.map(output_name=>({output_key:"files",media_type:"text",output_name,asset_id:"text"})),pagination:{has_more:false}}:normal(path,init));
  c.download.mockResolvedValue({buffer:Buffer.alloc(0),bytes:0,contentType:"text/plain"});
  const conf=buildModalToolDraft(toolWorkflows[2]).providerConfig;
  const run=()=>executeModalJob(conf,{dynamicParams:{audio:"https://media.example/input.wav"}},"text-tool",repository(),{client:c});
  expect((await run()).outputs[0]).toMatchObject({outputName:"transcript",mediaType:"text",buffer:Buffer.alloc(0)});
  for(names of [["other"],["transcript","transcript"]]) {
   c.download.mockClear();await expect(run()).rejects.toMatchObject({remoteStopped:true});expect(c.download).not.toHaveBeenCalled();
  }
 });
 it("collects only foreground even when the frozen workflow required a now-absent mask",async()=>{
  const conf=buildModalToolDraft(toolWorkflows[0]).providerConfig,c=client(),normal=c.json.getMockImplementation()!;
  const foreground={output_key:"images",media_type:"image",output_name:"foreground",asset_id:"foreground-file"};
  let assets:unknown[]=[{output_key:"images",media_type:"image",output_name:"mask",asset_id:"mask-file"},foreground];
  c.json.mockImplementation(async(path,init)=>path.endsWith("/assets")?{job_id:"job",assets,pagination:{has_more:false}}:normal(path,init));
  const run=(repo:ModalJobRepository=repository())=>executeModalJob(conf,{dynamicParams:{image:"https://media.example/source.png"}},"foreground-tool",repo,{client:c,outputNames:["foreground"]});
  expect((await run()).outputs.map(output=>output.outputName)).toEqual(["foreground"]);
  expect(c.download).toHaveBeenCalledTimes(1);
  expect(c.download).toHaveBeenCalledWith("job","foreground-file","image",expect.any(Number));
  assets=[foreground];c.download.mockClear();c.json.mockClear();
  const frozen={requestId:"foreground-tool",fingerprint:"frozen",jobId:"job",createdAt:new Date(),submission:{inputs:{image:"uploaded.png"},advanced:{},execution:{config:conf,values:{image:"https://media.example/source.png"},origin:c.origin}}};
  const resume={find:async()=>frozen,acquire:async()=>({...frozen,lease:"lease"}),save:vi.fn(),release:vi.fn()};
  expect((await run(resume)).outputs).toHaveLength(1);
  expect(c.download).toHaveBeenCalledTimes(1);
  expect(c.upload).toHaveBeenCalledTimes(1); // Only the first new job uploaded an input.
  expect(c.json.mock.calls.every(([,init])=>!init?.method||init.method==="GET")).toBe(true);
  for(assets of [[],[foreground,foreground]]){
   if(!assets.length)assets=[{output_key:"images",output_name:"mask",asset_id:"mask-file"}];
   c.download.mockClear();await expect(run()).rejects.toMatchObject({code:"MODAL_REQUIRED_OUTPUT_INVALID",remoteStopped:true});expect(c.download).not.toHaveBeenCalled();
  }
 });
 it.each([false,true])("requires terminal evidence after tool cancellation (confirmed=%s)",async confirmed=>{
  const c=client("pending"),abort=new AbortController();let deleted=false;
  c.json.mockImplementation(async(_path,init)=>{
   if(init?.method==="DELETE"){deleted=true;return {id:"job",status:"pending"};}
   return {id:"job",status:deleted&&confirmed?"cancelled":"pending"};
  });
  const result=executeModalJob(buildModalToolDraft(toolWorkflows[2]).providerConfig,{dynamicParams:{audio:"https://media.example/input.wav"}},"cancel-tool",repository(),{client:c,signal:abort.signal,sleep:async()=>{abort.abort();}});
  await expect(result).rejects.toMatchObject(confirmed?{code:"MODAL_ABORTED",remoteStopped:true}:{code:"MODAL_FAILED_CANCEL_UNCONFIRMED",remoteStopped:false});
  expect(c.json.mock.calls.filter(([,init])=>init?.method==="POST")).toHaveLength(1);
 });
});
describe("Modal managed execution",()=>{
 it("retries an upload timeout before submitting exactly one GPU job",async()=>{
  const c=client(),r=repository();
  c.upload.mockRejectedValueOnce(new ModalApiError("MODAL_TIMEOUT",true));
  await executeModalWorkflow(config("krea2-identity-edit"),{prompt:"edit",dynamicParams:{image:"data:image/png;base64,test"}},"request",r,{client:c,sleep:async()=>{}});
  expect(c.upload).toHaveBeenCalledTimes(2);
  expect(c.json.mock.calls.filter(([,init])=>init?.method==="POST")).toHaveLength(1);
 });
 for(const id of ["krea2-t2i","minimax-h3-pdd-fl2va"]) it("submits and collects ordered "+id,async()=>{
  const c=client("completed",id==="krea2-t2i"?"images":"video"),r=repository();
  const result=await executeModalWorkflow(config(id),{prompt:"mountain"},"request",r,{client:c});
  expect(result.outputs.map(output=>output.buffer.toString())).toEqual(["data:0","data:1"]);
  expect(c.json.mock.calls[0][1]?.headers).toMatchObject({"Idempotency-Key":"leesfield-request"});
  const submitted=JSON.parse(c.json.mock.calls[0][1]!.body as string);
  expect(submitted.inputs.prompt).toBe("mountain");expect(submitted.advanced).toBeDefined();
  await executeModalWorkflow(config(id),{prompt:"mountain"},"request",r,{client:c});
  expect(c.json.mock.calls.filter(([,init])=>init?.method==="POST")).toHaveLength(1);
 });
 it.each(["images","gifs"])("collects completed video output under %s and reuses the existing GPU job",async media=>{
  const c=client("completed",media),r=repository();
  c.download.mockRejectedValueOnce(new ModalApiError("MODAL_OUTPUT_MEDIA"));
  await expect(executeModalWorkflow(config("minimax-h3-pdd-fl2va"),{prompt:"video"},"video-request",r,{client:c})).rejects.toThrow("MODAL_OUTPUT_MEDIA");
  c.json.mockClear();
  const result=await executeModalWorkflow(config("minimax-h3-pdd-fl2va"),{prompt:"video"},"video-request",r,{client:c});
  expect(result.outputs.map(output=>output.buffer.toString())).toEqual(["data:0","data:1"]);
  expect(c.download).toHaveBeenLastCalledWith("job",1,"video",expect.any(Number));
  expect(c.json.mock.calls.every(([,init])=>!init?.method || init.method==="GET")).toBe(true);
  expect(c.upload).not.toHaveBeenCalled();
 });
 it("collects gifs by asset identity and skips previews without weakening category checks",async()=>{
  const c=client(),normal=c.json.getMockImplementation()!;
  c.json.mockImplementation(async(p,i)=>p.endsWith("/assets")?{
   job_id:"job",assets:[
    {output_key:"images",id:"poster",media_type:"image",role:"preview"},
    {output_key:"gifs",id:"other-id",asset_id:"video-id",media_type:"video",role:"result"},
   ],pagination:{has_more:false},
  }:normal(p,i));
  await executeModalWorkflow(config("minimax-h3-pdd-fl2va"),{prompt:"x"},"r",repository(),{client:c});
  expect(c.download).toHaveBeenCalledTimes(1);
  expect(c.download).toHaveBeenCalledWith("job","video-id","video",expect.any(Number));
  c.download.mockClear();
  await expect(executeModalWorkflow(config(),{prompt:"x"},"r",repository(),{client:c})).rejects.toThrow("MODAL_OUTPUT_MEDIA");
  expect(c.download).not.toHaveBeenCalled();
 });
 it("durably retains uploaded filenames and reuses exact uncertain submission",async()=>{
  const c=client(),r=repository();let post=0;
  const normal=c.json.getMockImplementation()!;
  c.json.mockImplementation(async(path,init)=>{
   if(init?.method==="POST" && post++===0) throw new ModalApiError("MODAL_NETWORK",true);
   return normal(path,init);
  });
  const payload={prompt:"edit",dynamicParams:{image:"data:image/png;base64,test",advanced__cfg:1.2}};
  await executeModalWorkflow(config("krea2-identity-edit"),payload,"request",r,{client:c,sleep:async()=>{}});
  expect(c.upload).toHaveBeenCalledTimes(1);
  const posts=c.json.mock.calls.filter(([,init])=>init?.method==="POST");
  expect(posts[0][1]?.body).toBe(posts[1][1]?.body);
  expect(JSON.parse(posts[0][1]!.body as string)).toMatchObject({inputs:{image:"uploaded.png"},advanced:{cfg:1.2}});
  await expect(executeModalWorkflow(config("krea2-identity-edit"),{...payload,prompt:"changed"},"request",r,{client:c})).rejects.toThrow("CONFLICT");
 });
 it.each(["failed","cancelled"])("confirms %s after a transient poll failure",async status=>{
  const c=client(status),r=repository();
  c.json.mockResolvedValueOnce({id:"job",status:"pending"}).mockRejectedValueOnce(new ModalApiError("MODAL_HTTP_500",true));
  await expect(executeModalWorkflow(config(),{prompt:"x"},"request",r,{client:c,sleep:async()=>{}}))
    .rejects.toMatchObject({code:"MODAL_JOB_"+status.toUpperCase(),remoteStopped:true,remoteStatus:status});
  expect(c.json.mock.calls.filter(([,init])=>init?.method==="POST")).toHaveLength(1);
  expect(c.json.mock.calls.some(([,init])=>init?.method==="DELETE")).toBe(false);
  expect(r.release).toHaveBeenCalled();
 });
 it("times out pending jobs and cancels; cancellation failure stays explicit",async()=>{
  let time=0;const c=client("pending"),r=repository();
  await expect(executeModalWorkflow({...config(),timeout_ms:1000},{prompt:"x"},"request",r,{client:c,now:()=>time,sleep:async(ms)=>{time+=ms;}}))
   .rejects.toMatchObject({code:"MODAL_FAILED_CANCEL_UNCONFIRMED",remoteStopped:false});
  expect(c.json.mock.calls.some(([,init])=>init?.method==="DELETE")).toBe(true);
  expect(c.json).toHaveBeenLastCalledWith("/api/jobs/job");
  time=0;const normal=c.json.getMockImplementation()!;
  c.json.mockImplementation(async(p,i)=>{if(i?.method==="DELETE")throw new Error("secret");return normal(p,i);});
  await expect(executeModalWorkflow({...config(),timeout_ms:1000},{prompt:"x"},"request",r,{client:c,now:()=>time,sleep:async(ms)=>{time+=ms;}})).rejects.toThrow("CANCEL_UNCONFIRMED");
 });
 it.each(["job","other"])("only trusts a post-cancel terminal GET for the same job (%s)",async returnedId=>{
  let time=0, cancelled=false;const c=client("pending");
  c.json.mockImplementation(async(_path,init)=>{
   if(init?.method==="DELETE"){cancelled=true;return {id:"job",status:"cancelled"};}
   return cancelled?{id:returnedId,status:"cancelled"}:{id:"job",status:"pending"};
  });
  await expect(executeModalWorkflow({...config(),timeout_ms:1000},{prompt:"x"},"request",repository(),
    {client:c,now:()=>time,sleep:async(ms)=>{time+=ms;}})).rejects.toMatchObject(returnedId==="job"
      ? {code:"MODAL_TIMEOUT",remoteStopped:true,remoteStatus:"cancelled"}
      : {code:"MODAL_FAILED_CANCEL_UNCONFIRMED",remoteStopped:false});
 });
 it("rejects empty, mismatched and incomplete output lists",async()=>{
  for(const assets of [[],[{output_key:"audio"}]]) {
   const c=client();const normal=c.json.getMockImplementation()!;
   c.json.mockImplementation(async(p,i)=>p.endsWith("/assets")?{job_id:"job",assets,pagination:{has_more:false}}:normal(p,i));
   let time=0;
   await expect(executeModalWorkflow(config(),{prompt:"x"},"r",repository(),{client:c,now:()=>time,sleep:async ms=>{time+=ms;}})).rejects.toThrow();
   expect(c.download).not.toHaveBeenCalled();
  }
 });
 it("waits for delayed assets and temporary download 404 without resubmitting",async()=>{
  const c=client(),normal=c.json.getMockImplementation()!;let lists=0,time=0;
  c.json.mockImplementation(async(p,i)=>p.endsWith("/assets") && lists++===0
   ? {job_id:"job",assets:[],pagination:{has_more:false}} : normal(p,i));
  c.download.mockRejectedValueOnce(new ModalApiError("MODAL_HTTP_404"));
  const result=await executeModalWorkflow(config(),{prompt:"x"},"r",repository(),{client:c,now:()=>time,sleep:async ms=>{time+=ms;}});
  expect(result.outputs.map(output=>output.buffer.toString())).toEqual(["data:0","data:1"]);
  expect(time).toBe(4000);
  expect(c.json.mock.calls.filter(([,i])=>i?.method==="POST")).toHaveLength(1);
  expect(c.json.mock.calls.some(([,i])=>i?.method==="DELETE")).toBe(false);
 });
 it("bounds permanently empty results and distinguishes malformed responses",async()=>{
  for(const malformed of [false,true]) {
   const c=client(),normal=c.json.getMockImplementation()!;let time=0;
   c.json.mockImplementation(async(p,i)=>p.endsWith("/assets")
    ? {job_id:"job",assets:malformed?"wrong":[],pagination:{has_more:false}} : normal(p,i));
   await expect(executeModalWorkflow(config(),{prompt:"x"},"r",repository(),{client:c,now:()=>time,sleep:async ms=>{time+=ms;}}))
    .rejects.toThrow(malformed?"MODAL_ASSETS_RESPONSE_INVALID":"MODAL_OUTPUT_SYNC_TIMEOUT");
   expect(time).toBe(malformed?0:60_000);
   expect(c.json.mock.calls.some(([,i])=>i?.method==="DELETE")).toBe(false);
  }
 });
 it("reuses durable submission after process loss before remote ID is saved",async()=>{
  const r=repository(),c=client();
  const original=r.save.getMockImplementation()!;
  let fail=true;
  r.save.mockImplementation(async(id,lease,patch)=>{if(patch.jobId && fail){fail=false;throw new Error("db down");}await original(id,lease,patch);});
  await expect(executeModalWorkflow(config(),{prompt:"x"},"r",r,{client:c})).rejects.toThrow("db down");
  await executeModalWorkflow(config(),{prompt:"x"},"r",r,{client:c});
  const posts=c.json.mock.calls.filter(([,i])=>i?.method==="POST");
  expect(posts).toHaveLength(2);expect(posts[0][1]?.body).toBe(posts[1][1]?.body);
 });
 it("records failed response validation with request, remote job and issue paths",async()=>{
  const sink=vi.spyOn(console,"error").mockImplementation(()=>undefined);
  const c=client(),r=repository();
  c.json.mockImplementation(async(path:string,init?:RequestInit)=>{
    if(init?.method==="DELETE")return{id:"job",status:"cancelled"};
    if(path.endsWith("/assets"))return{job_id:"job",assets:[{output_key:"private-response"}],pagination:{has_more:false}};
    return{id:"job",status:"completed"};
  });
  await expect(executeModalWorkflow(config(),{prompt:"private-prompt"},"request-log",r,{client:c})).rejects.toMatchObject({
    code:"MODAL_ASSETS_RESPONSE_INVALID",cause:expect.objectContaining({name:"ZodError"}),
  });
  const line=String(sink.mock.calls[0]?.[0]);
  expect(JSON.parse(line)).toMatchObject({
    event:"modal.execution.failed",requestId:"request-log",jobId:"job",phase:"result.assets",
    error:{code:"MODAL_ASSETS_RESPONSE_INVALID",cause:{type:"ZodError",issues:expect.arrayContaining([expect.objectContaining({path:["assets",0,"output_key"]})])}},
  });
  expect(line).not.toMatch(/private-response|private-prompt/);
  sink.mockRestore();
 });
});
