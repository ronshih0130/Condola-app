// PLT-60: an admin or manager connects a LINE account, and one tap in the group starts it. The real functions, the real signed webhook and the real module;
// LINE is a stand-in, all names and ids are made up.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ownerGroupCopy } from "@/i18n/lanes/line-owner-group";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { startTokenHash } from "./line/group-link";
import { groupHash, phraseHash } from "./line/helper/hashes";
import { createHelperResponder } from "./line/helper/respond";
import { createOwnerGroup } from "./line/owner-group/respond";
import { OWNER_GROUP_NOTICE_VERSION } from "./line/owner-group/store";
import { beginStaffLine, finishStaffLine, staffLine } from "./line/staff-connect";
import { createCapturedLineTransport } from "./line/transport";
import { createWebhookPost, providerUserHash } from "./line/webhook";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { OrgRole, Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20270101000020_staff_line", MEMBERS = "20270101000030_owner_group_members", STATES = "20270101000040_owner_group_states", HAND = "20270101000050_owner_group_by_hand", CHOICE = "20270101000060_owner_group_choice";
const secret = "local-test-secret", loginSecret = "local-login-secret", pepper = "local-test-pepper", destination = "U" + "f".repeat(32), tap = ownerGroupCopy.startButton;
const env = { LINE_PLATFORM_ENABLED: "true", CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: new Date(Date.now() + 7 * 86_400_000).toISOString() };
const lineId = () => "U" + randomBytes(16).toString("hex"), newGroup = () => "C" + randomBytes(16).toString("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, channel: string, provider: string, loginId: string, refs: { login: string; message: string }, serial = 0;
const q = async <T extends object = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const one = async <T = string>(sql: string, values: unknown[] = []) => Object.values((await q(sql, values))[0])[0] as T;
const hash = (where: string) => groupHash(provider, where, pepper), person = (line: string) => providerUserHash(provider, line, pepper);
async function as<T>(who: Session | "service_role" | "anon", sql: string, values: unknown[] = []): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try {
    await c.query("BEGIN");
    if (typeof who === "object") await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','authenticated',true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)", [who.userId, who.orgId, who.environment]);
    await asApiRole(c, typeof who === "object" ? "authenticated" : who);
    const value = (await c.query(sql, values)).rows[0]?.v as T; await c.query("COMMIT"); return value;
  } catch (error) { await c.query("ROLLBACK").catch(() => {}); throw error; } finally { await c.end(); }
}
/** Somebody new who works for a company. */
async function staff(role: OrgRole = "manager", org = ORG_ID, user: string = randomUUID()): Promise<Session> {
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated') ON CONFLICT(id) DO NOTHING", [user, `${user}@example.invalid`]);
  await q("INSERT INTO public.profiles(id,display_name) VALUES($1,'Synthetic staff') ON CONFLICT(id) DO NOTHING", [user]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')", [org, user, role]);
  return decisionSession(db, user, "staff", role, org);
}
const connected = (who: Session) => one<number>("SELECT count(*)::int FROM app.staff_line_accounts WHERE org_id=$1 AND user_id=$2", [who.orgId, who.userId]);
const setting = (key: string, value: object) => q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify(value)]);
const on = (enabled: unknown) => setting("staff_line", { enabled });

/** LINE's part: its page gives the state back, and its signed answer names the account. */
const idToken = (line: string, nonce: string, over: object = {}) => {
  const now = Math.floor(Date.now() / 1000), body = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: loginId, sub: line, iat: now, exp: now + 600, nonce, ...over }].map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `${body}.${createHmac("sha256", loginSecret).update(body).digest("base64url")}`;
};
const resolveWith = (loginPepper = pepper) => async (ref: string) => ref === refs.login ? { secret: loginSecret, identityPepper: loginPepper, destination: null } : ref === refs.message ? { secret, identityPepper: pepper, destination } : null;
async function begin(who: Session) { const begun = (await beginStaffLine(who, env))!, at = new URL(begun.url).searchParams; return { ...begun, at, state: at.get("state")!, nonce: at.get("nonce")! }; }
type Begun = Awaited<ReturnType<typeof begin>>;
const finish = (who: Session, begun: Begun, line: string, over: { state?: string; code?: string | null; keep?: string; token?: object; pepper?: string } = {}) =>
  finishStaffLine(who, { state: over.state ?? begun.state, code: over.code === undefined ? "made-up-code" : over.code, keep: over.keep ?? begun.keep },
    { env, resolve: resolveWith(over.pepper) as never, exchange: (async (input: object) => { asked.push(input); return idToken(line, begun.nonce, over.token); }) as never });
let asked: object[] = [], logs: string[] = [], tokens: string[] = [], name: string | null = "範例屋主群組";
async function connect(who: Session, line = lineId()) { assert.equal(await finish(who, await begin(who), line), "ok"); return line; }

