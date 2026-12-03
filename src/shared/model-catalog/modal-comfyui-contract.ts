import { z } from "zod";
import { editingCapabilitySchema } from "@/shared/editing-tools/tool-contract";
import type { GradioContract, GradioField } from "./gradio-contract";
import { gradioSchemaValidator, resolveGradioSchema } from "./gradio-json-schema";
import { normalizeGradioSchema } from "./gradio-schema-normalization";
import { gradioObjectAuthoringSchema } from "./gradio-object-schema";
import { attachmentRelationship, assertAttachmentRelationships } from "./attachment-relationships";

export const modalWorkflowIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const fieldKey = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/).refine(v => !["constructor", "prototype", "__proto__"].includes(v) && !v.startsWith("advanced__"));
const property = z.record(z.string(), z.unknown());
const inputSchema = z.object({ type:z.literal("object"), properties:z.record(fieldKey, property), required:z.array(fieldKey).default([]), additionalProperties:z.literal(false) }).passthrough();
export const modalExecutionLimitsSchema = z.object({
 request_timeout_ms:z.number().int().min(1000).max(3_600_000).default(30_000),
 upload_timeout_ms:z.number().int().min(1000).max(3_600_000).default(120_000),
 result_timeout_ms:z.number().int().min(1000).max(3_600_000).default(60_000),
 max_assets:z.number().int().min(1).max(1000).default(16),
 max_input_files:z.number().int().min(1).max(1000).default(64),
 max_output_bytes:z.number().int().min(1024).max(2_147_483_647).default(268_435_456),
 max_input_bytes:z.number().int().min(1024).max(536_870_912).default(52_428_800),
 max_audio_duration_seconds:z.number().int().min(1).max(86_400).optional(),
}).strict();
export const modalManagedWorkflowSchema = z.object({
 id:modalWorkflowIdSchema, name:z.string().min(1), version:z.string().optional(),
 // Optional only for previously persisted snapshots. Discovery requires this field.
 capability:editingCapabilitySchema.nullable().optional(),
 category:z.enum(["image","video","audio"]), output_media:z.array(z.enum(["image","video","audio","text"])).length(1),
 input_schema:inputSchema, advanced_schema:inputSchema,
 ui_workflow_file:z.string().optional(), job_path:z.string().optional(),
 batch:z.object({ path:z.string(), max_items:z.number().int().positive(), advanced_schema:inputSchema.optional() }).optional(),
 limits:modalExecutionLimitsSchema.partial().optional(),
 outputs:z.record(z.string(),z.object({role:z.enum(["result","preview"]),output_name:z.string().regex(/^[a-z][a-z0-9_]{0,127}$/).optional()}).strict()).optional(),
 required_outputs:z.array(z.string().min(1)).optional(),
}).passthrough().superRefine((w,ctx)=>{
 if(w.batch && w.batch.path!=="/api/workflows/"+w.id+"/batches")
  ctx.addIssue({code:"custom",path:["batch","path"],message:"MODAL_BATCH_PATH_INVALID"});
 if(w.output_media[0]!=="text" && w.category!==w.output_media[0])ctx.addIssue({code:"custom",message:"MODAL_WORKFLOW_MEDIA"});
 for(const name of Object.keys(w.advanced_schema.properties)) if(name in w.input_schema.properties) ctx.addIssue({code:"custom",message:"MODAL_DUPLICATE_INPUT:"+name});
 const names=Object.values(w.outputs??{}).flatMap(output=>output.output_name?[output.output_name]:[]);
 if(new Set(names).size!==names.length)ctx.addIssue({code:"custom",message:"MODAL_OUTPUT_NAME_DUPLICATE"});
 if(w.required_outputs?.some(name=>!Object.values(w.outputs??{}).some(output=>output.role==="result"&&output.output_name===name)))ctx.addIssue({code:"custom",message:"MODAL_REQUIRED_OUTPUT_UNDECLARED"});
});
export type ModalManagedWorkflow=z.infer<typeof modalManagedWorkflowSchema>;
export const modalDiscoveredWorkflowSchema = modalManagedWorkflowSchema.safeExtend({ capability: editingCapabilitySchema.nullable() });
export const modalWorkflowSchema = modalManagedWorkflowSchema.safeExtend({capability:z.null().optional(),category:z.enum(["image","video"]),output_media:z.array(z.enum(["image","video"])).length(1)}).superRefine((w,ctx)=>{
 if(w.category!==w.output_media[0]) ctx.addIssue({code:"custom",message:"MODAL_WORKFLOW_MEDIA"});
 for(const name of Object.keys(w.advanced_schema.properties)) if(name in w.input_schema.properties) ctx.addIssue({code:"custom",message:"MODAL_DUPLICATE_INPUT:"+name});
});
export type ModalWorkflow=z.infer<typeof modalWorkflowSchema>;
export function modalBatchWorkflow(workflow: ModalWorkflow): ModalWorkflow {
 const advancedSchema = workflow.batch?.advanced_schema;
 return advancedSchema ? { ...workflow, advanced_schema: advancedSchema } : workflow;
}
export const modalConfigSchema=z.object({
 connection_id:z.literal("default"), workflow_id:modalWorkflowIdSchema,
 timeout_ms:z.number().int().min(1000).max(86_400_000).default(900_000),
 limits:modalExecutionLimitsSchema.partial().optional(), workflow:modalWorkflowSchema,
}).strict().superRefine((c,ctx)=>{
 if(c.workflow_id!==c.workflow.id)ctx.addIssue({code:"custom",message:"MODAL_WORKFLOW_ID"});
 try {
  modalInputContract(c.workflow);
  if (c.workflow.batch?.advanced_schema) modalInputContract(modalBatchWorkflow(c.workflow));
 } catch (error) {
  ctx.addIssue({code:"custom",message:error instanceof Error?error.message:"MODAL_WORKFLOW_SCHEMA"});
 }
});
export type ModalConfig=z.infer<typeof modalConfigSchema>;
export const modalManagedConfigSchema=z.object({
 connection_id:z.literal("default"),workflow_id:modalWorkflowIdSchema,
 timeout_ms:z.number().int().min(1000).max(86_400_000).default(900_000),
 limits:modalExecutionLimitsSchema.partial().optional(),workflow:modalManagedWorkflowSchema,
}).strict().superRefine((c,ctx)=>{
 if(c.workflow_id!==c.workflow.id)ctx.addIssue({code:"custom",message:"MODAL_WORKFLOW_ID"});
 try{modalManagedInputContract(c.workflow);}catch(error){ctx.addIssue({code:"custom",message:error instanceof Error?error.message:"MODAL_WORKFLOW_SCHEMA"});}
});
export type ModalManagedConfig=z.infer<typeof modalManagedConfigSchema>;
export function modalExecutionLimits(config:ModalManagedConfig){return modalExecutionLimitsSchema.parse({...config.workflow.limits,...config.limits});}
const record=(v:unknown):Record<string,unknown>=>v&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};
export function modalInputContract(raw:unknown, parameters?:unknown):GradioContract {
 return modalManagedInputContract(modalWorkflowSchema.parse(raw),parameters);
}
export function modalManagedInputContract(raw:unknown, parameters?:unknown):GradioContract {
 const workflow=modalManagedWorkflowSchema.parse(raw),inputs:GradioField[]=[];
 const definitions=record(parameters);
 const groups:NonNullable<GradioContract["inputGroups"]>=[];
 for(const section of ["input_schema","advanced_schema"] as const){
  const group=workflow[section],advanced=section==="advanced_schema",prefix=advanced?"advanced__":"";
  if(group.required.some(name=>!Object.hasOwn(group.properties,name)))throw new Error("MODAL_REQUIRED_INPUT_UNDECLARED");
  const root=normalizeGradioSchema(group) as Record<string,unknown>;
  gradioSchemaValidator(root);
  groups.push({prefix,schema:root});
  for(const [name,source] of Object.entries(group.properties)){
   const resolved=resolveGradioSchema(source,group);
   const branches=Array.isArray(resolved.anyOf)?resolved.anyOf:Array.isArray(resolved.oneOf)?resolved.oneOf:[];
   const nonNull=branches.map(record).filter(s=>s.type!=="null");
   const p=branches.length===2&&nonNull.length===1&&typeof nonNull[0].type==="string"?{...nonNull[0],...resolved,type:[nonNull[0].type,"null"]}:resolved;
   const types=Array.isArray(p.type)?p.type:[p.type];
   const array=types.includes("array"),itemSource=resolveGradioSchema(record(p.items),group);
   const itemBranches=Array.isArray(itemSource.anyOf)?itemSource.anyOf:Array.isArray(itemSource.oneOf)?itemSource.oneOf:[];
   const itemNonNull=itemBranches.map(record).filter(s=>s.type!=="null");
   const item=itemBranches.length===2&&itemNonNull.length===1&&itemNonNull[0].type==="string"?{...itemNonNull[0],...itemSource}:itemSource;
   const nullableItem=array&&gradioSchemaValidator(normalizeGradioSchema(itemSource))(null);
   const file=p.format==="comfy-input-name"||(array&&item.format==="comfy-input-name");
   const media=p["x-media"]??item["x-media"]??(file?"image":undefined);
   if(file&&(!["image","video","audio"].includes(String(media))||!(types.includes("string")||array)))throw new Error("MODAL_FILE_TYPE");
   const schema=normalizeGradioSchema(p) as Record<string,unknown>;
   if(root.$schema)schema.$schema=root.$schema;
   if(root.$defs)schema.$defs=root.$defs;
   if(root.definitions)schema.definitions=root.definitions;
   if(types.includes("integer")){
    schema.maximum=Math.min(typeof p.maximum==="number"?p.maximum:Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER);
    schema.minimum=Math.max(typeof p.minimum==="number"?p.minimum:Number.MIN_SAFE_INTEGER,Number.MIN_SAFE_INTEGER);
   }
   const key=prefix+name,override=record(definitions[key]);
   const defaultValue=Object.hasOwn(override,"default")?override.default:p.default;
   if(defaultValue!==undefined&&!gradioSchemaValidator(schema)(defaultValue))throw new Error("MODAL_DEFAULT_INVALID:"+name);
   const choices=!file&&Array.isArray(p.enum)&&p.enum.every(v=>typeof v==="string"||typeof v==="number")?p.enum as (string|number)[]:undefined;
   const kind:GradioField["kind"]=file?(array?"files":"file"):types.filter(t=>t!=="null").length!==1?"json":types.includes("integer")||types.includes("number")?"number":types.includes("boolean")?"boolean":types.includes("string")?"string":"json";
   if(p["x-role"]==="prompt"&&(advanced||kind!=="string"))throw new Error("MODAL_PROMPT_BINDING_TYPE");
   if(kind==="json"&&JSON.stringify(p).includes('"comfy-input-name"'))throw new Error("MODAL_NESTED_FILE_BINDING_REQUIRED:"+name);
   if(file) (root.properties as Record<string,unknown>)[name]=array?{type:types,items:{type:nullableItem?["string","null"]:"string"},...(p.minItems!==undefined?{minItems:p.minItems}:{}),...(p.maxItems!==undefined?{maxItems:p.maxItems}:{})}:{type:types};
   inputs.push({name:key,label:typeof override.label==="string"?override.label:typeof p.title==="string"?p.title:(advanced?"Advanced · ":"")+name,
    schema,kind,required:group.required.includes(name),nullable:gradioSchemaValidator(schema)(null),
    attachment:attachmentRelationship(p,override),
    ...(defaultValue!==undefined?{default:defaultValue as GradioField["default"]}:{}),
    ...(!advanced&&(p["x-role"]==="prompt"||(p["x-role"]===undefined&&name==="prompt"))?{canonical:"prompt" as const}:{}),
    ...(file?{media:media as "image"|"video"|"audio"}:{}),...(choices?{choices}:{}),
    ...(typeof schema.minimum==="number"?{min:schema.minimum}:{}),...(typeof schema.maximum==="number"?{max:schema.maximum}:{}),
   });
  }
 }
 if(inputs.filter(f=>f.canonical==="prompt").length>1)throw new Error("MODAL_PROMPT_BINDING_AMBIGUOUS");
 assertAttachmentRelationships(inputs);
 for (const group of groups) {
  const fields=inputs.filter(field=>group.prefix?field.name.startsWith(group.prefix):!field.name.startsWith("advanced__"));
  const defaults=Object.fromEntries(fields.filter(field=>field.default!==undefined).map(field=>[field.name.slice(group.prefix.length),field.default]));
  gradioSchemaValidator(gradioObjectAuthoringSchema(group.schema,defaults));
 }
 const media=workflow.output_media[0];
 return {version:1,apiName:"/workflows/"+workflow.id,inputs,inputGroups:groups,output:media==="text"?null:{media,path:[],multiple:true},diagnostics:[],reviewed:true};
}
