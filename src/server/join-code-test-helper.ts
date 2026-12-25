import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { joinByCode, type JoinContext, type JoinOutcome, type JoinRequest } from "./join-by-code";
import type { JoinInvitation, JoinProof } from "./join-code";
import { emailHash, inOwnTransaction, joinCodeHash } from "./join-code";
import { hashInviteToken, joinTarget } from "./auth";
import { query } from "./db";
import { shownTerms } from "./shown-terms";

type Typed = { email?: string; password?: string; name?: string; sessionEmail?: string; shown?: string };
/** The first step as a browser takes it. The code is read from the mail that the server wrote, never from the database. */
export async function askForCode(token: string, { email = "", password = "Fresh1234", name, sessionEmail = "", shown }: Typed = {}) {
  process.env.ESIGN_EMAIL_SECRET ||= "join-code-tests-only-".repeat(2);
  let code = "";
  const mail: JoinContext["mail"] = async (message) => {
    code = /(\d{6})/.exec(message.text)![1];
    return { ok: true, messageId: "test", provider: "cloudflare" };
  };
  const context: JoinContext = { meta: { ua: "join", ip: null }, sessionEmail, locale: "zh-TW", held: null, mail };
  const request: JoinRequest = { step: "send", token, email, password, confirm: password, consent: true, shown: shown ?? await shownTerms(), code: "", ...(name === undefined ? {} : { name }) };
  const sent = await joinByCode(request, context), hold = "hold" in sent ? sent.hold ?? null : null;
  return { sent, hold, code, request, context };
}

/** For tests that are about something after the code. A test whose invitation can't get a code hears it here: no refusal
 * may come from a missing code when the test asks about something else. */
export async function provedJoin(token: string, email?: string): Promise<JoinProof> {
  const { sent, hold, code } = await askForCode(token, { email });
  if (!hold || !code) throw new Error(`no code: ${JSON.stringify(sent)}`);
  // The limits have their own tests.
  await inOwnTransaction((c) => c.query("UPDATE app.plt59_email_codes SET sent_at = sent_at - interval '2 days' WHERE id = $1", [hold.id]));
  return { id: hold.id, email: hold.email, code, agreedAt: new Date(hold.agreedAt) };
}

/** What a join by this link needs: a code for a new account, nothing for an address with a password or a link whose first
 * step is closed. Whoever uses it for a refusal takes notForTheCode with it. */
export async function proofIfNew(token: string): Promise<JoinProof | null> {
  const open = await query(`SELECT 1 FROM invitations i WHERE i.code_hash = $1 AND i.status = 'pending' AND i.expires_at > now()
    AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email) = lower(i.email) AND coalesce(u.encrypted_password, '') <> '')`, [hashInviteToken(token)]);
  const target = open.rowCount ? await joinTarget(token, "", "", { ua: null, ip: null }) : null;
  return target && (target.ok || target.error !== "closed") ? provedJoin(token) : null;
}
/** Around a refusal that a test asks about: a missing code must not be the reason. */
export function notForTheCode<T extends object>(result: T): T {
  assert.ok(!("error" in result) || result.error !== "code", "a missing code must not answer for what the test asks");
  return result;
}

/** For tests without a database: a right code, and its row for a client that is made up. */
export function madeUpCode(invitation: JoinInvitation, email: string) {
  process.env.ESIGN_EMAIL_SECRET ||= "join-code-tests-only-".repeat(2);
  const row = { id: randomUUID(), org_id: invitation.orgId, invitation_id: invitation.id, email_hash: emailHash(email) };
  const proof: JoinProof = { id: row.id, email, code: "123456", agreedAt: new Date() };
  return { proof, row: { ...row, code_hash: joinCodeHash(row, proof.code), wrong_attempts: 0, voided_at: null, consumed_at: null, delivery: "accepted", live: true, wait: 0 } };
}

/** Both steps. */
export async function joinWithCode(token: string, password: string, email = "", sessionEmail = "", name?: string): Promise<JoinOutcome> {
  const { sent, hold, code, request, context } = await askForCode(token, { email, password, name, sessionEmail });
  return hold ? joinByCode({ ...request, step: "join", code }, { ...context, held: hold }) : sent;
}
