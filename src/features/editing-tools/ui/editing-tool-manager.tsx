"use client";
import { useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { editingCapabilities, editingToolDefinitions, editingToolInputSchema, editingToolLabels, type EditingCapability, type EditingToolInput, type EditingToolRecord } from "@/shared/editing-tools/tool-contract";
import { AppButton } from "@/shared/ui/app-button";
import { AppInput } from "@/shared/ui/app-input";
import { AppCheckbox, AppFormField, AppLabel, AppSelect, AppTextarea } from "@/shared/ui/app-form-control";
import { AppFilterGroup, AppFilterToggle } from "@/shared/ui/app-filter-toolbar";
import { GradioContractFields } from "@/shared/ui/gradio-contract-fields";
import type { GradioContract } from "@/shared/model-catalog/gradio-contract";
import { AppConfirmDialog, AppConfirmDialogContent, AppConfirmDialogHeader, AppConfirmDialogTitle, AppConfirmDialogDescription, AppConfirmDialogFooter, AppConfirmDialogAction, AppConfirmDialogCancel } from "@/shared/ui/app-confirm-dialog";
import { ModelList, ModelListLoading } from "@/features/model-management/ui/model-list";
import type { ModelDisplayFilterType, ModelDisplayItem } from "@/features/model-management/model/model-catalog";


const toolPresentation = {
  background_removal: { type: "image", modalities: ["I2I"] },
  vocal_separation: { type: "audio", modalities: ["A2A"] },
  transcription: { type: "text", modalities: ["A2T"] },
} as const;

type Provider = { id: string; label: string; available: boolean; canImport: boolean };
type Workflow = { id: string; name: string; capability: EditingCapability };
const adminKey = ["admin-editing-tools"] as const;
const endpoint = "/api/admin/editing-tools";
const json = (value: unknown) => JSON.stringify(value, null, 2);
function initial(capability: EditingCapability = "background_removal", provider = "modal_comfyui"): EditingToolInput {
  return { key: "", label: "", capability, provider, providerConfig: {}, inputBinding: editingToolDefinitions[capability].input,
    outputBindings: Object.fromEntries(Object.keys(editingToolDefinitions[capability].outputs).map(name => [name, name])), defaults: {}, concurrentLimit: 1, isActive: false, isDefault: false };
}
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: "no-store", ...init });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.message === "string" ? data.message : "TOOL_REQUEST_FAILED");
  return data as T;
}
export function useEditingToolManager({ visible, query = "", sort = "latest", type = "all", onEditOpen }: {
  visible: boolean; query?: string; sort?: string; type?: ModelDisplayFilterType; onEditOpen?(trigger: HTMLElement): void;
}) {
  const ko = useLocale() === "ko", tAdmin = useTranslations("model.admin"), client = useQueryClient();
  const [open, setOpen] = useState(false), [editingKey, setEditingKey] = useState<string | null>(null);
  const [formContract, setFormContract] = useState<GradioContract | null>(null);
  const [draft, setDraft] = useState<EditingToolInput>(() => initial());
  const [providerJson, setProviderJson] = useState("{}"), [defaultsJson, setDefaultsJson] = useState("{}"), [bindingsJson, setBindingsJson] = useState("{}");
  const [saving, setSaving] = useState(false), [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [deleteOpen, setDeleteOpen] = useState(false);
  const [workflows, setWorkflows] = useState<Workflow[]>([]), [workflow, setWorkflow] = useState("");
  const catalog = useQuery({ queryKey: adminKey, enabled: visible || open, queryFn: () => request<{ items: EditingToolRecord[]; providers: Provider[]; forms?: Record<string, GradioContract> }>(endpoint), staleTime: 15_000 });
  const providers = catalog.data?.providers ?? [];
  const label = (capability: EditingCapability) => editingToolLabels[capability][ko ? "ko" : "en"];
  const seed = (value: EditingToolInput, key: string | null, form: GradioContract | null = null, show = true) => {
    setFormContract(form);
    setDraft(value); setEditingKey(key); setProviderJson(json(value.providerConfig)); setDefaultsJson(json(value.defaults)); setBindingsJson(json(value.outputBindings));
    setError(null); setWorkflows([]); setWorkflow(""); setDeleteOpen(false); setOpen(show);
  };
  const items = useMemo(() => (catalog.data?.items ?? []).filter(tool => (type === "all" || toolPresentation[tool.capability].type === type)
    && (tool.label + " " + tool.key).toLowerCase().includes(query.trim().toLowerCase())).toSorted((a, b) => sort === "name" ? a.label.localeCompare(b.label)
      : sort === "type" ? toolPresentation[a.capability].type.localeCompare(toolPresentation[b.capability].type) || a.label.localeCompare(b.label) : b.updatedAt.localeCompare(a.updatedAt)), [catalog.data, type, query, sort]);
  const fail = (reason: unknown) => setError(reason instanceof Error && reason.message === "TOOL_PROVIDER_UNAVAILABLE"
    ? ko ? "실행 제공자의 서버 연결 설정을 확인해 주세요." : "Check the provider connection on the server."
    : ko ? "도구 설정을 확인한 뒤 다시 시도해 주세요." : "Check the tool settings and try again.");
  const refresh = async () => { await client.invalidateQueries({ queryKey: adminKey }); await client.invalidateQueries({ queryKey: ["editing-tools"] }); };
  const discover = async () => {
    setBusy(true); setError(null);
    try {
      const data = await request<{ items: Workflow[] }>(endpoint + "/providers/" + encodeURIComponent(draft.provider));
      setWorkflows(data.items); setWorkflow(data.items.find(item => item.capability === draft.capability)?.id ?? data.items[0]?.id ?? "");
      if (!data.items.length) setError(ko ? "호환되는 편집 워크플로우가 없습니다." : "No compatible editing workflows were found.");
    } catch (reason) { fail(reason); } finally { setBusy(false); }
  };
  const importWorkflow = async () => {
    setBusy(true); setError(null);
    try {
      const data = await request<{ draft: EditingToolInput; form?: GradioContract }>(endpoint + "/providers/" + encodeURIComponent(draft.provider), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workflowId: workflow }),
      });
      seed(editingToolInputSchema.parse(data.draft), null, data.form ?? null);
    } catch (reason) { fail(reason); } finally { setBusy(false); }
  };
  const save = async () => {
    setError(null);
    let tool: EditingToolInput;
    try { tool = editingToolInputSchema.parse({ ...draft, providerConfig: JSON.parse(providerJson), defaults: JSON.parse(defaultsJson), outputBindings: JSON.parse(bindingsJson) }); }
    catch { setError(ko ? "입력값과 JSON 설정을 확인해 주세요." : "Check the fields and JSON settings."); return; }
    setBusy(true); setSaving(true);
    try {
      await request(endpoint + (editingKey ? "/" + encodeURIComponent(editingKey) : ""), { method: editingKey ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(tool) });
      await refresh(); setOpen(false); return true;
    } catch (reason) { fail(reason); return false; } finally { setBusy(false); setSaving(false); }
  };
  const remove = async () => {
    if (!editingKey) return;
    setBusy(true); setDeleting(true); setError(null);
    try { await request(endpoint + "/" + encodeURIComponent(editingKey), { method: "DELETE" }); await refresh(); setDeleteOpen(false); setOpen(false); }
    catch (reason) { setDeleteOpen(false); fail(reason); } finally { setBusy(false); setDeleting(false); }
  };
  const provider = providers.find(item => item.id === draft.provider);
  const displayItems: ModelDisplayItem[] = items.map(tool => ({
    key: tool.key, label: tool.label, provider: tool.provider, isActive: tool.isActive, isDefault: tool.isDefault, ...toolPresentation[tool.capability],
  }));
  const list = visible ? <section aria-label={ko ? "편집 도구" : "Editing tools"}>
    {catalog.isPending ? <ModelListLoading label={ko ? "편집 도구 불러오는 중" : "Loading editing tools"} />
      : catalog.isError ? <div role="alert" className="space-y-3"><p>{ko ? "편집 도구를 불러오지 못했습니다." : "Could not load editing tools."}</p><AppButton variant="surface" onClick={() => catalog.refetch()}>{ko ? "다시 시도" : "Retry"}</AppButton></div>
        : <ModelList items={displayItems} onEditOpen={onEditOpen} emptyMessage={ko ? "등록된 편집 도구가 없습니다." : "No editing tools found."} onEdit={key => {
          const tool = items.find(item => item.key === key); if (!tool) return;
          const { id: _id, createdAt: _c, updatedAt: _u, ...config } = tool; void _id; void _c; void _u;
          seed(config, tool.key, catalog.data?.forms?.[tool.key] ?? null);
        }} />}
  </section> : null;

  let values: Record<string, unknown> = draft.defaults;
  try { const parsed = JSON.parse(defaultsJson); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) values = parsed; } catch { /* Advanced JSON errors are reported on Save without discarding the draft. */ }
  const form = <>
    {!editingKey && <div className="rounded-2xl border border-white/10 bg-background-dark/60 p-4">
      <div className="text-xs font-sans uppercase tracking-widest text-gray-500">{tAdmin("vendor.title")}</div>
      <AppFilterGroup className="mt-3 gap-2">{providers.map(item => <AppFilterToggle key={item.id} disabled={busy || !item.available}
        active={draft.provider === item.id} aria-pressed={draft.provider === item.id} onClick={() => {
          setDraft(previous => ({ ...initial(previous.capability, item.id), key: previous.key, label: previous.label }));
          setProviderJson("{}"); setDefaultsJson("{}"); setBindingsJson(json(initial(draft.capability).outputBindings)); setFormContract(null); setWorkflows([]); setWorkflow("");
        }}>{item.label}</AppFilterToggle>)}</AppFilterGroup>
      <p className="mt-2 text-xs text-gray-500">{ko ? "등록된 워크플로우를 가져와 편집 기능과 기본 설정을 연결합니다." : "Import a registered workflow to configure its editing capability and defaults."}</p>
      {provider?.canImport && <div className="mt-4 space-y-3 border-t border-white/10 pt-4">
        <AppButton type="button" size="sm" variant="surface" disabled={busy || !provider.available} onClick={discover}>{ko ? "워크플로우 조회" : "Load workflows"}</AppButton>
        {workflows.length > 0 && <><AppSelect ariaLabel={ko ? "편집 워크플로우" : "Editing workflow"} value={workflow} onValueChange={setWorkflow} disabled={busy}
          options={workflows.map(item => ({ value: item.id, label: item.name + " · " + label(item.capability) }))} />
          <AppButton type="button" size="sm" variant="surface" disabled={busy || !workflow} onClick={importWorkflow}>{ko ? "선택한 워크플로우 가져오기" : "Import selected workflow"}</AppButton></>}
      </div>}
    </div>}
    <div className="grid gap-4 md:grid-cols-2">
      <AppFormField><AppLabel htmlFor="tool-capability">{ko ? "편집 기능" : "Capability"}</AppLabel><AppSelect id="tool-capability" ariaLabel={ko ? "편집 기능 선택" : "Select capability"}
        value={draft.capability} disabled={busy || Boolean(editingKey) || formContract !== null} onValueChange={value => {
          const capability = value as EditingCapability; setDraft(previous => ({ ...previous, capability, inputBinding: editingToolDefinitions[capability].input })); setBindingsJson(json(initial(capability).outputBindings));
        }} options={editingCapabilities.map(capability => ({ value: capability, label: label(capability) }))} /></AppFormField>
      <AppFormField><AppLabel htmlFor="tool-key">{tAdmin("fields.key")}</AppLabel><AppInput id="tool-key" value={draft.key} disabled={busy || Boolean(editingKey)} onChange={event => setDraft(previous => ({ ...previous, key: event.target.value }))} /></AppFormField>
      <AppFormField><AppLabel htmlFor="tool-label">{tAdmin("fields.label")}</AppLabel><AppInput id="tool-label" value={draft.label} disabled={busy} onChange={event => setDraft(previous => ({ ...previous, label: event.target.value }))} /></AppFormField>
      <AppFormField><AppLabel htmlFor="tool-provider">{tAdmin("fields.provider")}</AppLabel><AppInput id="tool-provider" value={provider?.label ?? draft.provider} disabled /></AppFormField>
    </div>
    <div className="flex flex-wrap items-center gap-6">
      <AppCheckbox label={ko ? "활성" : "Active"} checked={draft.isActive} disabled={busy} onChange={event => setDraft(previous => ({ ...previous, isActive: event.target.checked, isDefault: event.target.checked && previous.isDefault }))} />
      <AppCheckbox label={tAdmin("fields.isDefault")} checked={draft.isDefault} disabled={busy || !draft.isActive} onChange={event => setDraft(previous => ({ ...previous, isDefault: event.target.checked }))} />
    </div>
    <p className="text-xs text-muted-foreground">{ko ? "기본으로 지정하면 이 편집 기능의 기본 도구로 사용됩니다." : "The default applies to this editing capability."}</p>
    {formContract ? <section className="space-y-3" aria-label={ko ? "기본 옵션" : "Default options"}>
      <h3 className="text-sm font-medium">{ko ? "기본 옵션" : "Default options"}</h3>
      <GradioContractFields contract={formContract} scope="options" purpose="configuration" values={values} prompt="" disabled={busy} onChange={next => setDefaultsJson(json(next))} />
      <p className="text-xs text-muted-foreground">{ko ? "원본 파일은 Space에서 선택한 미디어가 자동으로 전달됩니다." : "The source file is provided automatically from the selected Space media."}</p>
    </section> : !editingKey && <p className="text-sm text-muted-foreground">{ko ? "워크플로우를 가져오면 입력·출력 연결과 기본 옵션이 자동으로 채워집니다." : "Import a workflow to fill its input, output bindings and default options."}</p>}
    <AppFormField><AppLabel htmlFor="tool-concurrency">{ko ? "동시 실행 한도" : "Concurrency limit"}</AppLabel><AppInput id="tool-concurrency" type="number" min={1} max={16} value={draft.concurrentLimit} disabled={busy} onChange={event => setDraft(previous => ({ ...previous, concurrentLimit: Number(event.target.value) }))} /></AppFormField>
    <details className="space-y-4 rounded-xl border border-white/10 p-4"><summary className="cursor-pointer text-sm">{ko ? "고급 설정" : "Advanced settings"}</summary>
      <AppFormField><AppLabel htmlFor="tool-input">{ko ? "원본 입력 필드" : "Source input field"}</AppLabel><AppInput id="tool-input" value={draft.inputBinding} disabled={busy} onChange={event => setDraft(previous => ({ ...previous, inputBinding: event.target.value }))} /></AppFormField>
      {[{ id: "tool-defaults", title: ko ? "기본 옵션 (JSON)" : "Default options (JSON)", value: defaultsJson, change: setDefaultsJson },
        { id: "tool-outputs", title: ko ? "출력 연결 (JSON)" : "Output bindings (JSON)", value: bindingsJson, change: setBindingsJson },
        { id: "tool-config", title: ko ? "제공자 설정 (JSON)" : "Provider configuration (JSON)", value: providerJson, change: setProviderJson }].map(field => <AppFormField key={field.id}><AppLabel htmlFor={field.id}>{field.title}</AppLabel>
          <AppTextarea id={field.id} value={field.value} disabled={busy} rows={field.id === "tool-config" ? 8 : 4} onChange={event => field.change(event.target.value)} className="font-mono text-xs" /></AppFormField>)}
    </details>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </>;
  const confirmation = <AppConfirmDialog open={deleteOpen} onOpenChange={next => { if (!busy) setDeleteOpen(next); }}><AppConfirmDialogContent>
      <AppConfirmDialogHeader><AppConfirmDialogTitle>{ko ? "편집 도구 삭제" : "Delete editing tool"}</AppConfirmDialogTitle><AppConfirmDialogDescription>{ko ? "이 도구를 삭제해도 기존 처리 결과와 실행 기록은 유지됩니다." : "Existing results and execution history are preserved."}</AppConfirmDialogDescription></AppConfirmDialogHeader>
      <AppConfirmDialogFooter><AppConfirmDialogCancel disabled={busy}>{ko ? "취소" : "Cancel"}</AppConfirmDialogCancel><AppConfirmDialogAction variant="danger" disabled={busy} onClick={remove}>{ko ? "삭제" : "Delete"}</AppConfirmDialogAction></AppConfirmDialogFooter>
    </AppConfirmDialogContent></AppConfirmDialog>;
  return { list, form, confirmation, open, editingKey, draft, busy, saving, deleting,
    create: () => seed(initial(), null), reset: () => seed(initial(), null, null, false), show: () => setOpen(true),
    close: () => { if (!busy) setOpen(false); }, reload: () => { void catalog.refetch(); }, save, requestDelete: () => setDeleteOpen(true) };
}
