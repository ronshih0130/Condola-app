import type { LineEnv } from "./config";

const SUBJECT = /^U[0-9a-f]{32}$/;
const VERSION = "v1:";
const PAYLOAD = /^v1:[A-Za-z0-9_-]{82}$/;
type Binding = { providerId: string; providerUserHash: string };

/** Dedicated standard-base64 key, with no demo or derived-key fallback. */
export function keyBytes(env: LineEnv): Uint8Array<ArrayBuffer> | null {
  const value = env.LINE_RECIPIENT_ENCRYPTION_KEY?.trim();
  if (!value || !/^[A-Za-z0-9+/]{43}=?$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== 32 || decoded.toString("base64").replace(/=$/, "") !== value.replace(/=$/, "")) return null;
  return Uint8Array.from(decoded);
}

function aad(binding: Binding) {
  return new TextEncoder().encode(JSON.stringify([VERSION, binding.providerId, binding.providerUserHash]));
}

/** Versioned 12-byte IV || 33-byte ciphertext || 16-byte authentication tag. */
export async function encryptRecipient(subject: string, binding: Binding, env: LineEnv = process.env): Promise<string | null> {
  try {
    const bytes = keyBytes(env);
    if (!bytes || !SUBJECT.test(subject)) return null;
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(binding), tagLength: 128 },
      key, new TextEncoder().encode(subject));
    return VERSION + Buffer.concat([iv, Buffer.from(sealed)]).toString("base64url");
  } catch {
    return null;
  }
}

export async function decryptRecipient(payload: string, binding: Binding, env: LineEnv = process.env): Promise<string | null> {
  try {
    const bytes = keyBytes(env);
    if (!bytes || !PAYLOAD.test(payload)) return null;
    const encoded = payload.slice(VERSION.length);
    const sealed = Buffer.from(encoded, "base64url");
    if (sealed.length !== 61 || sealed.toString("base64url") !== encoded) return null;
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: Uint8Array.from(sealed.subarray(0, 12)), additionalData: aad(binding), tagLength: 128,
    }, key, Uint8Array.from(sealed.subarray(12)));
    const subject = new TextDecoder().decode(plain);
    return SUBJECT.test(subject) ? subject : null;
  } catch {
    return null;
  }
}
