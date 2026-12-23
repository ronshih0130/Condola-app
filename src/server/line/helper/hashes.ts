import { createHash, createHmac, randomBytes } from "node:crypto";
import { plainText } from "./words";

/** Keyed like the LINE user hash (identity-hash.ts), in its own domain, so a group can never equal a person. */
export function groupHash(providerId: string, groupId: string, pepper: string): string {
  return createHmac("sha256", pepper).update(JSON.stringify(["helper-group", providerId, groupId])).digest("hex");
}

/** One LINE event, for exactly-once writes. */
export function helperEventHash(channelId: string, webhookEventId: string): string {
  return createHash("sha256").update(JSON.stringify(["helper-event", channelId, webhookEventId])).digest("hex");
}

/**
 * The one-time phrase is random hex, 24 to 64 characters (96 bits or more), so an unkeyed hash cannot be guessed.
 * Spaces, hyphens, letter case and full-width characters do not matter. Null = this text is not a phrase at all.
 * scripts/helper-group-prepare.mjs repeats these two steps; a test keeps them equal.
 */
export function normalizePhrase(text: string): string | null {
  if (text.length > 200) return null;
  const value = text.normalize("NFKC").replace(/[\s-]/g, "").toLowerCase();
  return /^[0-9a-f]{24,64}$/.test(value) ? value : null;
}
export function phraseHash(phrase: string): string {
  return createHash("sha256").update(`condola-helper-phrase-v1:${phrase}`).digest("hex");
}

/** A message id, keyed, so our copy of a message can be found again when it is edited or unsent. */
export function messageHash(channelId: string, messageId: string, pepper: string): string {
  return createHmac("sha256", pepper).update(JSON.stringify(["helper-message", channelId, messageId])).digest("hex");
}

/** The sentence a button posts, keyed: only this is kept. Spaces and full-width characters do not matter. */
export function sentenceHash(channelId: string, sentence: string, pepper: string): string {
  return createHmac("sha256", pepper).update(JSON.stringify(["helper-sentence", channelId, plainText(sentence)])).digest("hex");
}

/** What was already offered once, keyed, so the few characters it is made from cannot be guessed back. */
export function matterHash(channelId: string, matter: string, pepper: string): string {
  return createHmac("sha256", pepper).update(JSON.stringify(["helper-matter", channelId, matter])).digest("hex");
}

const HANDLE = /^helper:([A-Za-z0-9_-]{43})$/;
/** What a 「確認」 button carries: a random value that names nothing. The database keeps only its hash. */
export function newHandle(): { data: string; hash: string } {
  const value = randomBytes(32).toString("base64url");
  return { data: `helper:${value}`, hash: handleHash(value) };
}
const handleHash = (value: string) => createHash("sha256").update(`condola-helper-handle-v1:${value}`).digest("hex");
/** Null = not one of the helper's buttons. */
export function readHandle(data: string): string | null {
  const value = data.match(HANDLE)?.[1];
  return value ? handleHash(value) : null;
}
