import { transcriptionForm } from "@/test-utils/fixtures/editing-tool-form";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithIntl } from "@/test-utils/intl";
import { ModelManagementScreen } from "@/screens/model-management/ui/model-management-screen";
import { useEditingToolManager } from "./editing-tool-manager";
import type { ModelDisplayFilterType } from "@/features/model-management/model/model-catalog";
import type { EditingToolRecord } from "@/shared/editing-tools/tool-contract";

const draft = { key: "tool-speech", label: "전사 도구", capability: "transcription" as const, provider: "modal_comfyui", providerConfig: { workflow_id: "speech" },
  inputBinding: "audio", outputBindings: { transcript: "transcript" }, defaults: { language: "ko", device: "gpu" }, concurrentLimit: 1, isActive: false, isDefault: false };
const record: EditingToolRecord = { ...draft, id: "tool-id", createdAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:00Z" };
const providers = [{ id: "modal_comfyui", label: "Modal ComfyUI", available: true, canImport: true }];
afterEach(() => vi.unstubAllGlobals());
function ToolListFixture({ query = "", type = "all" }: { query?: string; type?: ModelDisplayFilterType }) { return useEditingToolManager({ visible: true, query, type }).list; }
describe("editing tool management", () => {
  it("opens editing tools from model creation and imports an inactive transcription draft before activation", async () => {
    const user = userEvent.setup(), saves = vi.fn(); let rows: EditingToolRecord[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/admin/models?includeInactive=true") return Response.json({ items: [] });
      if (path.endsWith("/providers/modal_comfyui")) return Response.json(init?.method === "POST" ? { draft, form: transcriptionForm }
        : { items: [{ id: "speech", name: "Speech workflow", capability: "transcription" }] });
      if (path === "/api/admin/editing-tools" && init?.method === "POST") {
        const saved = JSON.parse(init.body as string); saves(saved); rows = [{ ...record, ...saved }]; return Response.json({ tool: rows[0] }, { status: 201 });
      }
      if (path === "/api/admin/editing-tools") return Response.json({ items: rows, providers, forms: { [record.key]: transcriptionForm } });
      throw new Error("unexpected request " + path);
    });
    vi.stubGlobal("fetch", fetch); renderWithIntl(<ModelManagementScreen />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "모델 추가" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("tab", { name: "편집 도구" }));
    expect(screen.getByRole("dialog")).toBe(dialog);
    await user.click(await within(dialog).findByRole("button", { name: "워크플로우 조회" }));
    await user.click(await within(dialog).findByRole("button", { name: "선택한 워크플로우 가져오기" }));
    await within(dialog).findByDisplayValue("tool-speech");
    expect(within(dialog).getByRole("combobox", { name: "언어" })).toHaveTextContent("ko");
    await user.click(within(dialog).getByRole("combobox", { name: "언어" }));
    await user.click(await screen.findByRole("option", { name: "en" }));
    expect(within(dialog).getByRole("checkbox", { name: "활성" })).not.toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "기본" })).toBeDisabled();
    expect(within(dialog).getByRole("combobox", { name: "편집 기능 선택" })).toHaveTextContent("전사");
    await user.click(within(dialog).getByRole("checkbox", { name: "활성" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "기본" }));
    await user.click(within(dialog).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(saves).toHaveBeenCalledWith(expect.objectContaining({ capability: "transcription", defaults: { language: "en", device: "gpu" }, isActive: true, isDefault: true, outputBindings: { transcript: "transcript" } })));
    expect(await screen.findByRole("button", { name: "전사 도구" })).toBeInTheDocument();
    expect(screen.getByText("A2T")).toBeInTheDocument();
    expect(screen.getByText("기본")).toBeInTheDocument();
    expect(screen.getByText("활성")).toBeInTheDocument();
  });
  it("keeps edits after invalid JSON and deletes only after the common confirmation", async () => {
    const user = userEvent.setup(), writes = vi.fn(); let rows = [record];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/admin/models?includeInactive=true") return Response.json({ items: [] });
      if (init?.method === "DELETE") { writes("DELETE"); rows = []; return Response.json({ deleted: true }); }
      if (init?.method === "PUT") { writes("PUT"); return Response.json({ message: "TOOL_CONFIG_INVALID" }, { status: 400 }); }
      return Response.json({ items: rows, providers });
    }));
    renderWithIntl(<ModelManagementScreen />);
    await user.click(screen.getByRole("button", { name: "필터" }));
    await user.click(screen.getByRole("button", { name: "편집 도구" }));
    await user.click(screen.getByRole("button", { name: "필터" }));
    await user.click(await screen.findByRole("button", { name: "전사 도구" }));
    const dialog = screen.getByRole("dialog", { name: "전사 도구" });
    fireEvent.change(within(dialog).getByLabelText("라벨"), { target: { value: "입력 중인 이름" } });
    await user.click(within(dialog).getByText("고급 설정"));
    fireEvent.change(within(dialog).getByLabelText("기본 옵션 (JSON)"), { target: { value: "{" } });
    await user.click(within(dialog).getByRole("button", { name: "저장" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("JSON"); expect(writes).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("기본 옵션 (JSON)"), { target: { value: '{"language":"en"}' } });
    await user.click(within(dialog).getByRole("button", { name: "저장" }));
    await waitFor(() => expect(writes).toHaveBeenCalledWith("PUT"));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("다시 시도");
    expect(within(dialog).getByLabelText("라벨")).toHaveValue("입력 중인 이름");
    await user.click(within(dialog).getByRole("button", { name: "삭제" }));
    expect(writes).not.toHaveBeenCalledWith("DELETE");
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "삭제" }));
    await waitFor(() => expect(writes).toHaveBeenCalledWith("DELETE"));
    expect(await screen.findByText("등록된 편집 도구가 없습니다.")).toBeInTheDocument();
  });
  it("filters tool rows by search without requesting the generation catalog", async () => {
    const fetch = vi.fn(async () => Response.json({ items: [record, { ...record, id: "other", key: "other", label: "다른 처리" }], providers }));
    vi.stubGlobal("fetch", fetch); renderWithIntl(<ToolListFixture query="전사" />);
    expect(await screen.findByRole("button", { name: "전사 도구" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "다른 처리" })).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/admin/editing-tools", expect.objectContaining({ cache: "no-store" }));
  });
  it("uses common rows, output icons and type filters without a separate capability selector", async () => {
    const tools: EditingToolRecord[] = [record,
      { ...record, id: "split", key: "split", label: "보컬 분리", capability: "vocal_separation", inputBinding: "audio", outputBindings: { vocals: "vocals", instrumental: "instrumental" } },
      { ...record, id: "background", key: "background", label: "배경 제거", capability: "background_removal", inputBinding: "image", outputBindings: { foreground: "foreground" }, isActive: true }];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ items: tools, providers })));
    const view = renderWithIntl(<ToolListFixture />);
    await screen.findByRole("button", { name: "전사 도구" });
    expect(view.container.querySelectorAll("[data-model-row]")).toHaveLength(3);
    expect(view.container.querySelectorAll("[data-model-row] .lucide-circle")).toHaveLength(3);
    expect(view.container.querySelectorAll(".lucide-wrench")).toHaveLength(0);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    for (const label of ["A2A", "A2T", "I2I"]) expect(screen.getByText(label)).toBeInTheDocument();
    for (const [type, label] of [["audio", "보컬 분리"], ["text", "전사 도구"], ["image", "배경 제거"]] as const) {
      view.rerender(<ToolListFixture type={type} />);
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
      expect(view.container.querySelectorAll("[data-model-row]")).toHaveLength(1);
    }
    view.rerender(<ToolListFixture type="video" />);
    expect(screen.getByText("등록된 편집 도구가 없습니다.")).toBeInTheDocument();
    expect(view.container.querySelectorAll("[data-model-row]")).toHaveLength(0);
  });
});
