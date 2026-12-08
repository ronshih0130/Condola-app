import { heicFileToJpeg, HeicSizeError } from "./heic-browser";
import { normalizePhotoMime, PHOTO_HEADER_BYTES, PHOTO_MAX_BYTES, sniffHeic, sniffPhotoMime } from "../server/repair-rules";

export class PhotoPickError extends Error {
  constructor(public readonly problem: "type" | "size") { super("Invalid photo"); }
}

/** Shared by the picker and savePhotoRepair: validate the converted bytes, not just the file extension. */
export async function preparePhoto(original: File, convert = heicFileToJpeg) {
  let file = original;
  const header = new Uint8Array(await file.slice(0, PHOTO_HEADER_BYTES).arrayBuffer());
  if (sniffHeic(header) || /\.(heic|heif)$/i.test(file.name) || /^image\/hei[cf]$/i.test(file.type)) {
    try { file = await convert(file); }
    catch (err) { throw new PhotoPickError(err instanceof HeicSizeError ? "size" : "type"); }
  }
  const mime = sniffPhotoMime(new Uint8Array(await file.slice(0, PHOTO_HEADER_BYTES).arrayBuffer()));
  if (!mime || (file.type !== "" && normalizePhotoMime(file.type) !== mime) || file.size <= 0) {
    throw new PhotoPickError("type");
  }
  if (file.size > PHOTO_MAX_BYTES) throw new PhotoPickError("size");
  return { file, mime };
}
