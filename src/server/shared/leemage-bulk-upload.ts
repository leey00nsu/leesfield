import type { BulkConfirmItem, FileResponse, LeemageClient } from "leemage-sdk";
import { mapWithConcurrency } from "@/server/http/bounded-body";
import { OUTBOUND_CONCURRENCY } from "@/server/http/bounded-io";
import { putLeemageUpload } from "./leemage-bounded-upload";

type BulkUploadFile = {
  itemId: string;
  fileName: string;
  contentType: string;
  buffer: Buffer;
  width: number;
  height: number;
  variants?: BulkConfirmItem["variants"];
  protect: (fileId: string, expiresAt?: string) => Promise<void>;
};

type PendingUpload = BulkUploadFile & { reservationId: string };
type Confirmation = { input: PendingUpload; fileId: string; expired: boolean };

export async function uploadLeemageFilesInBulk(
  client: LeemageClient,
  projectId: string,
  files: BulkUploadFile[],
) {
  const outcomes = new Map<string, PromiseSettledResult<FileResponse>>();
  const fail = (input: PendingUpload, reason: unknown) => outcomes.set(input.itemId, { status: "rejected", reason });
  let pending = files.map(input => ({ ...input, reservationId: input.itemId }));

  // A confirmed file is reused. Roll over only when Leemage proves the previous
  // reservation cannot become a file. Use the same replacement ID on replay.
  for (let round = 0; pending.length && round < 5; round++) {
    const next: PendingUpload[] = [];
    const replace = (input: PendingUpload, fileId: string) =>
      next.push({ ...input, reservationId: input.itemId + ":" + fileId });
    let reservations;
    try {
      reservations = (await client.files.bulkPresign(projectId, { items: pending.map(input => ({
        item_id: input.reservationId,
        fileName: input.fileName,
        contentType: input.contentType,
        fileSize: input.buffer.byteLength,
        width: input.width,
        height: input.height,
      })) })).results;
    } catch (error) {
      for (const input of pending) fail(input, error);
      return outcomes;
    }
    const reserved = new Map(reservations.map(result => [result.index, result]));
    const ready = new Map<string, { input: PendingUpload; fileId: string }>();
    const toConfirm = (await mapWithConcurrency(pending, OUTBOUND_CONCURRENCY, async (input, index): Promise<Confirmation | null> => {
      try {
        const reservation = reserved.get(index);
        if (!reservation || (reservation.item_id && reservation.item_id !== input.reservationId))
          throw new Error("LEEMAGE_BULK_PRESIGN_MISMATCH");
        const { fileId } = reservation;
        if (reservation.status === "error") {
          if (fileId && reservation.error.code === "RESERVATION_GONE") {
            replace(input, fileId);
            return null;
          }
          if (fileId && reservation.error.code === "UPLOAD_EXPIRED") {
            await input.protect(fileId);
            return { input, fileId, expired: true };
          }
          throw new Error("LEEMAGE_BULK_" + reservation.error.code);
        }
        if (!fileId || reservation.item_id !== input.reservationId) throw new Error("LEEMAGE_BULK_PRESIGN_MISMATCH");
        await input.protect(fileId, reservation.status === "upload_ready" ? reservation.expiresAt : undefined);
        if (reservation.status === "already_confirmed") {
          ready.set(input.itemId, { input, fileId });
          return null;
        }
        await putLeemageUpload(reservation.presignedUrl, input.contentType, input.buffer);
        return { input, fileId, expired: false };
      } catch (error) {
        fail(input, error);
        return null;
      }
    })).filter(item => item !== null);

    if (toConfirm.length) {
      try {
        const { results } = await client.files.bulkConfirm(projectId, { items: toConfirm.map(({ input, fileId }) => ({
          fileId, variants: input.variants,
        })) }, { timeout: 45_000 });
        const confirmed = new Map(results.map(result => [result.index, result]));
        for (const [index, { input, fileId, expired }] of toConfirm.entries()) {
          const result = confirmed.get(index);
          if (result?.status === "confirmed" && result.fileId === fileId) ready.set(input.itemId, { input, fileId });
          else if (result?.status === "error" && (!result.fileId || result.fileId === fileId)) {
            if (expired && ["UPLOAD_NOT_FOUND", "FILE_NOT_FOUND", "UPLOAD_SIZE_MISMATCH"].includes(result.error.code)) replace(input, fileId);
            else fail(input, new Error("LEEMAGE_BULK_" + result.error.code));
          } else fail(input, new Error("LEEMAGE_BULK_CONFIRM_MISMATCH"));
        }
      } catch (error) {
        for (const { input } of toConfirm) fail(input, error);
      }
    }

    await mapWithConcurrency([...ready.values()], OUTBOUND_CONCURRENCY, async ({ input, fileId }) => {
      try {
        const file = await client.files.get(projectId, fileId);
        if (file.id !== fileId || file.size !== input.buffer.byteLength || file.mimeType !== input.contentType)
          throw new Error("LEEMAGE_BULK_FILE_MISMATCH");
        outcomes.set(input.itemId, { status: "fulfilled", value: file });
      } catch (error) {
        fail(input, error);
      }
    });
    pending = next;
  }
  for (const input of pending) fail(input, new Error("LEEMAGE_BULK_RESERVATION_UNAVAILABLE"));
  return outcomes;
}
