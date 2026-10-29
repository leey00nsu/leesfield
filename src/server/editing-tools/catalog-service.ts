import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { editingToolInputSchema, selectEditingTool, type EditingCapability, type EditingToolInput } from "@/shared/editing-tools/tool-contract";
import { editingToolProviders } from "./providers";
import { EditingToolError } from "./provider-registry";

type Registry = typeof editingToolProviders;
const lock = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('leesfield:editing-tool-catalog'))`;
export async function listEditingTools(activeOnly = false) {
  const rows = await prisma.editingTool.findMany({ where: activeOnly ? { isActive: true } : {}, orderBy: [{ capability: "asc" }, { key: "asc" }] });
  return rows.map(({ id, createdAt, updatedAt, ...config }) => ({ ...editingToolInputSchema.parse(config), id, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() }));
}
export async function resolveEditingTool(capability: EditingCapability, key?: string) {
  const tool = selectEditingTool(await listEditingTools(true), capability, key);
  if (!tool) throw new EditingToolError(key ? "TOOL_UNAVAILABLE" : "TOOL_DEFAULT_REQUIRED", 409);
  return tool;
}
export async function saveEditingTool(raw: unknown, key?: string, registry: Registry = editingToolProviders) {
  let input: EditingToolInput;
  try {
    const parsed = editingToolInputSchema.parse(raw);
    input = editingToolInputSchema.parse(registry.get(parsed.provider).validate(parsed));
  } catch (error) {
    if (error instanceof EditingToolError) throw error;
    throw new EditingToolError("TOOL_CONFIG_INVALID", 400);
  }
  if (key && key !== input.key) throw new EditingToolError("TOOL_KEY_IMMUTABLE", 409);
  try {
    return await prisma.$transaction(async tx => {
      await lock(tx);
      const existing = await tx.editingTool.findUnique({ where: { key: input.key } });
      if (key && !existing) throw new EditingToolError("NOT_FOUND", 404);
      if (!key && existing) throw new EditingToolError("TOOL_KEY_EXISTS", 409);
      if (existing && existing.capability !== input.capability) throw new EditingToolError("TOOL_CAPABILITY_IMMUTABLE", 409);
      if (input.isDefault) await tx.editingTool.updateMany({ where: { capability: input.capability, isDefault: true }, data: { isDefault: false } });
      const data = { ...input, providerConfig: input.providerConfig as Prisma.InputJsonValue, defaults: input.defaults as Prisma.InputJsonValue,
        outputBindings: input.outputBindings as Prisma.InputJsonValue };
      await tx.queueResource.updateMany({where:{key:"editing-tool:"+input.key,modelKey:null,modelType:null},data:{staticCapacity:input.concurrentLimit}});
      return key ? tx.editingTool.update({ where: { key }, data }) : tx.editingTool.create({ data });
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new EditingToolError("TOOL_CONFLICT", 409);
    throw error;
  }
}
export async function deleteEditingTool(key: string) {
  return prisma.$transaction(async tx => {
    await lock(tx);
    if (!await tx.editingTool.findUnique({ where: { key } })) throw new EditingToolError("NOT_FOUND", 404);
    return tx.editingTool.delete({ where: { key } });
  });
}
