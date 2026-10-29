import { beforeEach, describe, expect, it, vi } from "vitest";
import { transcriptionForm } from "@/test-utils/fixtures/editing-tool-form";
const mocks = vi.hoisted(() => ({ session: vi.fn(), list: vi.fn(), save: vi.fn(), remove: vi.fn(), origin: vi.fn(), form: vi.fn(), importDraft: vi.fn() }));
vi.mock("@/server/auth/session", () => ({ getSession: mocks.session }));
vi.mock("@/server/http/request-origin", () => ({ assertSessionMutationOrigin: mocks.origin }));
vi.mock("./catalog-service", () => ({ listEditingTools: mocks.list, saveEditingTool: mocks.save, deleteEditingTool: mocks.remove }));
vi.mock("./providers", () => ({ editingToolProviders: { list: () => [{ id: "alternate", label: "Other" }], get: () => ({ form: mocks.form, importDraft: mocks.importDraft }) } }));
import { editingToolCatalogHttp } from "./catalog-http";
describe("tool catalog HTTP", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.session.mockResolvedValue({ isLoggedIn: true, adminEmail: "owner@example.com" }); mocks.origin.mockReturnValue(null); });
  it("requires authentication before reading any settings", async () => {
    mocks.session.mockResolvedValue({ isLoggedIn: false });
    expect((await editingToolCatalogHttp(new Request("https://app.example/api/editing-tools"), { public: true })).status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it("projects only the public capability summary", async () => {
    mocks.list.mockResolvedValue([{ key: "speech", label: "Speech", capability: "transcription", provider: "alternate", isDefault: true, providerConfig: { private: "hidden" }, defaults: { language: "ko" } }]);
    const response = await editingToolCatalogHttp(new Request("https://app.example/api/editing-tools"), { public: true });
    expect(await response.json()).toEqual({ items: [{ key: "speech", label: "Speech", capability: "transcription", isDefault: true }] });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("rejects cross-origin mutations before a catalog write", async () => {
    mocks.origin.mockReturnValue(new Response(null, { status: 403 }));
    expect((await editingToolCatalogHttp(new Request("https://app.example/api/admin/editing-tools", { method: "POST", body: "{}" }))).status).toBe(403);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("provides declared option forms for saved and imported tools without changing the public catalog", async () => {
    const draft = { key: "speech", label: "Speech", capability: "transcription", provider: "alternate" };
    mocks.list.mockResolvedValue([draft]); mocks.form.mockReturnValue(transcriptionForm); mocks.importDraft.mockResolvedValue(draft);
    const catalog = await editingToolCatalogHttp(new Request("https://app.example/api/admin/editing-tools"));
    expect(await catalog.json()).toMatchObject({ items: [draft], forms: { speech: transcriptionForm } });
    const imported = await editingToolCatalogHttp(new Request("https://app.example/api/admin/editing-tools/providers/alternate", {
      method: "POST", body: JSON.stringify({ workflowId: "speech" }),
    }), { discovery: true, providerId: "alternate" });
    expect(await imported.json()).toEqual({ draft, form: transcriptionForm });
    expect(mocks.importDraft).toHaveBeenCalledWith("speech", undefined);
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
