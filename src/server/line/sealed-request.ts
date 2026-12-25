import type { LineEnv } from "./config";
import { keyBytes } from "./recipient-crypto";
import type { LinePushMessage } from "./transport";

/** What a repeat must be: the same message to the same LINE address, byte for byte. */
export type StoredRequest = { to: string; message: LinePushMessage };
const VERSION = "v1:";
const bound = (claimId: string) => new TextEncoder().encode(JSON.stringify([VERSION, "line_now", claimId.toLowerCase()]));

/** Encrypted with the key of the stored LINE addresses and bound to this one message. Null: it can't be stored, so it
 * can't be sent. Never log the message, the address or an error from here. */
export async function sealRequest(claimId: string, request: StoredRequest, env: LineEnv = process.env): Promise<string | null> {
  try {
    const bytes = keyBytes(env);
    if (!bytes) return null;
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bound(claimId), tagLength: 128 }, key,
      new TextEncoder().encode(JSON.stringify([request.to, request.message])));
    return VERSION + Buffer.concat([iv, Buffer.from(sealed)]).toString("base64url");
  } catch { return null; }
}

/** Before the button a message was stored as its text alone, and it was sent as that text. */
function pushMessage(stored: unknown): LinePushMessage | null {
  if (typeof stored === "string") return stored ? { type: "text", text: stored } : null;
  if (typeof stored !== "object" || !stored || !("type" in stored)) return null;
  const { type, text, altText, contents } = stored as { type: unknown; text?: unknown; altText?: unknown; contents?: unknown };
  const usable = type === "text" ? typeof text === "string" && text : type === "flex" && typeof altText === "string" && altText && typeof contents === "object" && contents;
  return usable ? stored as LinePushMessage : null;
}

export async function openRequest(claimId: string, sealed: string, env: LineEnv = process.env): Promise<StoredRequest | null> {
  try {
    const bytes = keyBytes(env);
    if (!bytes || !sealed.startsWith(VERSION)) return null;
    const all = Buffer.from(sealed.slice(VERSION.length), "base64url");
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Uint8Array.from(all.subarray(0, 12)), additionalData: bound(claimId), tagLength: 128 },
      key, Uint8Array.from(all.subarray(12)));
    const [to, stored] = JSON.parse(new TextDecoder().decode(plain)) as unknown[];
    const message = pushMessage(stored);
    return typeof to === "string" && /^U[0-9a-f]{32}$/.test(to) && message ? { to, message } : null;
  } catch { return null; }
}
