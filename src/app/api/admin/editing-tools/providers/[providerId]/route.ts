import { editingToolCatalogHttp } from "@/server/editing-tools/catalog-http";
type Context = { params: Promise<{ providerId: string }> };
export async function GET(request: Request, context: Context) {
  return editingToolCatalogHttp(request, { discovery: true, providerId: (await context.params).providerId });
}
export const POST = GET;
