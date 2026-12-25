import { heicFileToJpeg } from "./heic-browser";
import { PHOTO_HEADER_BYTES, sniffHeic } from "../server/repair-rules";

/** MGT-158-AC13a: a photo of a paper contract is stored with a long side of at most 2,000 pixels, unless it is very long. */
export const CONTRACT_PHOTO_LONG_EDGE = 2000;
/**
 * One contract may have 20 files and 10 MB in all, so a photo aims at a twentieth of that and a contract photographed page
 * by page always fits. Safari's files are about twice as large as Chrome's at the same quality. 0.5 is still clear at 8 point.
 */
export const CONTRACT_PHOTO_AIM = (10 * 1024 * 1024) / 20;
/**
 * A longer picture would get too narrow to read at 2,000 pixels, so it stays as it is: two A4 pages that a scan app joined
 * (2.8 times as long as wide), or a screenshot of a whole page. A phone's ordinary screenshot (2.2) is made smaller.
 */
const LONGEST_SHAPE = 2.5;
/** What the server stores. Anything else, an iPhone's HEIC, has to become a JPEG. */
const STORED = ["image/jpeg", "image/png", "image/webp"];
const QUALITIES = [0.8, 0.7, 0.6, 0.5];

/** An <img> applies the phone's rotation mark in every browser, for its size as well as its pixels. */
async function open(file: Blob): Promise<{ image: HTMLImageElement; close: () => void }> {
  const url = URL.createObjectURL(file);
  const image = new Image();
  const close = () => { image.src = ""; URL.revokeObjectURL(url); };
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("The picture can't be opened"));
      image.src = url;
    });
    // "load" can come before the pixels are ready, and a picture that can't be decoded would be drawn as an empty page.
    await image.decode();
    return { image, close };
  } catch (error) { close(); throw error; }
}

function draw(source: CanvasImageSource, width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No canvas");
  // JPEG has no transparency: without this a transparent PNG turns black.
  context.fillStyle = "#fff"; context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = true; context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, width, height);
  return canvas;
}

/** The original where nothing is to be gained; an error where it can't be made smaller. */
async function shrink(file: File): Promise<File> {
  const { image, close } = await open(file);
  let canvas: HTMLCanvasElement | undefined;
  try {
    const { naturalWidth, naturalHeight } = image, long = Math.max(naturalWidth, naturalHeight);
    if (!long) throw new Error("The picture has no size");
    const stored = STORED.includes(file.type);
    if (long > CONTRACT_PHOTO_LONG_EDGE && long > LONGEST_SHAPE * Math.min(naturalWidth, naturalHeight)) {
      if (stored) return file;
      throw new Error("Too long to be made smaller"); // The converter makes a JPEG in full size of it.
    }
    if (stored && long <= CONTRACT_PHOTO_LONG_EDGE && file.size <= CONTRACT_PHOTO_AIM) return file;
    const scale = Math.min(1, CONTRACT_PHOTO_LONG_EDGE / long);
    canvas = draw(image, Math.max(1, Math.round(naturalWidth * scale)), Math.max(1, Math.round(naturalHeight * scale)));
    let blob: Blob | null = null;
    for (const quality of QUALITIES) {
      blob = await new Promise<Blob | null>(resolve => canvas!.toBlob(resolve, "image/jpeg", quality));
      if (!blob?.size || blob.type !== "image/jpeg") throw new Error("The picture can't be saved");
      if (blob.size <= CONTRACT_PHOTO_AIM) break;
    }
    if (!blob) throw new Error("The picture can't be saved");
    if (stored && scale === 1 && blob.size >= file.size) return file;
    return new File([blob], `${file.name.replace(/\.[^.]+$/, "")}.jpg`, { type: "image/jpeg" });
  } finally {
    close();
    // Safari keeps a canvas's memory until its size is 0; a contract has many pages.
    if (canvas) canvas.width = canvas.height = 0;
  }
}

/**
 * The file to store for one chosen contract file. A PDF stays as it is. When a photo can't be made smaller, the original
 * goes on: the size and type limits decide about it.
 */
export async function prepareContractFile(file: File): Promise<File> {
  if (file.type === "application/pdf") return file;
  try {
    return await shrink(file);
  } catch {
    try {
      // Safari opens an iPhone's HEIC itself; other browsers need the converter.
      const heic = sniffHeic(new Uint8Array(await file.slice(0, PHOTO_HEADER_BYTES).arrayBuffer()));
      return heic ? await shrink(await heicFileToJpeg(file)) : file;
    } catch { return file; }
  }
}
