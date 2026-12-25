// PLT-76-AC11. The one card in the window LINE moved to. Real routes and transactions, a stand-in provider, one cookie jar per window.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { createSessionOn, provisionAcceptedLogin, SESSION_COOKIE } from "./auth";
import { USERS } from "./ids";
import { PRIVACY_VERSION, TERMS_VERSION } from "./legal-versions";
import { createUnifiedLiffHandlers } from "./line/entry";
import { lineLinkedToAnother, randomProof } from "./line/login-link";
import { createLineHandlers, LINE_CSRF_COOKIE } from "./line/login-routes";
import { lineHash } from "./line/login-token";
import { openPhoneReturn, phoneCookieNames, phoneSlot, sealPhoneTicks } from "./line/phone-return";
import { signedInElsewhere } from "./line/tenant-entry";
import { resetAndSeed } from "./seed";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { phoneInvitation, seedPhoneOwner, seedPhoneTenant } from "./test-phone-tenant";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", previousEnv = { ...process.env };
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex");
const nonces = new Map<string, { nonce: string; sub: string }>();
let exchanges = 0;
const handlers = createLineHandlers({
 resolveSecret: async () => ({ secret, identityPepper: pepper, destination: "plt59-local" }),
 exchangeCode: async ({ code }) => {
  exchanges++;
  const now = Math.floor(Date.now() / 1000);
  const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "plt59-local", ...nonces.get(code), iat: now - 1, exp: now + 300 }]
   .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
  return raw + "." + createHmac("sha256", secret).update(raw).digest("base64url");
 },
});
const entry = createUnifiedLiffHandlers();
const person = () => "U" + randomBytes(16).toString("hex");
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, contact: string, lease: string;

class Window {
 jar = new Map<string, string>();
 take(r: Response) {
  for (const header of r.headers.getSetCookie()) {
   const [pair, ...rest] = header.split(";"), at = pair.indexOf("=");
   if (/max-age=0\b/i.test(rest.join(";"))) this.jar.delete(pair.slice(0, at)); else this.jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return r;
 }
 get cookie() { return [...this.jar].map(pair => pair.join("=")).join("; "); }
 async post(handler: (r: Request) => Promise<Response>, body: Record<string, string>, headers: Record<string, string> = {}) {
  return this.take(await handler(new Request(origin + "/api/line", { method: "POST", body: JSON.stringify(body),
   headers: { "content-type": "application/json", origin, "user-agent": "iPhone Mobile Safari", cookie: this.cookie, ...headers } })));
 }
 async prepare(token: string, from?: string, retry = false) {
  const r = await this.post(handlers.flows, { purpose: "invite", inviteToken: token, handoff: "authorize", csrf: this.jar.get(LINE_CSRF_COOKIE) ?? "",
   ...(from ? { again: from } : {}), ...(retry ? { retry: "true" } : {}) });
  assert.equal(r.status, 201, await r.clone().text());
  const url = new URL((await r.json()).url), state = url.searchParams.get("state")!;
  return { state, nonce: url.searchParams.get("nonce")!, slot: phoneSlot(state), names: phoneCookieNames(phoneSlot(state)) };
 }
 async agree(state: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) {
  return this.post(handlers.flows, { purpose: "invite", handoff: "agree", state, agreed: "true", shownTerms: await shownTerms(),
   csrf: this.jar.get(LINE_CSRF_COOKIE) ?? "", ...fields }, headers);
 }
 async back(p: { state: string; nonce: string }, sub: string, params: Record<string, string> = {}) {
  const url = new URL("/api/line/login/callback", origin), code = randomProof();
  nonces.set(code, { nonce: p.nonce, sub });
  url.search = new URLSearchParams({ state: p.state, ...(params.error ? {} : { code }), ...params }).toString();
  const r = this.take(await handlers.callback(new Request(url, { headers: { cookie: this.cookie, accept: "text/html", "user-agent": "iPhone Mobile Safari" } })));
  const to = new URL(r.headers.get("location")!, origin);
  return to.pathname + to.search;
 }
 async view(slot: string) {
  const r = await this.post(entry.POST, { query: "?join=" + slot, csrf: this.jar.get(phoneCookieNames(slot).csrf) ?? "" });
  return { status: r.status, ...(r.ok ? await r.json() : {}) };
 }
 async finish(slot: string, fields: Record<string, string> = { ticked: "true" }, headers: Record<string, string> = {}) {
  return this.post(handlers.accept, { flow: "line-" + slot, csrf: this.jar.get(phoneCookieNames(slot).csrf) ?? "", ...fields }, headers);
 }
}
const session = async (user: string) => {
 await db.query("BEGIN");
 try { const token = await createSessionOn(db, user, false, { ip: null, ua: null }); await db.query("COMMIT"); return token; }
 catch (error) { await db.query("ROLLBACK"); throw error; }
};
const consents = async () => (await db.query("SELECT count(*)::int n FROM public.consents")).rows[0].n;
async function untouched(id: string, before: number) {
 assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [id])).rows[0].status, "pending");
 assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE contact_id=$1", [contact])).rows[0].n, 0);
 assert.equal(await consents(), before);
}
/** The first window starts, LINE returns in the second, and the second prepares the trip behind the card's button. */
async function moved(token: string) {
 const first = new Window(), second = new Window(), one = await first.prepare(token);
 assert.equal(await second.back(one, person()), "/accept/line-" + one.slot + "?line=again");
 const from = "line-" + one.slot;
 return { first, second, one, from, two: await second.prepare(token, from) };
}

