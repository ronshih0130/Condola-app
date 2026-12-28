import { randomBytes } from "node:crypto";
import { guardEffectiveSession } from "../b017-custom-role-governance";
import { pageBrandV4 } from "../brand-v4";
import { svc, tx } from "../db";
import { mayOwnerGroups } from "../owner-group-setup";
import type { Session } from "../types";
import { readLineConfig, type LineEnv } from "./config";
import { siteOrigin } from "./group-link";
import type { LineCodeExchange } from "./login-link";
import { lineHash, verifyLoginToken } from "./login-token";
import { lineAuthorizationUrl } from "./oauth-authorize";
import { createLineCodeExchange } from "./oauth-exchange";
import { resolveLocalLineSecret } from "./secrets";
import { providerUserHash, type SecretResolver } from "./webhook";

/**
 * PLT-60: an admin or manager connects a LINE account, so that a tap in a new owners' group is recognised. It signs nobody in, sends nothing and has its
 * own two tables; the LINE sign-in and its links aren't touched. LINE's number is kept only as the hash its messages are compared by; name and picture aren't read.
 */
export const STAFF_LINE_CALLBACK = "/api/staff-line/callback";
/** On 我的帳號. `may` = the role allows it; `open` = may connect here now; `connected` = since when, also when the role or a switch has changed since: ending it is
 * always possible. `several` = starts groups for more than one company, so a tap alone doesn't say for which. */
export type StaffLine = { may: boolean; open: boolean; connected: string | null; several: boolean };
/** taken = this LINE account belongs to a colleague; off = not available at the moment; failed = anything else, nothing was changed. */
export type StaffLineResult = "ok" | "taken" | "off" | "failed";
type Deps = { env?: LineEnv; exchange?: LineCodeExchange; resolve?: SecretResolver };
type Claimed = { flow: string; nonce: string; login: string; loginRef: string; messageRef: string; provider: string };
const PROOF = /^[\w-]{43}$/;
const random = () => randomBytes(32).toString("base64url");
const callbackOf = (env: LineEnv) => { const origin = siteOrigin(env); return origin && readLineConfig(env).platformEnabled ? origin + STAFF_LINE_CALLBACK : null; };

/** Null = there is no row: another kind of person, the 3.0 page, or neither connected nor possible. A failed read leaves it out, too.
 * Nobody is refused here, also not with a custom role: it stands on everybody's own page, and the database says what this person may do now. */
export async function staffLine(session: Session, env: LineEnv = process.env): Promise<StaffLine | null> {
  if (session.kind !== "staff" || session.environment !== "live" || !await pageBrandV4(session.orgId)) return null;
  const said = await tx(session.userId, async client => (await client.query<{ said: StaffLine }>("SELECT app.staff_line_status($1) AS said", [session.orgId])).rows[0].said, session, { readOnly: true }).catch(() => null);
  if (!said) return null;
  const line = { ...said, open: said.open && mayOwnerGroups(session) && callbackOf(env) !== null };
  return line.open || line.connected ? line : null;
}

/** LINE's sign-in page for this person, and what only this browser may know (`keep`). Null = not available. */
export async function beginStaffLine(input: Session, env: LineEnv = process.env): Promise<{ url: string; keep: string } | null> {
  const session = await guardEffectiveSession(input, null), redirectUri = callbackOf(env);
  if (!redirectUri || !mayOwnerGroups(session) || !await pageBrandV4(session.orgId)) return null;
  const state = random(), keep = random(), nonce = random();
  const channelId = await tx(session.userId, async client => (await client.query<{ id: string | null }>("SELECT app.staff_line_begin($1,$2,$3,$4,$5) AS id",
    [session.orgId, session.sessionId, lineHash(state), lineHash(keep), lineHash(nonce)])).rows[0].id, session);
  return channelId ? { url: lineAuthorizationUrl({ channelId, redirectUri, state, nonce, verifier: keep }), keep } : null;
}

/** LINE sent the person back. LINE's own answer to this server says which account it was; nothing in the address does. */
export async function finishStaffLine(input: Session, back: { state: string | null; code: string | null; keep: string | undefined }, { env = process.env, exchange = createLineCodeExchange(), resolve = resolveLocalLineSecret }: Deps = {}): Promise<StaffLineResult> {
  const session = await guardEffectiveSession(input, null), redirectUri = callbackOf(env), { state, code, keep } = back;
  if (!redirectUri || !mayOwnerGroups(session) || !await pageBrandV4(session.orgId)) return "off";
  if (!state || !PROOF.test(state) || !keep || !PROOF.test(keep)) return "failed";
  const flow = await svc(null, async client => (await client.query<{ flow: Claimed | null }>("SELECT app.staff_line_claim($1,$2,$3,$4,$5) AS flow", [session.orgId, session.userId, session.sessionId, lineHash(state), lineHash(keep)])).rows[0]?.flow ?? null);
  // Without a code the person has said no at LINE's.
  if (!flow || !code || code.length > 4096) return "failed";
  const [login, message] = [await resolve(flow.loginRef), await resolve(flow.messageRef)];
  // The tap is recognised by the messages' key, so a sign-in with another key would save a number that never matches.
  if (!login || !message || login.identityPepper !== message.identityPepper) return "off";
  let user: string;
  try {
    user = await verifyLoginToken(await exchange({ code, verifier: keep, redirectUri, channelId: flow.login, secretRef: flow.loginRef }), login.secret, flow.login, flow.nonce);
  } catch { return "failed"; }
  const said = await svc(null, async client => (await client.query<{ said: string }>("SELECT app.staff_line_save($1,$2) AS said", [flow.flow, providerUserHash(flow.provider, user, message.identityPepper)])).rows[0].said);
  return said === "ok" || said === "taken" ? said : "failed";
}
