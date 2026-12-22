import { createHash, createHmac } from "node:crypto";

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