test.before(async () => {
 clone = await cloneTestDatabase();
 db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex");
});
test.beforeEach(async () => {
 process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
 await resetAndSeed(); process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true";
 exchanges = 0;
 ({ contact, lease } = await seedPhoneTenant(db));
});
test.after(async () => {
 await db?.end(); await clone?.cleanup();
 for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "ESIGN_EMAIL_SECRET"]) {
  if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
 }
});

test("PLT-76 AC11 ticks, one trip through LINE, and the join finishes with one consent record", async () => {
 const f = await phoneInvitation(db, contact, lease), before = await consents(), sub = person();
 const { first, second, one, two } = await moved(f.token);
 assert.equal(exchanges, 0, "the first answer is never exchanged");
 assert.equal((await second.agree(two.state)).status, 200);
 assert.ok(!second.jar.get(two.names.ticks)!.includes(f.token));
 await untouched(f.id, before);
 const ticked = Date.now();
 assert.equal(await second.back(two, sub), "/liff?join=" + two.slot);
 assert.equal(second.jar.has(SESSION_COOKIE), false, "the return itself signs nobody in");
 await untouched(f.id, before);
 // The window that started the first trip has nothing to finish.
 assert.equal(await first.back(one, person()), "/accept/line-" + one.slot);
 const view = await second.view(two.slot);
 assert.equal(view.config.joinTicked, true);
 assert.match(view.panel, /<form id="line-confirm"[^>]* hidden>/);
 const done = await second.finish(two.slot);
 assert.equal(done.status, 200, await done.clone().text());
 assert.equal((await done.json()).next, "/t");
 assert.ok(second.jar.get("condola_line_joined") && second.jar.get(SESSION_COOKIE));
 for (const name of Object.values(two.names)) assert.equal(second.jar.has(name), false);
 const user = (await db.query("SELECT user_id FROM contacts WHERE id=$1", [contact])).rows[0].user_id;
 const rows = (await db.query("SELECT source,terms_version,privacy_version,accepted_at,recorded_at FROM public.consents WHERE user_id=$1", [user])).rows;
 assert.equal(rows.length, 1);
 assert.deepEqual([rows[0].source, rows[0].terms_version, rows[0].privacy_version], ["portal", TERMS_VERSION, PRIVACY_VERSION]);
 assert.ok(rows[0].accepted_at.getTime() <= ticked && rows[0].accepted_at < rows[0].recorded_at, "the time of the ticks, written with the join");
 assert.deepEqual((await db.query("SELECT status,accepted_by FROM invitations WHERE id=$1", [f.id])).rows, [{ status: "accepted", accepted_by: user }]);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_line_identities WHERE user_id=$1", [user])).rows[0].n, 1);
 assert.notEqual((await second.finish(two.slot)).status, 200, "once only");
 assert.equal(await consents(), before + 1);
});

