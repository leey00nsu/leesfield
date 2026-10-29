// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import workflows from "./fixtures/modal-workflows.json";
const mocks=vi.hoisted(()=>({execute:vi.fn(),json:vi.fn()}));
vi.mock("@/server/modal-comfyui/executor",()=>({executeModalJob:mocks.execute}));
vi.mock("@/server/modal-comfyui/job-repository",()=>({modalJobRepository:{}}));
vi.mock("@/server/modal-comfyui/client",async importOriginal=>{
 const original=await importOriginal<typeof import("@/server/modal-comfyui/client")>();
 return {...original,createModalClient:()=>({json:mocks.json})};
});
import { buildModalToolDraft, modalEditingToolProvider, validateModalTool } from "./modal-provider";
import { modalWorkflowSchema } from "@/shared/model-catalog/modal-comfyui-contract";

describe("Modal editing tool contracts",()=>{
 beforeEach(()=>{mocks.execute.mockReset();mocks.json.mockReset();});
 it("imports all three wire contracts with explicit semantic names and inactive defaults",()=>{
  const drafts=workflows.map(w=>buildModalToolDraft(w));
  expect(drafts.map(d=>({capability:d.capability,input:d.inputBinding,outputs:d.outputBindings,isActive:d.isActive}))).toEqual([
   {capability:"background_removal",input:"image",outputs:{foreground:"foreground"},isActive:false},
   {capability:"vocal_separation",input:"audio",outputs:{vocals:"vocals",instrumental:"instrumental"},isActive:false},
   {capability:"transcription",input:"audio",outputs:{transcript:"transcript"},isActive:false},
  ]);
  expect(drafts[2].defaults).toMatchObject({language:"ko",device:"gpu"});
  const form = modalEditingToolProvider.form!(drafts[2]);
  expect(form.inputs.find(field => field.name === "audio")).toMatchObject({ kind: "file", media: "audio" });
  expect(form.inputs.find(field => field.name === "language")?.choices).toEqual(expect.arrayContaining(["ko", "en"]));
  expect(form.inputs.find(field => field.name === "device")?.choices).toEqual(expect.arrayContaining(["gpu", "cpu"]));
  expect(modalWorkflowSchema.safeParse(workflows[2]).success).toBe(false);
 });
 it("rejects absent and duplicated semantic outputs and invalid input/default bindings",()=>{
  const w=workflows[2];
  expect(()=>buildModalToolDraft({...w,outputs:{"2":{role:"result"}},required_outputs:[]})).toThrow();
  expect(()=>buildModalToolDraft({...w,outputs:{"2":{role:"result",output_name:"transcript"},"3":{role:"result",output_name:"transcript"}}})).toThrow();
  const draft=buildModalToolDraft(w);
  expect(()=>validateModalTool({...draft,defaults:{language:"invalid"}})).toThrow();
  expect(()=>validateModalTool({...draft,defaults:{audio:"injected.wav"}})).toThrow();
  expect(()=>validateModalTool({...draft,inputBinding:"missing"})).toThrow();
  expect(()=>buildModalToolDraft(workflows[0],"transcription")).toThrow();
 });
 it("requires explicit matching capability for new imports and preserves validated legacy snapshots",()=>{
  const source=workflows[0];
  const {capability:_capability,...legacy}=source; void _capability;
  for(const raw of [legacy,{...source,capability:null},{...source,capability:"unknown"},{...source,capability:"transcription"}])expect(()=>buildModalToolDraft(raw)).toThrow();
  const draft=buildModalToolDraft(source);
  expect(validateModalTool({...draft,providerConfig:{...draft.providerConfig,workflow:legacy}}).capability).toBe("background_removal");
  for(const capability of [null,"transcription"])expect(()=>validateModalTool({...draft,providerConfig:{...draft.providerConfig,workflow:{...source,capability}}})).toThrow();
 });
 it("discovers only explicitly declared compatible tools and rejects direct import overrides",async()=>{
  const {capability:_capability,...legacy}=workflows[0]; void _capability;
  mocks.json.mockResolvedValue({workflows:[...workflows,{...workflows[0],capability:null},legacy,{...workflows[0],capability:"unknown"},{...workflows[0],capability:"transcription"}]});
  expect(await modalEditingToolProvider.discover!()).toEqual(workflows.map(w=>({id:w.id,name:w.name,capability:w.capability})));
  mocks.json.mockResolvedValue(workflows[0]);
  await expect(modalEditingToolProvider.importDraft!(workflows[0].id,"transcription")).rejects.toThrow();
  mocks.json.mockResolvedValue(legacy);
  await expect(modalEditingToolProvider.importDraft!(workflows[0].id)).rejects.toThrow();
 });
 it("imports foreground-only contracts and collects no mask from old registrations",async()=>{
  const source=workflows[0];
  const onlyForeground={...source,outputs:Object.fromEntries(Object.entries(source.outputs).filter(([,output])=>output.output_name==="foreground")),required_outputs:["foreground"]};
  const tool=buildModalToolDraft(onlyForeground);
  expect(tool.outputBindings).toEqual({foreground:"foreground"});
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGZUAAAAASUVORK5CYII=","base64");
  mocks.execute.mockResolvedValue({jobId:"job",outputs:[{outputName:"foreground",mediaType:"image",buffer:png,contentType:"image/png"}]});
  const legacy={...buildModalToolDraft(source),outputBindings:{foreground:"foreground",mask:"mask"}};
  expect((await modalEditingToolProvider.execute({tool:legacy,sourceUrl:"https://media.example/source.png",requestId:"background",signal:new AbortController().signal})).map(output=>output.name)).toEqual(["foreground"]);
  expect(mocks.execute.mock.calls[0][4]).toMatchObject({outputNames:["foreground"]});
  mocks.execute.mockResolvedValue({jobId:"job",outputs:[{outputName:"foreground",mediaType:"image",buffer:Buffer.from("broken"),contentType:"image/png"}]});
  await expect(modalEditingToolProvider.execute({tool,sourceUrl:"https://media.example/source.png",requestId:"broken",signal:new AbortController().signal})).rejects.toMatchObject({code:"TOOL_OUTPUT_IMAGE_INVALID"});
 });
 it("preserves a silent transcript and posts only fixed administrator defaults",async()=>{
  const tool=buildModalToolDraft(workflows[2]);
  mocks.execute.mockResolvedValue({jobId:"job",outputs:[{outputName:"transcript",mediaType:"text",buffer:Buffer.alloc(0),contentType:"text/plain"}]});
  const outputs=await modalEditingToolProvider.execute({tool,sourceUrl:"https://media.example/audio.wav",requestId:"fixed",signal:new AbortController().signal});
  expect(outputs).toEqual([{name:"transcript",kind:"text",text:""}]);
  expect(mocks.execute.mock.calls[0][1]).toEqual({dynamicParams:{audio:"https://media.example/audio.wav",device:"gpu",language:"ko"}});
 });
 it("does not accept a result under the wrong name or a broken UTF-8 transcript",async()=>{
  const tool=buildModalToolDraft(workflows[2]);
  const run=()=>modalEditingToolProvider.execute({tool,sourceUrl:"https://media.example/audio.wav",requestId:"fixed",signal:new AbortController().signal});
  mocks.execute.mockResolvedValue({jobId:"job",outputs:[{outputName:"other",mediaType:"text",buffer:Buffer.from("hello"),contentType:"text/plain"}]});
  await expect(run()).rejects.toMatchObject({code:"TOOL_OUTPUT_INVALID",stopped:true});
  mocks.execute.mockResolvedValue({jobId:"job",outputs:[{outputName:"transcript",mediaType:"text",buffer:Buffer.from([0xff]),contentType:"text/plain"}]});
  await expect(run()).rejects.toMatchObject({code:"TOOL_EXECUTION_FAILED",stopped:true});
 });
});
