// Joining through LINE accepts the text that the page showed (real routes and transactions, a stand-in provider, real PostgreSQL).
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { provisionAcceptedLogin } from "./auth";
import { createUnifiedLiffHandlers } from "./line/entry";
import { randomProof } from "./line/login-link";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { lineHash } from "./line/login-token";
import { phoneCookieNames, phoneSlot, sealPhoneTicks } from "./line/phone-return";
import { resetAndSeed } from "./seed";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { phoneInvitation, seedPhoneTenant } from "./test-phone-tenant";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", previousEnv = { ...process.env };
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex");
const nonces = new Map<string, { nonce: string; sub: string }>(), mails: string[] = [];
let exchanges = 0;
function jwt(claims: { nonce?: string; sub: string }) {
 const now = Math.floor(Date.now() / 1000);
 const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "plt59-local", ...claims, iat: now - 1, exp: now + 300 }]
  .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return raw + "." + createHmac("sha256", secret).update(raw).digest("base64url");
}
const handlers = createLineHandlers({
 resolveSecret: async () => ({ secret, identityPepper: pepper, destination: "plt59-local" }),
 exchangeCode: async ({ code }) => { exchanges++; return jwt(nonces.get(code)!); },
 sendJoinMail: async mail => { mails.push(mail.text); return { ok: true, messageId: "fake", provider: "cloudflare" }; },
});
const entry = createUnifiedLiffHandlers();
const sub = "U" + randomBytes(16).toString("hex");
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, contact: string, lease: string, now: string, other: string;

class Browser {
 jar = new Map<string, string>();
 async post(handler: (r: Request) => Promise<Response>, body: Record<string, string | undefined>) {
  return this.take(await handler(new Request(origin + "/api/line", { method: "POST", body: JSON.stringify(body),
   headers: { "content-type": "application/json", origin, "user-agent": "iPhone Mobile Safari", cookie: this.cookie } })));
 }
 get cookie() { return [...this.jar].map(pair => pair.join("=")).join("; "); }
 take(r: Response) {
  for (const header of r.headers.getSetCookie()) {
   const [pair, ...rest] = header.split(";"), at = pair.indexOf("=");
   if (/max-age=0\b/i.test(rest.join(";"))) this.jar.delete(pair.slice(0, at)); else this.jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return r;
 }
 get csrf() { return this.jar.get(LINE_CSRF_COOKIE) ?? ""; }
}
async function read(r: Response, status = 200) { assert.equal(r.status, status, await r.clone().text()); return r.json(); }
/** Everything a refusal may not touch. */
async function facts(id: string) {
 return (await db.query(`SELECT (SELECT status FROM invitations WHERE id=$1) invitation,
  (SELECT coalesce(json_agg(json_build_array(attempts,consumed_at,verified_hash) ORDER BY id),'[]') FROM app.b033_line_flows WHERE invitation_id=$1) flows,
  (SELECT coalesce(json_agg(json_build_array(wrong_attempts,consumed_at,voided_at) ORDER BY id),'[]') FROM app.plt59_email_codes WHERE invitation_id=$1) codes,
  (SELECT count(*)::int FROM public.consents) consents, (SELECT count(*)::int FROM auth_sessions) sessions,
  (SELECT count(*)::int FROM line_account_links WHERE contact_id=$2) links, (SELECT count(*)::int FROM auth.users) logins,
  (SELECT coalesce(json_agg(l ORDER BY l::text),'[]') FROM app.b033_line_limits l) limits`, [id, contact])).rows[0];
}
/** Inside LINE: the ID token has confirmed the person, and the page shows the last step. */
async function insideLine(token: string) {
 const b = new Browser();
 b.jar.set(LINE_BROWSER_COOKIE, randomProof()); b.jar.set(LINE_CSRF_COOKIE, randomProof());
 const { flow } = await read(await b.post(handlers.flows, { purpose: "invite", inviteToken: token, csrf: b.csrf }), 201);
 await read(await b.post(handlers.session, { flow, idToken: jwt({ sub }), csrf: b.csrf }));
 const page = async () => read(await b.post(entry.POST, { query: "?portal=tenant&flow=" + flow, csrf: b.csrf }));
 const join = (fields: Record<string, string | undefined>) =>
  b.post(handlers.accept, { flow, csrf: b.csrf, consentTextKey: "line.binding.v1", portalConsent: "true", ...fields });
 return { flow, page, join, send: () => b.post(handlers.accept, { flow, csrf: b.csrf, emailAction: "send" }) };
}
const shownBy = (panel: string) => /name="shownTerms" value="([^"]*)"/.exec(panel)?.[1];

test.before(async () => {
 clone = await cloneTestDatabase();
 db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex");
 now = await shownTerms(); other = now.split(".")[0] + "." + "0".repeat(64);
});
test.beforeEach(async () => {
 process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
 await resetAndSeed(); process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true";
 exchanges = 0; mails.length = 0;
 ({ contact, lease } = await seedPhoneTenant(db));
});
test.after(async () => {
 await db?.end(); await clone?.cleanup();
 for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "ESIGN_EMAIL_SECRET"]) {
  if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
 }
});

