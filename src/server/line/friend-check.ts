import type { Client } from "pg";
import { finishAfterResponse } from "../after-response";
import type { LineEnv } from "./config";
import { providerUserHash } from "./identity-hash";
import { rememberVerifiedRecipientOn } from "./recipient";
import { resolveLineAccessToken, type LineAccessTokenResolver } from "./secrets";

/**
 * Whether LINE lets the official account reach this person. Only "yes" is an answer: LINE says 404 both for somebody
 * who isn't a friend, for somebody who blocked the account and for somebody without consent, so anything but a clear
 * yes changes nothing. Needs the Messaging API channel's own token, not the LINE Login channel's link to the account.
 * No token, subject, profile or answer is ever logged or kept.
 */
export type LineFriendCheck = (channelId: string, subject: string) => Promise<boolean>;
export function createLineFriendCheck(
  deps: { fetch?: typeof fetch; env?: LineEnv; resolveAccessToken?: LineAccessTokenResolver; timeoutMs?: number } = {},
): LineFriendCheck {
  return async (channelId, subject) => {
    try {
      if (!/^U[0-9a-f]{32}$/.test(subject)) return false;
      const token = await (deps.resolveAccessToken ?? (id => resolveLineAccessToken(id, { env: deps.env ?? process.env })))(channelId);
      if (!token) return false;
      const response = await (deps.fetch ?? fetch)(`https://api.line.me/v2/bot/profile/${subject}`, {
        headers: { Authorization: `Bearer ${token}` }, cache: "no-store", redirect: "manual",
        signal: AbortSignal.timeout(deps.timeoutMs ?? 3000),
      });
      if (response.status !== 200) return false;
      const profile: unknown = await response.json();
      return !!profile && typeof profile === "object" && (profile as Record<string, unknown>).userId === subject;
    } catch { return false; }
  };
}

type Verified = Parameters<typeof rememberVerifiedRecipientOn>[1];
type Later = () => Promise<void>;
const later = new WeakMap<Client, Later[]>();

/** For the transaction that verified the person: keep the address, and note when LINE should be asked about them. */
export async function captureVerifiedRecipientOn(c: Client, input: Verified, check: LineFriendCheck = createLineFriendCheck()) {
  await rememberVerifiedRecipientOn(c, input);
  const tasks = later.get(c);
  if (!tasks || !/^U[0-9a-f]{32}$/.test(input.subject) || !input.identityPepper) return;
  const hash = providerUserHash(input.providerId, input.subject, input.identityPepper);
  // A database exception must not poison the caller's verified ingress transaction.
  await c.query("SAVEPOINT line_friend_check");
  let unknown = false;
  try { unknown = (await c.query<{ ask: boolean }>("SELECT app.line_friend_unknown($1,$2,$3) AS ask", [input.orgId, input.channelId, hash])).rows[0]?.ask === true; }
  catch { await c.query("ROLLBACK TO SAVEPOINT line_friend_check"); }
  await c.query("RELEASE SAVEPOINT line_friend_check");
  if (unknown) tasks.push(() => confirmFriend(input, hash, check));
}

async function confirmFriend(input: Verified, hash: string, check: LineFriendCheck) {
  try {
    // Before the question: an unfollow that arrives while LINE answers is newer and wins.
    const checkedAt = new Date();
    if (!await check(input.channelId, input.subject)) return;
    const { svc } = await import("../db");
    await svc(null, async c => {
      const confirmed = (await c.query<{ ok: boolean }>("SELECT app.line_friend_confirmed($1,$2,$3) AS ok", [input.channelId, hash, checkedAt])).rows[0]?.ok === true;
      // Somebody who had left the account has no address kept; now it may be kept again.
      if (confirmed) await rememberVerifiedRecipientOn(c, input);
    });
  } catch { console.warn("line_friend_check_failed"); }
}

/** Runs `work` in its transaction, and the questions it left only after the commit, with the connection given back. */
export async function withFriendChecks<T>(work: (join: (c: Client) => void) => Promise<T>): Promise<T> {
  const tasks: Later[] = [];
  const result = await work(c => { later.set(c, tasks); });
  if (tasks.length) await finishAfterResponse(Promise.all(tasks.map(task => task())));
  return result;
}

export async function friendCheckOn(c: Client, orgId: string): Promise<boolean> {
  return (await c.query<{ on: boolean }>('SELECT app.line_friend_check_on($1) AS "on"', [orgId])).rows[0]?.on === true;
}

/** The option to add the official account on LINE's own consent screen. Off unless the company's check is on and the
 * platform switch also says `prompt`: LINE documents it only for a LINE Login channel with a linked official account. */
export async function friendPromptOn(c: Client, orgId: string): Promise<boolean> {
  return (await c.query<{ prompt: boolean }>(`SELECT app.line_friend_check_on($1) AND EXISTS (
    SELECT 1 FROM public.platform_settings WHERE key='line_friend_check' AND value->'prompt'='true'::jsonb) AS prompt`, [orgId])).rows[0]?.prompt === true;
}