test("PLT-76 AC11 LINE answers in a new tab after the card already prepared its next link: the pressed attempt still finishes", async () => {
 const f = await phoneInvitation(db, contact, lease);
 const { second, two, from } = await moved(f.token);
 await second.agree(two.state);
 const next = await second.prepare(f.token, from);
 assert.notEqual(next.slot, two.slot);
 assert.equal(await second.back(two, person()), "/liff?join=" + two.slot);
 assert.equal((await second.view(two.slot)).config.joinTicked, true);
 assert.equal((await second.finish(two.slot)).status, 200);
 assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [f.id])).rows[0].status, "accepted");
});

test("PLT-76 AC11 only the LINE account confirmed in the last window is linked", async () => {
 const f = await phoneInvitation(db, contact, lease), started = person(), finished = person();
 const first = new Window(), second = new Window(), one = await first.prepare(f.token);
 await second.back(one, started);
 const two = await second.prepare(f.token, "line-" + one.slot);
 await second.agree(two.state);
 await second.back(two, finished);
 assert.equal((await second.finish(two.slot)).status, 200);
 const links = (await db.query("SELECT provider_user_hash FROM app.b033_line_identities i JOIN contacts c ON c.user_id=i.user_id WHERE c.id=$1", [contact])).rows;
 const verified = (await db.query("SELECT state_hash,verified_hash FROM app.b033_line_flows WHERE invitation_id=$1", [f.id])).rows;
 assert.equal(links.length, 1);
 assert.equal(verified.find(r => r.state_hash === lineHash(one.state))!.verified_hash, null);
 assert.equal(verified.find(r => r.state_hash === lineHash(two.state))!.verified_hash, links[0].provider_user_hash);
});

test("PLT-76 AC11 cancelled in LINE: nothing recorded, the same card, and new ticks are needed", async () => {
 const f = await phoneInvitation(db, contact, lease), before = await consents();
 const { second, two } = await moved(f.token);
 await second.agree(two.state);
 assert.equal(await second.back(two, person(), { error: "access_denied" }), "/accept/line-" + two.slot + "?line=incomplete");
 assert.equal(second.jar.has(two.names.ticks), false);
 assert.equal(openPhoneReturn(two.slot, second.jar.get(two.names.recovery))!.trip, 2);
 await untouched(f.id, before);
 const three = await second.prepare(f.token, "line-" + two.slot, true);
 assert.equal(second.jar.has(three.names.ticks), false);
 await second.agree(three.state);
 assert.equal(await second.back(three, person()), "/liff?join=" + three.slot);
 assert.equal((await second.finish(three.slot)).status, 200);
});

test("PLT-76 AC11 another window again, or too late, ends at the neutral page", async () => {
 const f = await phoneInvitation(db, contact, lease), before = await consents();
 const { second, two, from } = await moved(f.token);
 await second.agree(two.state);
 const third = new Window();
 assert.equal(await third.back(two, person()), "/accept/line-return");
 assert.equal(third.jar.size, 0);
 // The card's own window is unharmed by that.
 assert.equal((await db.query("SELECT consumed_at FROM app.b033_line_flows WHERE state_hash=$1", [lineHash(two.state)])).rows[0].consumed_at, null);
 await db.query("UPDATE app.b033_line_flows SET expires_at=now()-interval '1 second' WHERE state_hash=$1", [lineHash(two.state)]);
 assert.equal(await second.back(two, person()), "/accept/line-return");
 const lost = await second.prepare(f.token, from);
 second.jar.delete(lost.names.flow);
 assert.equal(await second.back(lost, person()), "/accept/line-return");
 assert.equal(exchanges, 0);
 await untouched(f.id, before);
});

