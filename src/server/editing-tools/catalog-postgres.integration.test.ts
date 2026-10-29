// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { prisma } from "@/server/db/prisma";
import { postgresIntegrationEnabled } from "@/test-utils/postgres-integration";
import { editingToolInputSchema } from "@/shared/editing-tools/tool-contract";
import { saveEditingTool, deleteEditingTool, listEditingTools } from "./catalog-service";
import { createEditingToolRegistry } from "./provider-registry";

const prefix = "it-tool-" + randomUUID();
const registry = createEditingToolRegistry([{ id: "alternate", label: "Other API", validate: tool => ({ ...tool, providerConfig: z.object({}).strict().parse(tool.providerConfig) }), execute: async () => [] }]);
const fixture = (key: string, active = false, isDefault = false) => editingToolInputSchema.parse({ key: prefix + key, label: key, capability: "transcription", provider: "alternate",
  providerConfig: {}, inputBinding: "source", outputBindings: { transcript: "transcript" }, isActive: active, isDefault });
describe.skipIf(!postgresIntegrationEnabled)("editing tool catalog transactions", () => {
  afterEach(async () => { await prisma.editingTool.deleteMany({ where: { key: { startsWith: prefix } } }); });
  it("serializes concurrent default changes and leaves generation defaults unchanged", async () => {
    const defaultsBefore = await prisma.modelCatalog.findMany({ where: { isDefault: true }, select: { key: true }, orderBy: { key: "asc" } });
    await Promise.all([saveEditingTool(fixture("a", true, true), undefined, registry), saveEditingTool(fixture("b", true, true), undefined, registry)]);
    const saved = (await listEditingTools()).filter(row => row.key.startsWith(prefix));
    expect(saved).toHaveLength(2);
    expect(saved.filter(row => row.isDefault)).toHaveLength(1);
    expect(await prisma.modelCatalog.findMany({ where: { isDefault: true }, select: { key: true }, orderBy: { key: "asc" } })).toEqual(defaultsBefore);
    const chosen = saved.find(row => row.isDefault)!;
    await saveEditingTool(fixture(chosen.key.slice(prefix.length), false, false), chosen.key, registry);
    expect((await listEditingTools()).filter(row => row.key.startsWith(prefix) && row.isDefault)).toHaveLength(0);
  });
  it("rejects leaked credentials and key/capability changes; deleting does not promote an arbitrary candidate", async () => {
    const a = fixture("a", true, true), b = fixture("b", true);
    await saveEditingTool(a, undefined, registry); await saveEditingTool(b, undefined, registry);
    await expect(saveEditingTool({ ...a, providerConfig: { apiKey: "must-not-store" } }, a.key, registry)).rejects.toMatchObject({ code: "TOOL_CONFIG_INVALID" });
    await expect(saveEditingTool(b, a.key, registry)).rejects.toMatchObject({ code: "TOOL_KEY_IMMUTABLE" });
    await expect(saveEditingTool({ ...a, capability: "background_removal", outputBindings: { foreground: "foreground", mask: "mask" } }, a.key, registry)).rejects.toMatchObject({ code: "TOOL_CAPABILITY_IMMUTABLE" });
    await deleteEditingTool(a.key);
    expect((await listEditingTools()).find(row => row.key === b.key)?.isDefault).toBe(false);
  });
});