test("the join panel: a missing, malformed or other text saves nothing and uses nothing; the same page then joins", async () => {
 const f = await phoneInvitation(db, contact, lease), line = await insideLine(f.token), before = await facts(f.id);
 for (const [shown, change] of [[undefined, "unknown"], ["2026-01-01", "unknown"], [other, "privacy"]] as const) {
  const refused = await line.join({ shownTerms: shown });
  assert.deepEqual(await facts(f.id), before, "a text the page didn't name was accepted");
  assert.deepEqual([refused.status, await refused.json()], [409, { error: "terms_changed", terms: { change, shown: now } }]);
 }
 assert.equal(shownBy((await line.page()).panel), now, "the page names the current text");
 assert.equal((await read(await line.join({ shownTerms: now }))).next, "/t");
 const after = await facts(f.id);
 assert.deepEqual([after.invitation, after.links, after.consents], ["accepted", 1, before.consents + 1]);
});

test("the join with an Email code: a refusal costs neither a try nor the code", async () => {
 await db.query("BEGIN");
 const email = `line-terms-${randomUUID()}@example.test`;
 const user = await provisionAcceptedLogin(db, { email, name: "LINE terms", phone: null, password: randomProof() });
 await db.query("UPDATE auth.users SET email_confirmed_at=now(),last_sign_in_at=now() WHERE id=$1", [user]);
 await db.query("UPDATE contacts SET email=$2 WHERE id=$1", [contact, email]);
 await db.query("COMMIT");
 const f = await phoneInvitation(db, contact, lease), line = await insideLine(f.token);
 assert.equal(shownBy((await read(await line.send())).panel), now);
 const emailCode = /驗證碼是 (\d{6})/.exec(mails.at(-1)!)![1], before = await facts(f.id);
 // Also with a wrong code: the text comes first, so nobody learns or loses anything about the code.
 for (const code of [emailCode, emailCode === "000000" ? "000001" : "000000"]) for (const shown of [undefined, other]) {
  const refused = await line.join({ emailCode: code, shownTerms: shown });
  assert.deepEqual([refused.status, (await refused.json()).error], [409, "terms_changed"]);
  assert.deepEqual(await facts(f.id), before);
 }
 assert.equal((await read(await line.join({ emailCode, shownTerms: now }))).next, "/t");
 assert.equal((await facts(f.id)).invitation, "accepted");
});

test("the card on a phone: another text is refused before LINE; one that changes meanwhile is asked again without a new trip", async () => {
 const f = await phoneInvitation(db, contact, lease), second = new Browser();
 const prepare = async (from?: string) => {
  const url = new URL((await read(await (from ? second : new Browser()).post(handlers.flows, { purpose: "invite", inviteToken: f.token, handoff: "authorize",
   csrf: from ? second.csrf : "", ...(from ? { again: from } : {}) }), 201)).url);
  const state = url.searchParams.get("state")!;
  return { state, nonce: url.searchParams.get("nonce")!, slot: phoneSlot(state), names: phoneCookieNames(phoneSlot(state)) };
 };
 const back = async (p: { state: string; nonce: string }) => {
  const code = randomProof(); nonces.set(code, { nonce: p.nonce, sub });
  const url = new URL("/api/line/login/callback?" + new URLSearchParams({ state: p.state, code }), origin);
  const r = second.take(await handlers.callback(new Request(url, { headers: { cookie: second.cookie, accept: "text/html" } })));
  return new URL(r.headers.get("location")!, origin);
 };
 const one = await prepare();
 assert.equal((await back(one)).search, "?line=again");
 const two = await prepare("line-" + one.slot), before = await facts(f.id);
 const agree = (fields: Record<string, string>) => second.post(handlers.flows, { purpose: "invite", handoff: "agree", state: two.state, agreed: "true", csrf: second.csrf, ...fields });
 for (const [fields, change] of [[{}, "unknown"], [{ shownTerms: other }, "privacy"]] as const) {
  const refused = await agree(fields);
  assert.deepEqual([refused.status, await refused.json()], [409, { error: "terms_changed", terms: { change, shown: now } }]);
  assert.equal(second.jar.has(two.names.ticks), false, "no tick is kept");
 }
 assert.deepEqual(await facts(f.id), before);
 await read(await agree({ shownTerms: now }));
 assert.ok(second.jar.has(two.names.ticks));
 // Ticked for the earlier text; the release came while the person was at LINE.
 const earlier = sealPhoneTicks(two.slot, f.token, other);
 second.jar.set(two.names.ticks, earlier);
 assert.equal((await back(two)).search, "?join=" + two.slot);
 const post = (handler: (r: Request) => Promise<Response>, body: Record<string, string>) => second.post(handler, { csrf: second.jar.get(two.names.csrf)!, ...body });
 const view = await read(await post(entry.POST, { query: "?join=" + two.slot }));
 assert.deepEqual([view.config.termsChange, view.config.joinTicked, shownBy(view.panel)], ["privacy", undefined, now]);
 const verified = await facts(f.id);
 const refused = await post(handlers.accept, { flow: "line-" + two.slot, ticked: "true" });
 assert.deepEqual([refused.status, (await refused.json()).terms], [409, { change: "privacy", shown: now }]);
 assert.deepEqual(await facts(f.id), verified);
 assert.equal((await read(await post(handlers.accept, { flow: "line-" + two.slot, consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: now }))).next, "/t");
 assert.equal(exchanges, 1, "LINE was asked once");
 assert.equal((await facts(f.id)).invitation, "accepted");
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_line_flows WHERE state_hash=$1", [lineHash(two.state)])).rows[0].n, 1);
});