test("PLT-76 AC11 ticks need this window, this attempt, both current documents and CSRF", async t => {
 const f = await phoneInvitation(db, contact, lease), before = await consents();
 const { first, second, one, two } = await moved(f.token);
 for (const [fields, status] of [[{ shownTerms: "2026-01-01" }, 409], [{ shownTerms: `${"0".repeat(64)}.${"0".repeat(64)}` }, 409], [{ agreed: "yes" }, 400],
  [{ csrf: randomProof() }, 403], [{ state: one.state }, 403], [{ state: "p75_" + randomProof() }, 403], [{ extra: "1" }, 400]] as const) {
  assert.equal((await second.agree(two.state, fields)).status, status, JSON.stringify(Object.keys(fields)));
 }
 assert.equal((await second.agree(two.state, {}, { origin: "https://example.test" })).status, 403);
 assert.notEqual((await first.agree(one.state)).status, 200, "the invitation page has no ticks");
 assert.equal(second.jar.has(two.names.ticks), false);
 await second.agree(two.state);
 const good = second.jar.get(two.names.ticks)!;
 assert.equal((await second.agree(two.state, { agreed: "false" })).status, 200);
 assert.equal(second.jar.has(two.names.ticks), false, "unticking clears them");
 assert.equal(await second.back(two, person()), "/liff?join=" + two.slot);
 const other = sealPhoneTicks(phoneSlot("p75_" + randomProof()), f.token, await shownTerms());
 for (const value of [undefined, (good.startsWith("a") ? "b" : "a") + good.slice(1), other]) {
  if (value) second.jar.set(two.names.ticks, value); else second.jar.delete(two.names.ticks);
  const view = await second.view(two.slot);
  assert.equal(view.config.joinTicked, undefined);
  assert.match(view.panel, /LINE 已確認，最後一步/);
  assert.equal((await second.finish(two.slot)).status, 403);
  assert.equal(second.jar.has(two.names.ticks), false, "used up by any answer");
 }
 // Only the ticks themselves count.
 second.jar.set(two.names.ticks, good);
 assert.equal((await second.finish(two.slot, { ticked: "true" }, { origin: "https://example.test" })).status, 403);
 second.jar.set(two.names.ticks, good);
 assert.equal((await second.finish(two.slot, { ticked: "true", csrf: randomProof() })).status, 403);
 await untouched(f.id, before);
 // The attempt outlives the ticks here, so only their age can refuse.
 await db.query("UPDATE app.b033_line_flows SET expires_at=now()+interval '1 hour' WHERE state_hash=$1", [lineHash(two.state)]);
 t.mock.method(Date, "now", () => new Date().getTime() + 900001);
 second.jar.set(two.names.ticks, good);
 assert.equal((await second.finish(two.slot)).status, 403, "15 minutes at most");
 await untouched(f.id, before);
});

test("PLT-76 AC11 someone else signed in is refused before the ticks and again at the join", async () => {
 const f = await phoneInvitation(db, contact, lease), before = await consents();
 assert.equal(await signedInElsewhere(f.token, USERS.admin), true);
 // The same for an invitation without an Email.
 await db.query("UPDATE invitations SET email=NULL WHERE id=$1", [f.id]);
 assert.equal(await signedInElsewhere(f.token, USERS.admin), true);
 await db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [contact, USERS.tenant]);
 assert.equal(await signedInElsewhere(f.token, USERS.tenant), false);
 assert.equal(await signedInElsewhere(f.token, USERS.admin), true);
 await db.query("UPDATE contacts SET user_id=NULL WHERE id=$1", [contact]);
 const { second, two } = await moved(f.token);
 await second.agree(two.state);
 await second.back(two, person());
 second.jar.set(SESSION_COOKIE, await session(USERS.admin));
 const refused = await second.finish(two.slot);
 assert.deepEqual([refused.status, await refused.json()], [409, { error: "account_mismatch" }]);
 await untouched(f.id, before);
 assert.equal((await db.query("SELECT user_id FROM contacts WHERE id=$1", [contact])).rows[0].user_id, null, "no account is left behind");
});

