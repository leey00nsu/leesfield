// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
vi.mock("@/server/model-catalog/catalog-service",()=>({getModelCatalog:vi.fn()}));
import workflows from "./fixtures/workflows.json";
import { buildModalModelDraft } from "./importer";
import { modalBatchWorkflow, modalInputContract, modalConfigSchema } from "@/shared/model-catalog/modal-comfyui-contract";
import { gradioInputValues, getGradioContract } from "@/shared/model-catalog/gradio-contract";
import { modelCatalogSchema, modelCatalogInputSchema } from "@/server/model-catalog/catalog-schema";
import { getExternalModelInput } from "@/server/external-api/model-input";

describe("Modal managed workflow contract (external API 1.3.0)",()=>{
 for (const raw of workflows.filter(w=>w.category!=="audio")) it(raw.id,()=>{
  const draft=buildModalModelDraft(raw);
  const model=modelCatalogSchema.parse([{...draft,id:"test",isActive:true,isDefault:false,createdAt:new Date(),updatedAt:new Date()}])[0];
  const contract=getGradioContract(model)!;
  const values:Record<string,unknown>={prompt:"A mountain"};
  for(const field of contract.inputs) if(field.kind==="file" && field.required) values[field.name]="data:image/png;base64,aGVsbG8=";
  const external=getExternalModelInput(model);
  expect(external.parse(values).dynamicParams).toMatchObject({prompt:"A mountain"});
  expect(contract.output?.media).toBe(raw.category);
  expect(Object.keys(external.inputSchema.properties!)).toEqual(contract.inputs.map(f=>f.name));
  expect(contract.inputs.filter(f=>f.name.startsWith("advanced__")).length).toBe(Object.keys(raw.advanced_schema.properties).length);
 });
 it("rejects audio, type mismatch, arbitrary connection and unknown schema",()=>{
  for(const w of workflows.filter(w=>w.category==="audio")) expect(()=>buildModalModelDraft(w)).toThrow();
  const draft=buildModalModelDraft(workflows[0]);
  expect(modelCatalogInputSchema.safeParse({...draft,type:"audio"}).success).toBe(false);
  expect(modalConfigSchema.safeParse({...draft.providerConfig,base_url:"https://evil.test"}).success).toBe(false);
  expect(()=>modalInputContract({...workflows[0],category:"video"})).toThrow();
  const raw=structuredClone(workflows[0]);
  Object.assign(raw.input_schema.properties.prompt!,{pattern:".*"});
  expect(()=>modalInputContract(raw)).not.toThrow();
 });
 it("accepts legacy generation snapshots but rejects explicit editing capability",()=>{
  const legacy=buildModalModelDraft(workflows[0]);
  expect(modalConfigSchema.safeParse(legacy.providerConfig).success).toBe(true);
  const declared=buildModalModelDraft({...workflows[0],capability:null});
  expect(modalConfigSchema.safeParse(declared.providerConfig).success).toBe(true);
  expect(()=>buildModalModelDraft({...workflows[0],capability:"background_removal"})).toThrow();
  expect(modalConfigSchema.safeParse({...legacy.providerConfig,workflow:{...workflows[0],capability:"background_removal"}}).success).toBe(false);
 });
 it("preserves the optional batch path and limit through catalog persistence",()=>{
  const workflow = workflows.find(w => w.id === "z-image-turbo-t2i") ?? workflows.find(w => w.category === "image")!;
  const path = "/api/workflows/" + workflow.id + "/batches";
  const draft = buildModalModelDraft({ ...workflow, batch: { path, max_items: 500 } });
  expect(modelCatalogInputSchema.parse(draft).providerConfig).toMatchObject({
   workflow: { batch: { path, max_items: 500 } },
  });
  expect(modalConfigSchema.parse(buildModalModelDraft(workflow).providerConfig).workflow.batch).toBeUndefined();
  for (const batch of [
   { path, max_items: 0 },
   { path, max_items: 1.5 },
   { path: "https://example.modal.run" + path, max_items: 500 },
   { path: "/api/workflows/other/batches", max_items: 500 },
  ]) expect(() => buildModalModelDraft({ ...workflow, batch })).toThrow();
 });
 it("preserves batch-only advanced inputs without exposing them in the single-image contract", () => {
  const raw = workflows.find(workflow => workflow.id === "krea2-t2i")!;
  const quality = { type: "integer", minimum: 0, maximum: 100, default: 100 };
  const advancedSchema = {
   ...raw.advanced_schema,
   properties: { ...raw.advanced_schema.properties, quality },
  };
  const batch = { path: "/api/workflows/" + raw.id + "/batches", max_items: 500, advanced_schema: advancedSchema };
  const draft = buildModalModelDraft({ ...raw, batch });
  const config = modalConfigSchema.parse(modelCatalogInputSchema.parse(draft).providerConfig);
  expect(config.workflow.batch?.advanced_schema?.properties.quality).toEqual(quality);
  expect(modalBatchWorkflow(config.workflow).advanced_schema.properties.quality).toEqual(quality);
  expect(draft.parameters).not.toHaveProperty("advanced__quality");
  expect(modalInputContract(config.workflow).inputs.some(field => field.name === "advanced__quality")).toBe(false);
  expect(() => buildModalModelDraft({
   ...raw, batch: { ...batch, advanced_schema: { ...advancedSchema, required: ["undeclared"] } },
  })).toThrow();
 });
 it("preserves required file, namespace, integer precision and schema bounds",()=>{
  const raw=workflows.find(w=>w.id==="krea2-identity-edit")!;
  const contract=modalInputContract(raw);
  expect(()=>gradioInputValues(contract,{prompt:"edit"})).toThrow();
  const values={prompt:"edit",image:"data:image/png;base64,aGVsbG8="};
  expect(gradioInputValues(contract,{dynamicParams:{...values,advanced__cfg:1.2}})).toMatchObject({advanced__cfg:1.2});
  for(const invalid of [{width:513},{seed:Number.MAX_SAFE_INTEGER+1},{seed:1.5},{advanced__sampler:"wrong"},{unknown:1}]) {
   expect(()=>gradioInputValues(contract,{dynamicParams:{...values,...invalid}})).toThrow();
  }
 });
});