type Raw = Record<string, unknown>;
const event = (type: string, where: string, over: Raw = {}): Raw => ({ webhookEventId: `s-${++serial}`, type, timestamp: Date.now(), replyToken: `r-${serial}`, source: { type: "group", groupId: where }, ...over });
const says = (line: string, text: string, where: string, over: Raw = {}): Raw => event("message", where, { source: { type: "group", groupId: where, userId: line }, message: { id: `m-${serial}`, type: "text", text }, ...over });
/** What the account says back, as text. */
async function send(...events: Raw[]): Promise<string[]> {
  const transport = createCapturedLineTransport({ mode: "accepted" }), log = (code: string) => { logs.push(code); };
  const owners = createOwnerGroup({ log, members: async () => {}, read: async () => null, look: async () => name, startLink: token => { tokens.push(token); return `https://staging.condola.app/line-group/${token}`; }, keep: async (run, code) => { try { return await run(); } catch (error) { log(`${code}: ${(error as Error).message}`); return null; } } });
  const post = createWebhookPost({ env, transport, helper: createHelperResponder({ env, log, owners, forgetWaitsMs: [0] }), resolveSecret: resolveWith() as never }), raw = JSON.stringify({ destination, events });
  const response = await post(new Request(`http://localhost/api/line/webhook?org=${ORG_ID}&channel=${channel}`, { method: "POST", headers: { "x-line-signature": createHmac("sha256", secret).update(raw).digest("base64") }, body: raw }));
  assert.equal(response.status, 200); return transport.calls.map(call => JSON.stringify(call));
}
async function added(where = newGroup()) { tokens = []; const said = await send(event("join", where)); assert.equal(said.length, 1); return { where, token: tokens[0], said: said[0] }; }
const groupOf = async (where: string) => (await q<{ org: string }>("SELECT org_id::text org FROM app.owner_groups WHERE group_hash=$1 AND ended_at IS NULL", [hash(where)]))[0]?.org ?? null;
const isNotice = (said: string[]) => said.length === 1 && said[0].includes(ownerGroupCopy.started) && said[0].includes(JSON.stringify(ownerGroupCopy.notice).slice(1, -1)), isCard = (said: string[]) => said.length === 1 && said[0].includes(ownerGroupCopy.signIn) && said[0].includes("/line-group/");
const heard = (where: string, line: string | null) => as<Raw | null>("service_role", "SELECT app.owner_group_heard($1,$2,$3,now(),$4,'{}') v", [channel, hash(where), line && person(line), OWNER_GROUP_NOTICE_VERSION]);

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  for (const key of ["line_platform", "owner_group", "owner_group_amounts"]) await setting(key, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  await setting("line_group_leave", { enabled: true }); await on(true);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"line_platform":true,"helper_group_test":true,"owner_group":true,"owner_group_amounts":true,"brand_v2":true,"brand_v3":true,"brand_v4":true}'::jsonb WHERE id=ANY($1::uuid[])`, [[ORG_ID, ORG2_ID]]);
  channel = await one("SELECT id::text FROM line_channels WHERE mode='platform_default' AND is_active"); await q("UPDATE line_channels SET liff_id_tenant='local-tenant',login_channel_id='local-login' WHERE id=$1", [channel]); await q("SELECT app.b033_channel_verify($1)", [channel]);
  const row = (await q<{ provider: string; id: string; login: string; message: string }>("SELECT line_provider_id provider,login_channel_id id,login_channel_secret_ref login,messaging_channel_secret_ref message FROM line_channels WHERE id=$1", [channel]))[0];
  provider = row.provider; loginId = row.id; refs = row; assert.notEqual(refs.login, refs.message);
});
test.after(async () => { await db?.end(); try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });
test.beforeEach(() => { asked = []; logs = []; tokens = []; name = "範例屋主群組"; });