test("PLT-76 AC11 a LINE account that belongs to another person is refused and joins nothing", async () => {
 const f = await phoneInvitation(db, contact, lease), sub = person();
 const { second, two } = await moved(f.token);
 await second.agree(two.state);
 await second.back(two, sub);
 const taken = (await db.query("SELECT line_channel_id,verified_hash FROM app.b033_line_flows WHERE state_hash=$1", [lineHash(two.state)])).rows[0];
 await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant')",
  [taken.line_channel_id, taken.verified_hash, USERS.tenant]);
 const before = await consents(), users = (await db.query("SELECT count(*)::int n FROM auth.users")).rows[0].n;
 const refused = await second.finish(two.slot);
 assert.deepEqual([refused.status, await refused.json()], [409, { error: "identity_conflict", linked: true }], "says which refusal it is, and nothing about the other login");
 assert.equal(refused.headers.getSetCookie().some(h => h.startsWith(SESSION_COOKIE + "=")), false);
 await untouched(f.id, before);
 assert.equal((await db.query("SELECT count(*)::int n FROM auth.users")).rows[0].n, users);
});

test("PLT-76 AC11 only a LINE account linked to another login counts as linked: not their own, not a new one", async () => {
 const f = await phoneInvitation(db, contact, lease);
 const { second, two } = await moved(f.token);
 await second.agree(two.state);
 await second.back(two, person());
 const flow = (await db.query("SELECT org_id,line_channel_id,verified_hash FROM app.b033_line_flows WHERE state_hash=$1", [lineHash(two.state)])).rows[0];
 const other = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id",
  [flow.line_channel_id, lineHash(person()), USERS.tenant])).rows[0].id;
 const linked = async (hash: string) => lineLinkedToAnother(db, { line_channel_id: flow.line_channel_id, verified_hash: hash }, USERS.tenant);
 const own = (await db.query("SELECT provider_user_hash h FROM app.b033_line_identities WHERE id=$1", [other])).rows[0].h;
 assert.equal(await linked(own), false, "their own");
 assert.equal(await linked(flow.verified_hash), false, "a LINE account nobody has linked");
 assert.equal(await lineLinkedToAnother(db, { line_channel_id: flow.line_channel_id, verified_hash: own }, USERS.admin), true);
 await db.query("DELETE FROM app.b033_line_identities WHERE id=$1", [other]);
});

test("PLT-76 AC11 an existing account keeps its Email code, whatever was ticked", async () => {
 await db.query("BEGIN");
 const email = `plt76-${randomUUID()}@example.test`;
 const user = await provisionAcceptedLogin(db, { email, name: "PLT76", phone: null, password: randomProof() });
 await db.query("UPDATE auth.users SET email_confirmed_at=now(),last_sign_in_at=now() WHERE id=$1", [user]);
 await db.query("UPDATE contacts SET email=$2 WHERE id=$1", [contact, email]);
 await db.query("COMMIT");
 const f = await phoneInvitation(db, contact, lease), before = await consents();
 const { second, two } = await moved(f.token);
 await second.agree(two.state);
 assert.equal(await second.back(two, person()), "/liff?join=" + two.slot);
 const view = await second.view(two.slot);
 assert.equal(view.config.joinTicked, undefined);
 assert.ok(view.config.emailCode);
 assert.match(view.panel, /plt59-line-send/);
 const refused = await second.finish(two.slot);
 assert.deepEqual([refused.status, await refused.json()], [401, { error: "email_code_required" }]);
 await untouched(f.id, before);
});

