import { createHash, randomBytes } from "node:crypto";
import type { LineEnv } from "./config";

/** What the button in a group carries: a random value that names the group and nobody in it. The database keeps only its hash. */
export const START_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const newStartToken = () => randomBytes(32).toString("base64url");
export const startTokenHash = (token: string) => createHash("sha256").update(`condola-owner-group-start-v1:${token}`).digest("hex");
export const startPage = (token: string) => `/m/owner-groups?start=${token}`;

/**
 * The address in that button. LINE opens it in the phone's own browser (openExternalBrowser, LINE URL scheme, read 2026-12-27), where staff are
 * usually signed in already. Null = this server doesn't know its own address, so there is no button.
 */
export function startLink(token: string, env: LineEnv = process.env): string | null {
  try {
    const site = new URL(env.CONDOLA_SITE_URL || (env.CONDOLA_ENV === "staging" ? "https://staging.condola.app" : ""));
    return START_TOKEN.test(token) && site.protocol === "https:" && !site.username && !site.password ? `${site.origin}/line-group/${token}?openExternalBrowser=1` : null;
  } catch { return null; }
}
