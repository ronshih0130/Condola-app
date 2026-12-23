import { brandV2Enabled } from "./brand-v2";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { isUuid } from "./repair-rules";
import { deleteRepairObject } from "./ticket-photos";
import { hashVendorToken, vendorTokenAcceptable } from "./vendor-repair-rules";

/**
 * VEN-29-AC4a: a photo of the finished work belongs to the vendor alone until 「送出完工」. The rule itself is
 * app.b097_photo_shown (20261231235700_vendor_page_photos.sql). Here: 「移除」, and the clean-up after a job that ended without
 * that report. The database takes the photo off the repair first; then the picture is deleted, and one that could not be
 * deleted is tried again by the daily run.
 */
export type RemovePhotoResult = "removed" | "rejected_state";
type Remove = (path: string) => Promise<boolean>;

async function deletePicture(attachmentId: string, path: string, remove: Remove): Promise<boolean> {
  if (!(await remove(path))) return false;
  await svc(null, client => client.query("SELECT app.b097_photo_deleted($1::uuid)", [attachmentId]));
  return true;
}

/** 「移除」. Throws FlowError("errors.notFound") when the bearer is not admitted or the photo is not theirs (nothing changed). */
export async function removeVendorPhoto(token: string, photoId: string, remove: Remove = deleteRepairObject): Promise<RemovePhotoResult> {
  if (!vendorTokenAcceptable(token) || !isUuid(photoId)) throw new FlowError("errors.notFound");
  let result: { status?: unknown; path?: unknown };
  try {
    result = await svc(null, async client => (await client.query<{ r: { status?: unknown; path?: unknown } }>(
      "SELECT app.b097_vendor_remove_photo($1,$2,$3::uuid) AS r", [hashVendorToken(token), brandV2Enabled(), photoId])).rows[0].r);
  } catch (error) {
    const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
    if (code === "42501") throw new FlowError("errors.notFound");
    throw error;
  }
  if (result.status === "rejected_state") return "rejected_state";
  if (result.status !== "removed") throw new Error("Malformed photo removal");
  // The photo is off the repair already: a picture that can't be deleted now is not the vendor's to repeat.
  if (typeof result.path === "string") await deletePicture(photoId, result.path, remove).catch(error => logServerError("vendor_photo_delete", error));
  return "removed";
}

/** Once a day. Never throws. Returns how many pictures were deleted. */
export async function sweepVendorPhotos(remove: Remove = deleteRepairObject, limit = 200): Promise<number> {
  let deleted = 0;
  try {
    const waiting = await svc(null, async client => (await client.query<{ attachment_id: string; storage_path: string }>(
      "SELECT attachment_id::text,storage_path FROM app.b097_sweep_photos($1)", [limit])).rows);
    for (const photo of waiting) {
      try { if (await deletePicture(photo.attachment_id, photo.storage_path, remove)) deleted += 1; }
      catch (error) { logServerError("vendor_photo_delete", error); }
    }
  } catch (error) { logServerError("vendor_photo_sweep", error); }
  return deleted;
}
