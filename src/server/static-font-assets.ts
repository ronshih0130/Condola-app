import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createHash } from "node:crypto";

// Shared with the stamp's bundled CJK fallback. One pin for this exact asset.
export const FALLBACK_FONT_PATH = "/fonts/DroidSansFallback-subset.ttf";
export const FALLBACK_BYTES = 2810796;
export const FALLBACK_SHA = "2fad7e4880d165f191bd016b19f132cf302f5641dc2b60ec59bf147cf232130b";
export const KAI_FONT_PATH = "/fonts/LXGWWenKaiTC-Regular-Big5-subset.ttf";

type FontPath = typeof FALLBACK_FONT_PATH | typeof KAI_FONT_PATH;
export type FontAssetStage = "fetch" | "length" | "hash";

function isWorkerRuntime() {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

async function fetchFontAsset(path: FontPath, nodeOrigin: () => string | URL | undefined): Promise<Response> {
  // Synchronous lookup: no dev proxy/network initialization. Context absence
  // permits an origin fetch only in plain Node, never in workerd.
  let context;
  try { context = getCloudflareContext(); }
  catch (error) { if (isWorkerRuntime()) throw error; }
  if (context) {
    const assets = context.env.ASSETS;
    if (!assets) throw new Error("missing ASSETS");
    // Resolve the fixed path against the current version's asset binding,
    // never against the public Worker hostname or request data.
    return assets.fetch(new Request(new URL(path, "https://assets.local"), { redirect: "manual" }));
  }
  const origin = nodeOrigin();
  if (!origin) throw new Error("missing font origin");
  const base = new URL(origin);
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password) throw new Error("invalid font origin");
  return fetch(new URL(path, base), { redirect: "manual" });
}

/** Read an exact-size static font without following redirects or buffering an
 * unbounded response. SHA may be checked here or at the consumer's parse step
 * (the stamp also accepts trusted injected/bundled bytes at that step).
 */
export async function readStaticFontBytes(options: {
  path: FontPath;
  length: number;
  sha256?: string;
  nodeOrigin?: () => string | URL | undefined;
  onFailure?: (stage: FontAssetStage, error: unknown, status?: number) => void;
}): Promise<Uint8Array> {
  let stage: FontAssetStage = "fetch";
  let status: number | undefined;
  try {
    const response = await fetchFontAsset(options.path, options.nodeOrigin ?? (() => process.env.APP_URL));
    status = response.status;
    if (status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("font response");
    }
    const reader = response.body.getReader();
    const bytes = new Uint8Array(options.length);
    let offset = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > bytes.length) {
          stage = "length";
          throw new Error("font length");
        }
        bytes.set(value, offset); offset += value.length;
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      throw error;
    } finally { reader.releaseLock(); }
    stage = "length";
    if (offset !== bytes.length) throw new Error("font length");
    if (options.sha256 !== undefined) {
      stage = "hash";
      if (createHash("sha256").update(bytes).digest("hex") !== options.sha256) throw new Error("font hash");
    }
    return bytes;
  } catch (error) {
    options.onFailure?.(stage, error, status);
    throw error;
  }
}
