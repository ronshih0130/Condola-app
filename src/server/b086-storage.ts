import { createHash } from "node:crypto";
import { FlowError } from "./errors";
import { sniffPhotoMime } from "./repair-rules";

export const SCREENSHOT_BUCKET = "payment-report-screenshots-private";
export const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;
const TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
export function screenshotMeta(mime: string, size: number) {
  if (!TYPES.has(mime) || !Number.isInteger(size) || size < 1 || size > SCREENSHOT_MAX_BYTES) throw new FlowError("errors.photoType");
  return { mime, size };
}
export function screenshotBytes(bytes: Uint8Array, mime: string, size: number) {
  screenshotMeta(mime, size);
  if (bytes.length !== size) throw new FlowError("errors.photoSize");
  if (sniffPhotoMime(bytes) !== mime) throw new FlowError("errors.photoType");
  return createHash("sha256").update(bytes).digest("hex");
}
function config() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!url || !key) throw new FlowError("errors.photoStorage");
  return { url, key };
}
function encoded(path: string) { return path.split("/").map(encodeURIComponent).join("/"); }
async function request(method: string, path: string) {
  const { url, key } = config();
  try { return await fetch(`${url}/storage/v1${path}`, { method, cache: "no-store", signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${key}`, apikey: key } }); }
  catch { throw new FlowError("errors.photoStorage"); }
}
export async function readScreenshotObject(path: string): Promise<Uint8Array> {
  const response = await request("GET", `/object/${SCREENSHOT_BUCKET}/${encoded(path)}`);
  if (!response.ok || !response.body) throw new FlowError("errors.photoStorage");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.length;
      if (total > SCREENSHOT_MAX_BYTES) throw new FlowError("errors.photoSize");
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return new Uint8Array(Buffer.concat(chunks, total));
}
export async function deleteScreenshotObject(path: string) {
  const response = await request("DELETE", `/object/${SCREENSHOT_BUCKET}/${encoded(path)}`);
  if (!response.ok && response.status !== 404) throw new FlowError("errors.photoStorage");
}

/** Store verified bytes under a path for which no client upload grant exists. */
export async function sealScreenshotObject(path: string, bytes: Uint8Array, mime: string, hash: string) {
  const { url, key } = config();
  let response: Response;
  try {
    response = await fetch(`${url}/storage/v1/object/${SCREENSHOT_BUCKET}/${encoded(path)}`, {
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${key}`, apikey: key, "content-type": mime, "x-upsert": "false" },
      body: Buffer.from(bytes),
    });
  } catch { throw new FlowError("errors.photoStorage"); }
  // A prior attempt may have committed even when its response failed;
  // accept an existing object only after independently reading matching bytes.
  // This also avoids depending on a particular duplicate-object status code.
  if (!response.ok) await response.body?.cancel().catch(() => undefined);
  const stored = await readScreenshotObject(path);
  if (screenshotBytes(stored, mime, bytes.length) !== hash) throw new FlowError("errors.photoStorage");
}
