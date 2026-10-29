import { editingToolCatalogHttp } from "@/server/editing-tools/catalog-http";
export const GET = (request: Request) => editingToolCatalogHttp(request, { public: true });
