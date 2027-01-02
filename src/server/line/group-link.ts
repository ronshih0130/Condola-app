import { createHash, createHmac } from "node:crypto";
import type { LineEnv } from "./config";

/** What the button in a group carries: a value that names the group and nobody in it. The database keeps only its hash. */
export const START_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** One for each time the account is added (`joined` = LINE's time). Made from the server's own key, so the same button can be shown again and nobody else can make one. */
export const startTokenOf = (pepper: string, channelId: string, group: string, joined: Date) =>
  createHmac("sha256", pepper).update(JSON.stringify(["condola-owner-group-button-v1", channelId, group, joined.getTime()])).digest("base64url");
export const startTokenHash = (token: string) => createHash("sha256").update(`condola-owner-group-start-v1:${token}`).digest("hex");
/** What a card's button was about when it was shown, as a checksum: our ids and the names on the card, never the names themselves. */
export const cardSeal = (about: unknown) => createHash("sha256").update(`condola-owner-group-card-v1:${JSON.stringify(about)}`).digest("hex").slice(0, 32);
export const startPage = (token: string) => `/m/owner-groups?start=${token}`;

/** This server's own address, or null when it doesn't know it. */
export function siteOrigin(env: LineEnv = process.env): string | null {
  try {
    const site = new URL(env.CONDOLA_SITE_URL || (env.CONDOLA_ENV === "staging" ? "https://staging.condola.app" : ""));
    return site.protocol === "https:" && !site.username && !site.password ? site.origin : null;
  } catch { return null; }
}

/**
 * The address in that button. LINE opens it in the phone's own browser (openExternalBrowser, LINE URL scheme, read 2026-12-27), where staff are
 * usually signed in already. Null = this server doesn't know its own address, so there is no button.
 */
export function startLink(token: string, env: LineEnv = process.env): string | null {
  const origin = siteOrigin(env);
  return origin && START_TOKEN.test(token) ? `${origin}/line-group/${token}?openExternalBrowser=1` : null;
}