test("PLT-60 connect: to LINE and back, recognised by the messages' own hash, and nothing of the LINE account is kept but that", async () => {
  const who = await staff("admin"), line = lineId(); assert.deepEqual(await staffLine(who, env), { may: true, open: true, connected: null, several: false });
  const begun = await begin(who); assert.deepEqual([begun.at.get("client_id"), begun.at.get("redirect_uri"), begun.at.get("scope"), begun.at.get("code_challenge_method"), begun.at.get("max_age")], [loginId, "https://staging.condola.app/api/staff-line/callback", "openid", "S256", null]);
  assert.ok(!begun.url.includes(begun.keep), "the browser's half isn't in the address"); const flow = JSON.stringify(await q("SELECT * FROM app.staff_line_flows")); for (const value of [begun.state, begun.nonce, begun.keep]) assert.ok(!flow.includes(value));
  assert.equal(await finish(who, begun, line), "ok"); assert.deepEqual(asked, [{ code: "made-up-code", verifier: begun.keep, redirectUri: "https://staging.condola.app/api/staff-line/callback", channelId: loginId, secretRef: refs.login }]);
  assert.ok(Math.abs(Date.parse((await staffLine(who, env))!.connected!) - Date.now()) < 60_000, "since when"); assert.deepEqual(await q("SELECT identity_hash FROM app.staff_line_accounts WHERE user_id=$1", [who.userId]), [{ identity_hash: person(line) }], "the same as from LINE's events");
  const kept = JSON.stringify([await q("SELECT * FROM app.staff_line_accounts"), await q("SELECT * FROM app.staff_line_flows"), await q("SELECT * FROM audit_log WHERE table_name='staff_line_accounts'")]); assert.ok(!kept.includes(line));
  assert.ok(!JSON.stringify(await q("SELECT * FROM audit_log WHERE table_name='staff_line_accounts'")).includes(person(line)), "the log holds no hash either");
  assert.equal(await one<number>("SELECT (SELECT count(*) FROM app.b033_line_identities WHERE user_id=$1)::int+(SELECT count(*) FROM app.line_identity_owners WHERE principal_snapshot=$1)::int", [who.userId]), 0, "the LINE sign-in isn't touched");
  await as(who, "SELECT app.staff_line_end($1) v", [ORG_ID]); await as(who, "SELECT app.staff_line_end($1) v", [ORG_ID]); assert.equal((await staffLine(who, env))!.connected, null);
  assert.deepEqual((await q("SELECT event_type FROM audit_log WHERE table_name='staff_line_accounts' AND actor_user_id=$1 ORDER BY id", [who.userId])).map(row => row.event_type), ["staff_line_connected", "staff_line_disconnected"], "ended twice, said once");
});
test("PLT-60 connect: once, by the same person, in the same browser and the same sign-in, and within ten minutes", async () => {
  const who = await staff(), other = await staff(), line = lineId(), again = await decisionSession(db, who.userId, "staff", "manager"); let begun = await begin(who);
  for (const [why, run] of [["another browser", () => finish(who, begun, line, { keep: "x".repeat(43) })], ["no browser's half", () => finish(who, begun, line, { keep: "" })], ["another state", () => finish(who, begun, line, { state: "x".repeat(43) })], ["another sign-in", () => finish(again, begun, line)], ["another person", () => finish(other, begun, line)]] as const) assert.equal(await run(), "failed", why);
  assert.deepEqual(asked, [], "LINE isn't even asked"); assert.equal(await finish(who, begun, line), "ok"); assert.equal(await finish(who, begun, line), "failed", "used"); assert.equal(asked.length, 1);
  begun = await begin(who); await q("UPDATE app.staff_line_flows SET expires_at=clock_timestamp() WHERE user_id=$1", [who.userId]); assert.equal(await finish(who, begun, line), "failed", "too late");
  const first = await begin(who), second = await begin(who); assert.equal(await finish(who, first, line), "failed", "an older attempt"); assert.equal(await finish(who, second, line, { code: null }), "failed", "said no at LINE's"); assert.equal(await finish(who, second, line), "failed", "which uses it up");
  for (const token of [{ nonce: "another" }, { aud: "another" }, { sub: "x" }, { exp: 1 }]) assert.equal(await finish(who, await begin(who), lineId(), { token }), "failed", JSON.stringify(token)); assert.deepEqual(await q("SELECT identity_hash FROM app.staff_line_accounts WHERE user_id=$1", [who.userId]), [{ identity_hash: person(line) }], "the one from before stays");
  begun = await begin(who); await q("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [who.sessionId]); assert.equal(await one("SELECT app.staff_line_save($1,$2)", [(await one<{ flow: string }>("SELECT app.staff_line_claim($1,$2,$3,f.state_hash,f.proof_hash) FROM app.staff_line_flows f WHERE f.user_id=$2", [ORG_ID, who.userId, who.sessionId])).flow, person(lineId())]), "gone", "signed out in the meantime");
});
test("PLT-60 connect: with another key behind the sign-in the number would never match, so nothing is saved", async () => {
  const who = await staff(); assert.equal(await finish(who, await begin(who), lineId(), { pepper: "another" }), "off"); assert.deepEqual(asked, []); assert.equal(await connected(who), 0);
});
test("PLT-60 connect: one LINE account is one person of a company, and the same person may use it in several", async () => {
  const a = await staff(), b = await staff(), line = await connect(a); assert.equal(await finish(b, await begin(b), line), "taken"); assert.equal(await connected(b), 0); assert.equal(await connected(a), 1);
  const own = await connect(b); assert.equal(await finish(b, await begin(b), line), "taken"); assert.deepEqual(await q("SELECT identity_hash FROM app.staff_line_accounts WHERE user_id=$1", [b.userId]), [{ identity_hash: person(own) }], "their own stays");
  const coast = await staff("admin", ORG2_ID, a.userId); await connect(coast, line); assert.deepEqual([await connected(a), await connected(coast)], [1, 1]);
  const next = await connect(a); assert.deepEqual(await q("SELECT identity_hash FROM app.staff_line_accounts WHERE user_id=$1 AND org_id=$2", [a.userId, ORG_ID]), [{ identity_hash: person(next) }], "another phone"); await connect(b, line);
});
test("PLT-60 connect: only admin and manager as their own role, on 4.0, with every switch on; whoever is connected can always end it", async () => {
  for (const role of ["accountant", "maintenance"] as const) { const who = await staff(role); assert.deepEqual(await staffLine(who, env), { may: false, open: false, connected: null, several: false }, role); assert.equal(await beginStaffLine(who, env), null); assert.equal(await as(who, "SELECT app.staff_line_begin($1,$2,$3,$3,$3) v", [ORG_ID, who.sessionId, "a".repeat(64)]), null, "nor in the database"); }
  const who = await staff(), group = (value: object) => setting("owner_group", value), all = { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] }, begun = await begin(who); await connect(who);
  const offs: [string, () => Promise<unknown>, () => Promise<unknown>][] = [["its own switch", () => on(false), () => on(true)], ["malformed", () => on("true"), () => on(true)], ["the leaving switch", () => setting("line_group_leave", { enabled: false }), () => setting("line_group_leave", { enabled: true })], ["the groups' switch", () => group({ ...all, enabled: false }), () => group(all)], ["not this company", () => group({ ...all, allowed_org_ids: [ORG2_ID] }), () => group(all)]];
  for (const [why, off, back] of offs) { await off(); try { const now = (await staffLine(who, env))!; assert.deepEqual([now.may, now.open, !!now.connected], [true, false, true], why); assert.equal(await beginStaffLine(who, env), null, why); } finally { await back(); } }
  assert.equal((await staffLine(who, {}))!.open, false, "LINE is off on this server"); assert.equal(await staffLine({ ...who, environment: "sandbox" }, env), null); assert.ok(begun);
  await q("UPDATE org_members SET updated_at=now(),role='accountant' WHERE user_id=$1", [who.userId]); { const now = (await staffLine({ ...who, role: "accountant" }, env))!; assert.deepEqual([now.may, now.open, !!now.connected], [false, false, true], "the row stays"); } assert.equal(await connected(who), 1); await as(who, "SELECT app.staff_line_end($1) v", [ORG_ID]); assert.equal(await connected(who), 0);
});
test("PLT-60 one tap: the button posts its sentence, and whoever is recognised has started the group; the tap brings the notice", async () => {
  const who = await staff(), line = await connect(who), { where, token, said } = await added(); assert.ok(said.includes(JSON.stringify({ type: "message", label: tap, text: tap }))); assert.ok(!said.includes("/line-group/"));
  assert.ok(isNotice(await send(says(line, tap, where)))); assert.equal(await groupOf(where), ORG_ID); assert.deepEqual(logs, []);
  assert.deepEqual(await q("SELECT actor_user_id::text who,new_row FROM audit_log WHERE event_type='owner_group_started' AND org_id=$1 ORDER BY id DESC LIMIT 1", [ORG_ID]), [{ who: who.userId, new_row: { by: "line" } }]);
  assert.equal(await one<boolean>("SELECT told_at IS NOT NULL FROM app.owner_groups WHERE group_hash=$1 AND ended_at IS NULL", [hash(where)]), true); assert.deepEqual(await send(says(line, tap, where)), [], "tapped again");
  assert.deepEqual(await as(who, "SELECT app.owner_group_waiting($1,$2) v", [ORG_ID, startTokenHash(token)]), { name: "範例屋主群組", started: true }, "the page knows it too");
  await as(who, "SELECT app.staff_line_end($1) v", [ORG_ID]); assert.equal(await groupOf(where), ORG_ID, "a group in use goes on without the connection");
});
test("PLT-60 one tap: without the switch for amounts nothing starts, and a company without it still counts as one the group may be meant for", async () => {
  const amounts = (...orgs: string[]) => setting("owner_group_amounts", { enabled: true, allowed_org_ids: orgs }), who = await staff(), line = await connect(who), alone = await added(), many = await added(), two = await staff(), other = await connect(two); await staff("manager", ORG2_ID, two.userId);
  await amounts(ORG2_ID); try { assert.ok(isCard(await send(says(line, tap, alone.where)))); assert.equal(await groupOf(alone.where), null); } finally { await amounts(ORG_ID, ORG2_ID); }
  await amounts(ORG_ID); try { assert.ok(isCard(await send(says(other, tap, many.where))), "not simply the company that has it"); assert.equal(await groupOf(many.where), null); } finally { await amounts(ORG_ID, ORG2_ID); }
});
test("PLT-60 one tap: whoever also works for a company that hasn't got the groups, in whatever role, opens the page, and their panel says so", async () => {
  const groups = (...orgs: string[]) => setting("owner_group", { enabled: true, allowed_org_ids: orgs }), who = await staff(), line = await connect(who), { where } = await added(); await staff("accountant", ORG2_ID, who.userId);
  await groups(ORG_ID); try {
    assert.equal((await staffLine(who, env))!.several, true); assert.ok(isCard(await send(says(line, tap, where)))); assert.equal(await groupOf(where), null); await q("UPDATE app.owner_group_invites SET shown_at=NULL WHERE group_hash=$1", [hash(where)]);
    await q("UPDATE org_members SET status='removed' WHERE user_id=$1 AND org_id=$2", [who.userId, ORG2_ID]); assert.equal((await staffLine(who, env))!.several, false); assert.ok(isNotice(await send(says(line, tap, where)))); assert.equal(await groupOf(where), ORG_ID);
  } finally { await groups(ORG_ID, ORG2_ID); }
});
test("PLT-60 one tap: one LINE account with two sign-ins in two companies opens the page, also where the second company hasn't got the groups", async () => {
  const groups = (...orgs: string[]) => setting("owner_group", { enabled: true, allowed_org_ids: orgs }), who = await staff(), line = await connect(who), other = await staff("manager", ORG2_ID); assert.equal((await staffLine(who, env))!.several, false);
  await connect(other, line); await groups(ORG_ID); try {
    const { where } = await added(); assert.deepEqual([(await staffLine(who, env))!.several, isCard(await send(says(line, tap, where))), await groupOf(where)], [true, true, null]); await q("UPDATE app.owner_group_invites SET shown_at=NULL WHERE group_hash=$1", [hash(where)]);
    await q("DELETE FROM app.staff_line_accounts WHERE user_id=$1", [other.userId]); assert.equal((await staffLine(who, env))!.several, false); assert.ok(isNotice(await send(says(line, tap, where)))); assert.equal(await groupOf(where), ORG_ID);
  } finally { await groups(ORG_ID, ORG2_ID); }
});
test("PLT-60 one tap: whoever isn't clearly one manager of one company gets the way to our page, the same words, at most once in ten minutes", async () => {
  const later = (where: string) => q("UPDATE app.owner_group_invites SET shown_at=shown_at-interval '601 seconds' WHERE group_hash=$1", [hash(where)]), { where, token } = await added(), stranger = lineId(); tokens = [];
  const first = await send(says(stranger, tap, where)); assert.ok(isCard(first)); assert.deepEqual(tokens, [token], "the same button as before, not a second one"); assert.deepEqual(await send(says(lineId(), tap, where)), []); await later(where);
  const accountant = await staff(), wasManager = await connect(accountant); await q("UPDATE org_members SET updated_at=now(),role='accountant' WHERE user_id=$1", [accountant.userId]);
  const two = await staff(), both = await connect(two), beside = await staff(), single = await connect(beside); await connect(await staff("admin", ORG2_ID, two.userId), both); await staff("manager", ORG2_ID, beside.userId);
  assert.deepEqual([(await staffLine(two, env))!.several, (await staffLine(beside, env))!.several], [true, true], "the panel says so");
  const custom = await staff(), ownRole = await connect(custom), role = randomUUID(); await q("BEGIN"); await q("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)", [ORG_ID, role]);
  await q("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,'{}',$3)", [ORG_ID, role, USERS.admin]); await q("INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)", [ORG_ID, custom.userId, role]); await q("COMMIT");
  { const now = (await staffLine({ ...custom, customRole: { assigned: true, keys: [] } as unknown as Session["customRole"] }, env))!; assert.deepEqual([now.may, now.open, !!now.connected], [false, false, true], "nobody is refused on their own account page"); }
  const words = (said: string[]) => said[0].replace(/"replyToken":"[^"]*"/, ""); for (const [why, line] of [["an accountant now", wasManager], ["two companies", both], ["two companies, connected in one", single], ["a role of the company's own", ownRole]] as const) { const said = await send(says(line, tap, where)); assert.ok(isCard(said), why); assert.equal(words(said), words(first), why); await later(where); }
  assert.equal(await groupOf(where), null); const boss = await staff(); assert.equal(await as(boss, "SELECT app.owner_group_start($1,$2) v", [ORG_ID, startTokenHash(token)]), "ok", "and the button works"); assert.equal(await groupOf(where), ORG_ID);
  const unnamed = await added(), anonymous = says(stranger, tap, unnamed.where) as Raw & { source: Raw }; delete anonymous.source.userId; assert.ok(isCard(await send(anonymous)), "LINE left out who it was");
  const line = await connect(await staff()); name = null; const nameless = await added(); assert.ok(isCard(await send(says(line, tap, nameless.where))), "LINE's name for the group is missing"); name = "範例群組二"; assert.ok(isNotice(await send(says(line, tap, nameless.where))), "and comes with the next tap, which counts within the ten minutes too");
});
test("PLT-60 one tap: a longer message, an edit, an old tap, a group in use or a switch that is off starts nothing", async () => {
  const line = await connect(await staff()), { where } = await added();
  for (const raw of [says(line, `${tap}。`, where), says(line, `請問怎麼${tap}`, where), says(line, ` ${tap}`, where), { ...says(line, tap, where), type: "messageEdited" }, says(line, tap, where, { timestamp: Date.now() - 60_000 })]) assert.deepEqual(await send(raw), []);
  await on(false); try { assert.deepEqual(await send(says(line, tap, where)), []); const old = await added(); assert.ok(old.said.includes("/line-group/") && old.said.includes(ownerGroupCopy.start), "as in the first version"); await on(true); assert.deepEqual(await heard(old.where, line), { do: "look", name: false, tap: false, text: false }, "its card said that nothing is read");
    assert.deepEqual(await send(says(line, tap, old.where)), []); assert.equal(await one("SELECT app.owner_group_tap($1,$2,$3,now())", [channel, hash(old.where), person(line)]), null, "nor in the database"); assert.equal(await groupOf(old.where), null);
    const anew = await added(old.where); assert.ok(anew.said.includes(ownerGroupCopy.startTap)); assert.ok(isNotice(await send(says(line, tap, old.where))), "added again, with the new card"); } finally { await on(true); }
  assert.equal(await groupOf(where), null); assert.ok(isNotice(await send(says(line, tap, where)))); await q("UPDATE app.owner_group_invites SET expires_at=now()-interval '1 second'"); const late = newGroup(); await added(late); await q("UPDATE app.owner_group_invites SET expires_at=now()-interval '1 second' WHERE group_hash=$1", [hash(late)]); assert.deepEqual(await send(says(line, tap, late)), [], "after 24 hours");
});
test("PLT-60 one tap: twice at the same moment, or beside the page, starts one group", async () => {
  const who = await staff(), line = await connect(who), { where } = await added(), tapped = (group: string) => as<Raw | null>("service_role", "SELECT app.owner_group_tap($1,$2,$3,now()) v", [channel, hash(group), person(line)]);
  const taps = await Promise.all([0, 1, 2].map(() => tapped(where))); assert.equal(taps.filter(said => said?.do === "tell").length, 1); assert.equal(taps.filter(said => said === null).length, 2);
  assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_groups WHERE group_hash=$1", [hash(where)]), 1);
  const both = await added(), done = await Promise.all([tapped(both.where), as<string>(who, "SELECT app.owner_group_start($1,$2) v", [ORG_ID, startTokenHash(both.token)])]);
  assert.equal(done[1], "ok", "whoever was first, the page says it is started"); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_groups WHERE group_hash=$1", [hash(both.where)]), 1);
});
test("PLT-60 before the start no text is looked at, in any group nobody has set up; only while a tenants' code waits does it go on to that code", async () => {
  await q("DELETE FROM app.helper_group_setups"); const { where } = await added(), line = lineId(); assert.deepEqual(await heard(where, line), { do: "look", name: false, tap: true, text: false }); assert.deepEqual(await heard(newGroup(), line), { do: "silent", unknown: true });
  const lease = await one("SELECT id::text FROM leases WHERE org_id=$1 AND status='active' LIMIT 1", [ORG_ID]), phrase = phraseHash(randomUUID()), setup = (over: string) => q(`INSERT INTO app.helper_group_setups(org_id,lease_id,line_channel_id,line_identity_id,phrase_hash,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '${over}') RETURNING id::text`, [ORG_ID, lease, channel, identity, phrase]);
  const [{ id: identity }] = await q<{ id: string }>("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id", [channel, person(lineId()), USERS.tenant2]);
  await setup("1 day"); assert.deepEqual(await heard(where, line), { do: "look", name: false, tap: true, text: true }); assert.equal(await heard(newGroup(), line), null, "a tenants' code may be posted in any group");
  const theirs = newGroup(); await q("UPDATE app.helper_group_setups SET used_at=now(),group_hash=$1", [hash(theirs)]); assert.equal(await heard(theirs, line), null, "a tenants' group in use"); assert.deepEqual([(await heard(where, line))!.text, (await heard(newGroup(), line))!.do], [false, "silent"], "the code is used");
  await q("UPDATE app.helper_group_setups SET ended_at=now()"); assert.deepEqual(await heard(theirs, line), { do: "silent", unknown: true }, "ended, so nobody has set it up any more"); await added(theirs); assert.equal((await heard(theirs, line))!.text, false, "and with a new start button neither");
  await q("UPDATE app.owner_group_invites SET token_hash=$2 WHERE group_hash=$1", [hash(theirs), startTokenHash(newGroup())]); assert.deepEqual([(await heard(theirs, line))!.tap, await as("service_role", "SELECT app.owner_group_tap($1,$2,$3,now()) v", [channel, hash(theirs), person(line)])], [false, null], "the next card is one that an older app sent");
  await q("DELETE FROM app.helper_group_setups"); await setup("1 day"); await q("UPDATE app.helper_group_setups SET created_at=now()-interval '2 days',expires_at=now()-interval '1 second'"); assert.deepEqual([(await heard(where, line))!.text, (await heard(newGroup(), line))!.do], [false, "silent"], "it ran out"); await q("DELETE FROM app.helper_group_setups");
});
test("PLT-60 connect: suspended or removed, the connection goes with it, and it never stops that change", async () => {
  const status = (who: Session, value: string) => q("UPDATE org_members SET status=$2 WHERE user_id=$1", [who.userId, value]), who = await staff(), line = await connect(who); await begin(who); await status(who, "suspended");
  assert.equal(await connected(who), 0); assert.equal(await one<number>("SELECT count(*)::int FROM app.staff_line_flows WHERE user_id=$1", [who.userId]), 0); await status(who, "active"); assert.equal(await connected(who), 0, "and doesn't come back by itself"); await connect(await staff(), line);
  // Our table can't be had: the suspension goes through all the same, and the row that is left does nothing.
  const held = await staff(), left = await connect(held), blocker = new Client({ connectionString: process.env.DATABASE_URL }); await blocker.connect();
  try { await blocker.query("BEGIN"); await blocker.query("LOCK TABLE app.staff_line_accounts IN ACCESS EXCLUSIVE MODE"); const from = Date.now(); await status(held, "suspended"); assert.ok(Date.now() - from < 5_000, "and soon"); await blocker.query("ROLLBACK"); } finally { await blocker.end(); }
  assert.equal(await one("SELECT status::text FROM org_members WHERE user_id=$1", [held.userId]), "suspended"); assert.equal(await connected(held), 1); const { where } = await added(); assert.ok(isCard(await send(says(left, tap, where)))); assert.equal(await groupOf(where), null);
  await connect(await staff(), left); assert.equal(await connected(held), 0, "and claims nothing"); const again = await staff(); await connect(again); await q("ALTER TABLE org_members DISABLE TRIGGER staff_line_member_left"); await status(again, "suspended"); await q("ALTER TABLE org_members ENABLE TRIGGER staff_line_member_left");
  const over = await staff(); await begin(over); await q("UPDATE app.staff_line_flows SET expires_at=now()-interval '1 second' WHERE user_id=$1", [over.userId]); const stays = await staff(); await connect(stays); await as("service_role", "SELECT app.staff_line_purge() v");
  assert.deepEqual([await connected(again), await connected(stays), await one<number>("SELECT count(*)::int FROM app.staff_line_flows WHERE user_id=$1", [over.userId])], [0, 1, 0], "the daily clean-up");
  const gone = await staff(); await connect(gone); await begin(gone); await q("DELETE FROM org_members WHERE user_id=$1", [gone.userId]); assert.equal(await connected(gone), 0);
});
test("PLT-60 connect: deleting the account deletes the connection", async () => {
  const who = await staff(); await connect(who); await begin(who); await q("DELETE FROM app.staff_line_accounts WHERE user_id<>$1", [who.userId]);
  const rules = await q<{ name: string; del: string }>("SELECT conrelid::regclass::text||'.'||confrelid::regclass::text AS name,confdeltype::text del FROM pg_constraint WHERE contype='f' AND conrelid=ANY(ARRAY['app.staff_line_accounts'::regclass,'app.staff_line_flows'::regclass]) ORDER BY 1");
  assert.deepEqual([rules.length, new Set(rules.map(rule => rule.del))], [7, new Set(["c"])], "whatever goes first, these rows go with it");
  const left = () => one<number>("SELECT (SELECT count(*) FROM app.staff_line_accounts WHERE user_id=$1)::int+(SELECT count(*) FROM app.staff_line_flows WHERE user_id=$1)::int", [who.userId]); assert.equal(await left(), 2);
  assert.equal((await q("DELETE FROM auth.users WHERE id=$1 RETURNING id", [who.userId])).length, 1); assert.equal(await left(), 0);
});
test("PLT-60 connect: who may call what, asked of the catalog and by trying", async () => {
  const rights = await q<{ name: string; anon: boolean; staff: boolean; server: boolean }>(`SELECT proname::text name,has_function_privilege('anon',oid,'EXECUTE') anon,has_function_privilege('authenticated',oid,'EXECUTE') staff,has_function_privilege('service_role',oid,'EXECUTE') server
    FROM pg_proc WHERE pronamespace='app'::regnamespace AND (proname LIKE 'staff\\_line\\_%' AND proname NOT LIKE '%bind%' OR proname IN ('owner_group_tap','owner_group_tappable')) ORDER BY 1`), named = (key: "anon" | "staff" | "server") => rights.filter(row => row[key]).map(row => row.name);
  assert.equal(rights.length, 15); assert.deepEqual([named("anon"), named("staff"), named("server")], [[], ["staff_line_begin", "staff_line_end", "staff_line_status"], ["owner_group_tap", "owner_group_tappable", "staff_line_claim", "staff_line_on", "staff_line_purge", "staff_line_save"]]);
  for (const table of ["staff_line_accounts", "staff_line_flows"]) for (const role of ["anon", "authenticated", "service_role"]) assert.equal(await one<boolean>("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')", [role, `app.${table}`]), false, `${role} ${table}`);
  const who = await staff(); for (const wrong of [{ ...who, orgId: ORG2_ID }, { ...who, environment: "sandbox" as const }]) for (const sql of ["staff_line_status($1)", "staff_line_end($1)"]) await assert.rejects(as(wrong, `SELECT app.${sql} v`, [ORG_ID]), { code: "42501" });
  assert.deepEqual(await as({ ...who, orgId: ORG2_ID }, "SELECT app.staff_line_status($1) v", [ORG2_ID]), { may: false, open: false, connected: null, several: false }, "a company they don't work for");
  const other = await staff(); assert.equal(await as(who, "SELECT app.staff_line_begin($1,$2,$3,$3,$3) v", [ORG_ID, other.sessionId, "b".repeat(64)]), null, "somebody else's sign-in");
});
test("PLT-60 connect: the undo takes everything away, groups in use and buttons that wait go on, and the migration can come back", async () => {
  const who = await staff(), used = await added(); await as(who, "SELECT app.owner_group_start($1,$2) v", [ORG_ID, startTokenHash(used.token)]); const waits = await added(); await connect(who);
  const body = () => one("SELECT md5(prosrc) FROM pg_proc WHERE oid='app.owner_group_heard(uuid,text,text,timestamptz,text,text[])'::regprocedure"), now = await body();
  // The members (20270101000030), the states (20270101000040) , the owners by hand (20270101000050) and the choice (20270101000060) stand on it, so they go first and come back last.
  await db.query(readFileSync(`scripts/rollback/${CHOICE}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${HAND}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${STATES}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${MEMBERS}.sql`, "utf8")); await db.query(readFileSync(`scripts/rollback/${NAME}.sql`, "utf8"));
  const first = readFileSync("supabase/migrations/20261231235985_owner_groups.sql", "utf8"), from = first.indexOf("AS $$", first.indexOf("CREATE FUNCTION app.owner_group_heard(")) + 5; assert.equal(await one("SELECT prosrc FROM pg_proc WHERE oid='app.owner_group_heard(uuid,text,text,timestamptz,text,text[])'::regprocedure"), first.slice(from, first.indexOf("$$;", from)), "the first version's body again");
  assert.deepEqual([await one("SELECT to_regclass('app.staff_line_accounts')::text"), await one("SELECT to_regclass('app.staff_line_flows')::text"), await one<number>("SELECT count(*)::int FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname IN ('owner_group_tap','staff_line_on','staff_line_save','staff_line_member_left')"), await one<number>("SELECT count(*)::int FROM pg_trigger WHERE tgname='staff_line_member_left'")], [null, null, 0, 0]);
  await q("UPDATE org_members SET status='suspended' WHERE user_id=$1", [who.userId]); assert.equal(await groupOf(used.where), ORG_ID); assert.equal(await heard(newGroup(), lineId()), null); const boss = await staff(); assert.equal(await as(boss, "SELECT app.owner_group_start($1,$2) v", [ORG_ID, startTokenHash(waits.token)]), "ok");
  // This version of the app on that database, as between the two steps of a release: the button opens the page, and nothing else changes.
  const between = await added(); assert.ok(between.said.includes("/line-group/") && between.said.includes(ownerGroupCopy.startTap)); assert.deepEqual(await send(says(lineId(), "大家好", between.where)), []);
  await db.query(readFileSync(`supabase/migrations/${NAME}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${MEMBERS}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${STATES}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${HAND}.sql`, "utf8")); await db.query(readFileSync(`supabase/migrations/${CHOICE}.sql`, "utf8")); assert.equal(await body(), now); await connect(await staff());
});
