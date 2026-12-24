import type { LineEnv } from "./config";
import { keyBytes } from "./recipient-crypto";

/** What a repeat must be: the same text to the same LINE address. */
export type StoredRequest = { to: string; text: string };
const VERSION = "v1:";
const bound = (claimId: string) => new TextEncoder().encode(JSON.stringify([VERSION, "line_now", claimId.toLowerCase()]));

/** Encrypted with the key of the stored LINE addresses and bound to this one message. Null: it can't be stored, so it
 * can't be sent. Never log the text, the address or an error from here. */
export async function sealRequest(claimId: string, request: StoredRequest, env: LineEnv = process.env): Promise<string | null> {
  try {
    const bytes = keyBytes(env);
    if (!bytes) return null;
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bound(claimId), tagLength: 128 }, key,
      new TextEncoder().encode(JSON.stringify([request.to, request.text])));
    return VERSION + Buffer.concat([iv, Buffer.from(sealed)]).toString("base64url");
  } catch { return null; }
}

export async function openRequest(claimId: string, sealed: string, env: LineEnv = process.env): Promise<StoredRequest | null> {
  try {
    const bytes = keyBytes(env);
    if (!bytes || !sealed.startsWith(VERSION)) return null;
    const all = Buffer.from(sealed.slice(VERSION.length), "base64url");
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Uint8Array.from(all.subarray(0, 12)), additionalData: bound(claimId), tagLength: 128 },
      key, Uint8Array.from(all.subarray(12)));
    const [to, text] = JSON.parse(new TextDecoder().decode(plain)) as unknown[];
    return typeof to === "string" && /^U[0-9a-f]{32}$/.test(to) && typeof text === "string" && text ? { to, text } : null;
  } catch { return null; }
}
