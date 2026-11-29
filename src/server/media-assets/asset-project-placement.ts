import type { Prisma } from "@prisma/client";
import { lockOrganization } from "./asset-organization-repository";
import { AssetOrganizationNotFoundError } from "./media-asset-errors";

export async function requireOwnedAssetProjects(
  db: Pick<Prisma.TransactionClient, "assetProject">,
  ownerEmail: string,
  projectIds: readonly string[],
) {
  if (!projectIds.length) return;
  const count = await db.assetProject.count({ where: { ownerEmail, id: { in: [...projectIds] } } });
  if (count !== projectIds.length) throw new AssetOrganizationNotFoundError();
}

// Call inside the asset commit transaction so deletion and placement serialize.
export async function assetProjectMembershipsForCreate(
  tx: Prisma.TransactionClient,
  ownerEmail: string,
  projectIds?: readonly string[],
) {
  if (!projectIds?.length) return undefined;
  await lockOrganization(tx, ownerEmail);
  const projects = await tx.assetProject.findMany({
    where: { ownerEmail, id: { in: [...projectIds] } },
    select: { id: true },
  });
  if (!projects.length) return undefined;
  return { createMany: { data: projects.map(({ id }) => ({ projectId: id })) } };
}