test("PLT-76 AC11 a failure while joining leaves no consent, link or session, and the invitation still works", async () => {
 const f = await phoneInvitation(db, contact, lease), before = await consents();
 const { second, two, from } = await moved(f.token);
 await second.agree(two.state);
 await second.back(two, person());
 await db.query(`CREATE FUNCTION public.plt76_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stop'; END $$`);
 for (const table of ["public.consents", "public.line_account_links", "public.auth_sessions"]) {
  second.jar.set(two.names.ticks, sealPhoneTicks(two.slot, f.token, await shownTerms()));
  await db.query(`CREATE TRIGGER plt76_stop BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION public.plt76_stop()`);
  try {
   const r = await second.finish(two.slot);
   assert.deepEqual([r.status, await r.json()], [503, { error: "line_unavailable" }], table);
   assert.equal(second.jar.has(SESSION_COOKIE), false);
   await untouched(f.id, before);
  } finally { await db.query(`DROP TRIGGER plt76_stop ON ${table}`); }
 }
 await db.query("DROP FUNCTION public.plt76_stop()");
 // Every failure counted against the invitation's 15-minute limit. That limit has its own tests.
 await db.query("DELETE FROM app.b033_line_limits");
 const again = await second.prepare(f.token, from);
 await second.agree(again.state);
 await second.back(again, person());
 assert.equal((await second.finish(again.slot)).status, 200);
});

test("PLT-76 AC11 the card's own address survives several tries, and only it may start the second trip", async () => {
 const f = await phoneInvitation(db, contact, lease);
 const { first, second, one, from } = await moved(f.token);
 for (let i = 0; i < 3; i++) await second.prepare(f.token, from);
 assert.equal(openPhoneReturn(one.slot, second.jar.get(phoneCookieNames(one.slot).recovery))!.trip, 1);
 const start = (w: Window, again: string) => w.post(handlers.flows, { purpose: "invite", inviteToken: f.token, handoff: "authorize", csrf: w.jar.get(LINE_CSRF_COOKIE) ?? "", again });
 assert.equal((await start(first, from)).status, 410, "a window LINE did not move to");
 assert.equal((await start(second, "line-" + "a".repeat(24))).status, 410);
 assert.equal((await start(second, "elsewhere")).status, 400);
});

test("PLT-74-AC2 an owner on a phone: the boxes before LINE, one trip, and the join finishes; pressed again it changes nothing", async () => {
 const owner = await seedPhoneOwner(db), before = await consents(), sub = person(), { second, two } = await moved(owner.token);
 assert.equal((await second.agree(two.state)).status, 200);
 assert.equal(await second.back(two, sub), "/liff?join=" + two.slot);
 const view = await second.view(two.slot);
 assert.deepEqual([view.config.persona, view.config.joinTicked], ["owner", true]);
 const kept = new Map(second.jar), done = await second.finish(two.slot);
 assert.equal(done.status, 200, await done.clone().text());
 assert.equal((await done.json()).next, "/o/statements");
 assert.equal(await consents(), before + 1);
 const joined = (await db.query("SELECT c.user_id::text AS user,i.status,(SELECT count(*)::int FROM line_account_links l WHERE l.contact_id=c.id) AS links FROM contacts c JOIN invitations i ON i.contact_id=c.id WHERE c.id=$1", [owner.contact])).rows;
 assert.deepEqual([joined.length, joined[0].status, joined[0].links], [1, "accepted", 1]);
 second.jar = kept;
 assert.ok([403, 404, 409, 410].includes((await second.finish(two.slot)).status));
 assert.equal(await consents(), before + 1);
});
test("PLT-74-AC2 an owner's attempt on a phone ends after its time, and the invitation starts a new one", async () => {
 const owner = await seedPhoneOwner(db), { second, two } = await moved(owner.token);
 assert.equal((await second.agree(two.state)).status, 200);
 await db.query("UPDATE app.b033_line_flows SET expires_at=now()-interval '1 second' WHERE persona='owner'");
 assert.notEqual(await second.back(two, person()), "/liff?join=" + two.slot);
 assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [owner.id])).rows[0].status, "pending");
 const again = await moved(owner.token);
 assert.equal((await again.second.agree(again.two.state)).status, 200);
 assert.equal(await again.second.back(again.two, person()), "/liff?join=" + again.two.slot);
 assert.equal((await again.second.finish(again.two.slot)).status, 200);
});
