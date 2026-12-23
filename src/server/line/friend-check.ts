import type { Client } from "pg";
import type { LineFlow } from "./login-link";

/**
 * Whether this person has added the official account that is linked to the LINE Login channel, asked with the access
 * token of this very sign-in. Yes, no, or null: an error, a slow or an unclear answer says nothing.
 * The token, the person and the answer's text are never logged or kept.
 */
export type LineFriendship = (accessToken: string) => Promise<boolean | null>;
export function createLineFriendship(deps: { fetch?: typeof fetch; timeoutMs?: number } = {}): LineFriendship {
  return async accessToken => {
    try {
      if (!/^[\x21-\x7e]{1,4096}$/.test(accessToken)) return null;
      const response = await (deps.fetch ?? fetch)("https://api.line.me/friendship/v1/status", {
        headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store", redirect: "manual",
        signal: AbortSignal.timeout(deps.timeoutMs ?? 3000),
      });
      if (response.status !== 200) return null;
      const answer: unknown = await response.json();
      const friend = answer && typeof answer === "object" ? (answer as Record<string, unknown>).friendFlag : null;
      return typeof friend === "boolean" ? friend : null;
    } catch { return null; }
  };
}

type Answer = { flow: string; identityHash: string; friend: boolean; checkedAt: Date; byPage?: boolean };
async function keepFriendship(answer: Answer, keepAddress: (c: Client) => Promise<unknown>) {
  const { svc } = await import("../db");
  await svc(null, async c => {
    const written = (await c.query<{ ok: boolean }>("SELECT app.line_friend_answered($1,$2,$3,$4,$5) AS ok",
      [answer.flow, answer.identityHash, answer.friend, answer.checkedAt, answer.byPage === true])).rows[0]?.ok === true;
    // Somebody who had left the account has no address kept; now it may be kept again.
    if (written && answer.friend) await keepAddress(c);
  });
}

/** One question to LINE and one write, both outside the sign-in's transaction. Nothing here can fail the sign-in. */
export async function askFriendship(ask: LineFriendship, accessToken: string, flow: string, identityHash: string, keepAddress: (c: Client) => Promise<unknown>) {
  try {
    // Before the question: somebody who leaves while LINE answers is newer and wins.
    const checkedAt = new Date(), friend = await ask(accessToken);
    if (friend !== null) await keepFriendship({ flow, identityHash, friend, checkedAt }, keepAddress);
  } catch { console.warn("line_friend_check_failed"); }
}

/** Inside LINE only the page can ask. Its answer counts for the person the ID token proves, and for nobody else. */
export async function pageFriendship(answer: Answer, keepAddress: (c: Client) => Promise<unknown>) {
  try { await keepFriendship({ ...answer, byPage: true }, keepAddress); } catch { console.warn("line_friend_check_failed"); }
}

/** In the join's transaction, right after the link: what LINE answered earlier in this sign-in, if it did. */
export async function applyFriendshipOn(c: Client, f: Pick<LineFlow, "id">) {
  const { present } = (await c.query<{ present: boolean }>("SELECT to_regprocedure('app.line_friend_joined(uuid)') IS NOT NULL AS present")).rows[0] ?? { present: false };
  if (present) await c.query("SELECT app.line_friend_joined($1)", [f.id]);
}

/** False on a database that doesn't have the check yet, where signing in is as before, and while the platform's switch is off.
 * Otherwise app.line_friend_check_on decides. */
export const FRIEND_CHECK_POSSIBLE = `(to_regprocedure('app.line_friend_check_on(uuid)') IS NOT NULL
    AND EXISTS (SELECT 1 FROM public.platform_settings WHERE key='line_friend_check' AND value->'enabled'='true'::jsonb))`;
export async function friendCheckOn(c: Client, orgId: string): Promise<boolean> {
  const { possible } = (await c.query<{ possible: boolean }>(`SELECT ${FRIEND_CHECK_POSSIBLE} AS possible`)).rows[0] ?? { possible: false };
  if (possible !== true) return false;
  return (await c.query<{ on: boolean }>('SELECT app.line_friend_check_on($1) AS "on"', [orgId])).rows[0]?.on === true;
}

/** Ask only after friendCheckOn. The option to add the official account on LINE's own consent screen. Off unless the company's check is on and the
 * platform switch also says `prompt`: LINE documents it only for a LINE Login channel with a linked official account. */
export async function friendPromptOn(c: Client, orgId: string): Promise<boolean> {
  return (await c.query<{ prompt: boolean }>(`SELECT app.line_friend_check_on($1) AND EXISTS (
    SELECT 1 FROM public.platform_settings WHERE key='line_friend_check' AND value->'prompt'='true'::jsonb) AS prompt`, [orgId])).rows[0]?.prompt === true;
}
