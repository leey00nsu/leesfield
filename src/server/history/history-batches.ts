import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { GenerationHistoryItem } from "@/entities/generation/model/types";
import type { GenerationBatchRef } from "@/shared/generation/history-detail";
import type { ConsoleBatchMedia } from "@/shared/api/job-queue-batch-contract";
import { imageUrlsFor } from "@/shared/media-assets/image-variants";
import { generationOutputUrl } from "./generation-output-availability";
import type { HistoryCursor } from "./lib/history-cursor";
import type { HistoryQuery } from "./lib/history-query";

export function batchIdsForOwner(owner: string, batchId: string, mediaType: ConsoleBatchMedia) {
  return Prisma.sql`
    SELECT a."requestId" FROM "ExternalImageBatchAttempt" a
    JOIN "ExternalImageBatchItem" i ON i.id = a."itemId"
    JOIN "ExternalImageBatch" b ON b.id = i."batchId"
    WHERE b.id = ${batchId} AND b."ownerEmail" = ${owner} AND b."mediaType"::text = ${mediaType}
    UNION
    SELECT a."collectRequestId" AS "requestId" FROM "ExternalImageBatchAttempt" a
    JOIN "ExternalImageBatchItem" i ON i.id = a."itemId"
    JOIN "ExternalImageBatch" b ON b.id = i."batchId"
    WHERE b.id = ${batchId} AND b."ownerEmail" = ${owner} AND b."mediaType"::text = ${mediaType} AND a."collectRequestId" IS NOT NULL
  `;
}

const mediaTypes = ["image", "video", "audio"] as const;
const generationTables = {
  image: Prisma.sql`"ImageGeneration"`, video: Prisma.sql`"VideoGeneration"`, audio: Prisma.sql`"AudioGeneration"`,
};
type BatchRefRow = GenerationBatchRef & { requestId: string; mediaType: ConsoleBatchMedia; ordinal: number };
type BatchPreviewOutput = {
  assetId: string | null;
  url: string;
  asset: { status: string; storageUrl: string | null; legacyUrl: string | null; imageVariants: unknown } | null;
};

function batchAssociation(request: Prisma.Sql, owner: string, media: Prisma.Sql) {
  return Prisma.sql`
    SELECT b.id AS "batchId", i."comboKey", i.position, b."mediaType", a.ordinal
    FROM "ExternalImageBatchAttempt" a
    JOIN "ExternalImageBatchItem" i ON i.id = a."itemId"
    JOIN "ExternalImageBatch" b ON b.id = i."batchId"
    WHERE (a."requestId" = ${request} OR a."collectRequestId" = ${request})
      AND b."ownerEmail" = ${owner} AND b."mediaType" = ${media}::"MediaType"
    ORDER BY (a."requestId" = ${request}) DESC, a.ordinal ASC, i.id ASC LIMIT 1
  `;
}

/** Only called with owned generation rows and their actual media type. */
export async function readHistoryBatchRefs(
  owner: string, requests: { id: string; type: ConsoleBatchMedia }[],
) {
  if (!requests.length) return new Map<string, GenerationBatchRef>();
  const unique = [...new Map(requests.map(row => [row.type + ":" + row.id, row])).values()];
  const rows = await prisma.$queryRaw<BatchRefRow[]>`
    WITH requests(id, media) AS (VALUES ${Prisma.join(unique.map(({ id, type }) => Prisma.sql`(${id}::text, ${type}::text)`))})
    SELECT req.id AS "requestId", link.*, (SELECT count(*)::int FROM "ExternalImageBatchItem" WHERE "batchId" = link."batchId") AS "total"
    FROM requests req
    JOIN LATERAL (${batchAssociation(Prisma.sql`req.id`, owner, Prisma.sql`req.media`)}) link ON true
  `;
  return new Map(rows.map(({ requestId, mediaType, ordinal, ...ref }) => [mediaType + ":" + requestId, { ...ref, ordinal }]));
}

function generationConditions(query: HistoryQuery, owner: string, status: string) {
  const conditions = [Prisma.sql`g."ownerEmail" = ${owner}`,
    query.hidden ? Prisma.sql`g."hiddenAt" IS NOT NULL` : Prisma.sql`g."hiddenAt" IS NULL`];
  if (status !== "all") conditions.push(Prisma.sql`g.status::text = ${status}`);
  if (query.model || query.prompt) {
    if (query.model) conditions.push(Prisma.sql`g."modelKey" = ${query.model}`);
    if (query.prompt) conditions.push(Prisma.sql`g.prompt ILIKE ${"%" + query.prompt + "%"}`);
  } else if (query.query) {
    const pattern = "%" + query.query + "%";
    conditions.push(Prisma.sql`(g.prompt ILIKE ${pattern} OR g."modelKey" ILIKE ${pattern})`);
  }
  return Prisma.join(conditions, " AND ");
}

