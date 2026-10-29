import { editingToolCatalogHttp } from "@/server/editing-tools/catalog-http";
type Context = { params: Promise<{ toolKey: string }> };
export async function PUT(request: Request, context: Context) { return editingToolCatalogHttp(request, { key: (await context.params).toolKey }); }
export const DELETE = PUT;
