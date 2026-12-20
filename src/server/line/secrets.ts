import type { LineEnv } from "./config";
import type { SecretResolver } from "./webhook";

/** Server-only entry point, imported only by the API route. No network or secret logging.
 * LINE_CHANNEL_SECRETS maps secret refs to {secret, identityPepper, destination}.
 */
export const resolveLocalLineSecret: SecretResolver = async ref => {
  try {
    const entries: unknown = JSON.parse(process.env.LINE_CHANNEL_SECRETS ?? "null");
    if (!entries || typeof entries !== "object" || Array.isArray(entries) || !Object.hasOwn(entries, ref)) return null;
    const value = (entries as Record<string, unknown>)[ref];
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const { secret, identityPepper, destination } = value as Record<string, unknown>;
    if (![secret, identityPepper, destination].every(v => typeof v === "string" && v.trim().length > 0)) return null;
    return { secret: secret as string, identityPepper: identityPepper as string, destination: destination as string };
  } catch { return null; }
};

export type LineAccessTokenResolver = (channelId: string) => string | null | Promise<string | null>;
type TokenRefLookup = (channelId: string) => string | null | Promise<string | null>;

/** Authorized system callers supply the already scoped channel id. A read-only system svc
 * transaction (no new role SQL in source: S3ALINE-AUTH-5 source guard); it never logs query
 * errors, and resolveLineAccessToken turns any failure into a closed null.
 */
async function lookupMessagingTokenRef(channelId: string, errorLog?: "caller"): Promise<string | null> {
  const { svc } = await import("../db");
  return svc(null, async c => (await c.query<{ messaging_access_token_ref: string }>(
    "SELECT messaging_access_token_ref FROM public.line_channels WHERE id=$1 AND is_active", [channelId],
  )).rows[0]?.messaging_access_token_ref ?? null, { readOnly: true, errorLog });
}

/** Server-only: refs are stored in line_channels, values in LINE_MESSAGING_TOKENS.
 * Missing or invalid configuration and lookup errors fail closed without logs.
 */
export async function resolveLineAccessToken(
  channelId: string,
  { env = process.env, lookupRef, errorLog }: { env?: LineEnv; lookupRef?: TokenRefLookup; errorLog?: "caller" } = {},
): Promise<string | null> {
  try {
    const entries: unknown = JSON.parse(env.LINE_MESSAGING_TOKENS ?? "null");
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return null;
    const ref = await (lookupRef ? lookupRef(channelId) : lookupMessagingTokenRef(channelId, errorLog));
    if (!ref || !Object.hasOwn(entries, ref)) return null;
    const value = (entries as Record<string, unknown>)[ref];
    return typeof value === "string" && /^[\x21-\x7e]+$/.test(value) ? value : null;
  } catch { return null; }
}