export async function readHistoryBatchPage(
  owner: string, query: HistoryQuery, status: string, cursor: HistoryCursor | null, take: number,
  options: { group: boolean; batchId?: string },
) {
  const media = mediaTypes.filter(type => query.type === "all" || query.type === type);
  const recordIds: Record<ConsoleBatchMedia, string[]> = { image: [], video: [], audio: [] };
  if (!media.length) return { recordIds, groups: [] as GenerationHistoryItem[], total: 0 };
  const conditions = generationConditions(query, owner, status);
  const asc = query.sort === "date_asc";
  const order = asc ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  const includePreview = options.group && media.includes("image");
  const previews = includePreview ? Prisma.sql`
    , previews AS (
      SELECT DISTINCT ON (candidate."batchId") candidate."batchId", jsonb_build_object(
        'assetId', first_output."assetId", 'url', first_output.url,
        'asset', CASE WHEN asset.id IS NOT NULL THEN jsonb_build_object(
          'status', asset.status, 'storageUrl', asset."storageUrl", 'legacyUrl', asset."legacyUrl",
          'imageVariants', asset."imageVariants"
        ) END
      ) AS output
      FROM matches candidate
      JOIN page ON page.rank = 0 AND candidate.rank = page.rank AND candidate."batchId" = page."batchId"
      JOIN "ImageGeneration" generation ON generation."requestId" = candidate.id AND generation.status = 'completed'
      JOIN LATERAL (
        SELECT output."assetId", output.url FROM "ImageGenerationImage" output
        WHERE output."generationId" = generation.id
        ORDER BY output."createdAt", output.id LIMIT 1
      ) first_output ON true
      LEFT JOIN "MediaAsset" asset ON asset.id = first_output."assetId" AND asset."ownerEmail" = ${owner}
      WHERE asset.status = 'completed' OR (first_output."assetId" IS NULL AND first_output.url <> '')
      ORDER BY candidate."batchId", candidate."createdAt" ${order}, candidate.id COLLATE "C" ${order}
    )
  ` : Prisma.empty;
  const bound = cursor ? (asc ? Prisma.sql`WHERE ("createdAt", rank, id COLLATE "C") >
    (${new Date(cursor.at)}::timestamp, ${cursor.rank}, ${cursor.id}::text COLLATE "C")`
    : Prisma.sql`WHERE ("createdAt", rank, id COLLATE "C") < (${new Date(cursor.at)}::timestamp, ${cursor.rank}, ${cursor.id}::text COLLATE "C")`)
    : Prisma.empty;
  const selectMedia = media.map(type => {
    const rank = mediaTypes.indexOf(type);
    const join = options.group ? Prisma.sql`LEFT JOIN links link ON link."requestId" = g."requestId" AND link."mediaType" = ${type}::"MediaType"` : Prisma.empty;
    return Prisma.sql`
      SELECT g."requestId" AS id, g."createdAt", ${rank}::int AS rank,
        ${options.group ? Prisma.sql`link."batchId"` : Prisma.sql`NULL::text`} AS "batchId"
      FROM ${generationTables[type]} g ${join}
      WHERE ${conditions} ${options.batchId ? Prisma.sql`AND g."requestId" IN (${batchIdsForOwner(owner, options.batchId, type)})` : Prisma.empty}
    `;
  });
  const matches = Prisma.join(selectMedia, " UNION ALL ");
  const rows = await prisma.$queryRaw<Array<{
    id: string; createdAt: Date; rank: number; batchId: string | null; count: number; batchSize: number | null; total: number;
    output?: BatchPreviewOutput | null;
  }>>`
    WITH ${options.group ? Prisma.sql`links AS MATERIALIZED (
      SELECT DISTINCT ON (b."mediaType", request.id) b."mediaType", request.id AS "requestId", b.id AS "batchId"
      FROM "ExternalImageBatch" b
      JOIN "ExternalImageBatchItem" i ON i."batchId" = b.id
      JOIN "ExternalImageBatchAttempt" a ON a."itemId" = i.id
      CROSS JOIN LATERAL (VALUES (a."requestId", true), (a."collectRequestId", false)) request(id, direct)
      WHERE b."ownerEmail" = ${owner} AND request.id IS NOT NULL
      ORDER BY b."mediaType", request.id, request.direct DESC, a.ordinal, i.id
    ),` : Prisma.empty} matches AS (${matches}), grouped AS (
      SELECT id, "createdAt", rank, "batchId", 1 AS count FROM matches WHERE "batchId" IS NULL
      UNION ALL
      SELECT 'batch:' || "batchId" AS id, ${asc ? Prisma.sql`min("createdAt")` : Prisma.sql`max("createdAt")`}, rank,
        "batchId", count(*)::int FROM matches WHERE "batchId" IS NOT NULL GROUP BY "batchId", rank
    ), page AS (
      SELECT * FROM grouped ${bound} ORDER BY "createdAt" ${order}, rank ${order}, id COLLATE "C" ${order}
      LIMIT ${take}
    )
    ${previews}
    SELECT page.*, CASE WHEN page."batchId" IS NOT NULL THEN (SELECT count(*)::int FROM "ExternalImageBatchItem" i
      WHERE i."batchId" = page."batchId") END AS "batchSize",
      ${query.includeTotal ? Prisma.sql`(SELECT count(*)::int FROM grouped)` : Prisma.sql`0`} AS total
      ${includePreview ? Prisma.sql`, previews.output` : Prisma.empty}
    FROM page
    ${includePreview ? Prisma.sql`LEFT JOIN previews ON page.rank = 0 AND previews."batchId" = page."batchId"` : Prisma.empty}
    ORDER BY page."createdAt" ${order}, page.rank ${order}, page.id COLLATE "C" ${order}
  `;
  const groups: GenerationHistoryItem[] = rows.flatMap(row => {
    if (!row.batchId) return [];
    const url = generationOutputUrl(row.output);
    const thumbnailUrl = url ? imageUrlsFor({ url, imageVariants: row.output?.asset?.imageVariants }, "list")[0] ?? null : null;
    return [{
      id: row.id, type: mediaTypes[row.rank]!, status: "completed", prompt: "", model: null,
      createdAt: row.createdAt.toISOString(), resultUrl: null, thumbnailUrl, errorMessage: null,
      batchGroup: { id: row.batchId, matchingRuns: row.count, total: row.batchSize ?? 0 },
    }];
  });
  for (const row of rows) if (!row.batchId) recordIds[mediaTypes[row.rank]!].push(row.id);
  return { recordIds, groups, total: rows[0]?.total ?? 0 };
}
