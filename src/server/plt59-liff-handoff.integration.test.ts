// Spec-Change: PLT-59 PR 3 — successful flagged card joins now require both explicit consents.
import { phoneCookieNames } from "./line/phone-return";
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { phoneInvitation, seedPhoneTenant, seedPhoneOwner } from "./test-phone-tenant";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE } from "./line/login-routes";
import { createHandoffRedeemHandler } from "./line/invite-handoff-route";
import { lineHash } from "./line/login-token";
import { randomProof } from "./line/login-link";
import { handoffHash } from "./line/invite-handoff";
import { createUnifiedLiffHandlers, unifiedEntryAdmission } from "./line/entry";
import { asApiRole } from "./esign/line-source-guard.test";
import { makeT } from "../i18n";
import { connectLine } from "./line/test-connect-line";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", previousEnv = { ...process.env };
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex");
const resolve = async () => ({ secret, identityPepper: pepper, destination: "plt59-local" });
const handlers = createLineHandlers({ resolveSecret: resolve });
const redeem = createHandoffRedeemHandler({ resolve });
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let contact: string, lease: string, sub: string, browser: string, csrf: string;
function jwt(nonce?: string) {
 const now = Math.floor(Date.now() / 1000);
 const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "plt59-local", sub, nonce, iat: now - 1, exp: now + 300 }]
  .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return raw + "." + createHmac("sha256", secret).update(raw).digest("base64url");
}
function req(path: string, body: Record<string, string>, fresh = false, locale: "zh-TW" | "en" = "zh-TW") {
 return new Request(origin + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin,
  ...(fresh ? {} : { Cookie: `${LINE_BROWSER_COOKIE}=${browser}; ${LINE_CSRF_COOKIE}=${csrf}; condola_locale=${locale}` }) },
  body: JSON.stringify({ ...body, csrf: fresh ? "" : csrf }) });
}
async function result(r: Response, status = 200) { assert.equal(r.status, status); return r.json(); }
async function flag(on: boolean) {
 await db.query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'", [JSON.stringify({ enabled: on, allowed_org_ids: [ORG_ID], expires_at: "2099-12-31T00:00:00Z" })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('plt59_line_join',$2::boolean) WHERE id=$1", [ORG_ID, on]);
}
const invite = () => phoneInvitation(db, contact, lease);
async function mint(token: string) {
 return handlers.flows(req("/api/line/flows", { purpose: "invite", inviteToken: token, handoff: "true" }));
}
async function codeFrom(token: string): Promise<string> {
 const value = await result(await mint(token), 201);
 assert.ok(typeof value.handoffUrl === "string" && !value.flow);
 const code = new URL(value.handoffUrl).searchParams.get("handoff");
 assert.ok(code && /^[\w-]{43}$/.test(code), "opaque handoff issued");
 return code;
}
async function open(code: string, restart = false) {
 return redeem(req("/api/line/handoff/redeem", { code, idToken: jwt(), ...(restart ? { restart: "true" } : {}) }));
}
async function unbound(id: string) {
 assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [id])).rows[0].status, "pending");
 assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE contact_id=$1", [contact])).rows[0].n, 0);
}
test.before(async () => {
 clone = await cloneTestDatabase();
 db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex");
});
test.beforeEach(async () => {
 process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
 await resetAndSeed(); process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true";
 browser = randomProof(); csrf = randomProof(); sub = "U" + randomBytes(16).toString("hex");
 ({ contact, lease } = await seedPhoneTenant(db));
});
test.after(async () => {
 await db?.end(); await clone?.cleanup();
 for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "ESIGN_EMAIL_SECRET"]) {
  if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
 }
});

test("JSON pre-mint: proof-only bootstrap, CSRF and origin admission, 10/hour budget", async () => {
 const f = await invite();
 const entry = await createUnifiedLiffHandlers().POST(req("/api/line/entry", { query: `portal=tenant&org=${ORG_ID}` }, true));
 assert.equal(entry.status, 200);
 const cookies = entry.headers.get("set-cookie") ?? "";
 const bootBrowser = new RegExp(`${LINE_BROWSER_COOKIE}=([^;,]+)`).exec(cookies)?.[1];
 const bootCsrf = new RegExp(`${LINE_CSRF_COOKIE}=([^;,]+)`).exec(cookies)?.[1];
 assert.ok(bootBrowser && bootCsrf);
 browser = bootBrowser; csrf = bootCsrf;
 const count = async () => (await db.query("SELECT count(*)::int n FROM app.plt59_liff_handoffs WHERE invitation_id=$1", [f.id])).rows[0].n;
 assert.equal(await count(), 0);
 const mintRequest = () => req("/api/line/flows", { purpose: "invite", inviteToken: f.token, handoff: "true" });
 const missingProof = req("/api/line/flows", { purpose: "invite", inviteToken: f.token, handoff: "true" }, true);
 assert.equal((await handlers.flows(missingProof)).status, 403);
 for (const deniedCsrf of ["", randomProof()]) {
  const request = mintRequest();
  const payload = await request.json();
  assert.equal((await handlers.flows(new Request(request.url, {
   method: "POST", headers: request.headers, body: JSON.stringify({ ...payload, csrf: deniedCsrf }),
  }))).status, 403);
 }
 for (const refusedOrigin of ["null", "https://foreign.test"]) {
  const request = mintRequest();
  request.headers.set("Origin", refusedOrigin);
  assert.equal((await handlers.flows(request)).status, 403);
 }
 assert.equal(await count(), 0);
 await codeFrom(f.token);
 assert.equal(await count(), 1);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_liff_handoffs WHERE invitation_id=$1 AND used_at IS NULL AND voided_at IS NULL", [f.id])).rows[0].n, 1);
 for (let i = 1; i < 10; i++) await codeFrom(f.token);
 assert.equal((await mint(f.token)).status, 429);
 assert.equal(await count(), 10);

});

test("mint requires a valid invitation and effective flag; OFF uses ordinary response without handoff history", async () => {
 const f = await invite();
 assert.equal((await mint(randomProof())).status,404);
 assert.equal((await handlers.flows(req("/api/line/flows", {purpose:"invite",inviteToken:f.token,handoff:"true"},true))).status,403);
 await flag(false);
 const old = await result(await mint(f.token), 201); assert.ok(old.flow && !old.handoffUrl);
 const ordinary = await result(await handlers.flows(req("/api/line/flows", {purpose:"invite",inviteToken:f.token})),201);
 for (const v of [old,ordinary]) {
  assert.deepEqual(Object.keys(v).sort(),["expiresAt","flow","liffUrl"]);
  assert.equal(typeof v.expiresAt,"string");
  assert.equal(v.liffUrl,"/liff?portal=tenant&flow="+v.flow);
 }
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_liff_handoffs")).rows[0].n, 0);
 await flag(true);
 await db.query("UPDATE invitations SET status='revoked' WHERE id=$1", [f.id]);
 assert.equal((await mint(f.token)).status, 404);
});
test("mint preserves used codes, supersedes unused codes and enforces DB-counted hourly budget", async () => {
 const f = await invite(), first = await codeFrom(f.token);
 assert.equal((await result(await open(first))).kind, "flow");
 const superseded = await codeFrom(f.token);
 for (let i=2; i<10; i++) await codeFrom(f.token);
 const rows = (await db.query("SELECT * FROM app.plt59_liff_handoffs WHERE invitation_id=$1", [f.id])).rows;
 assert.equal(rows.length, 10); assert.equal(rows.filter(r => !r.voided_at).length, 2);
 const used = rows.find(r => r.code_hash === handoffHash(first));
 assert.ok(used?.used_at); assert.equal(used.voided_at, null);
 assert.ok(rows.find(r => r.code_hash === handoffHash(superseded))?.voided_at);
 assert.equal((await result(await open(superseded))).kind, "dead");
 assert.equal(JSON.stringify(rows).includes(first), false, "plaintext never stored");
 assert.equal((await mint(f.token)).status, 429);
});
function assertDeadPanel(response: Response, value: { panel: string }, company: string, locale: "zh-TW" | "en" = "zh-TW") {
 for (const key of ["company", "orgId", "vendorMatch", "brandV3", "brandV2"]) assert.equal(Object.hasOwn(value, key), false, key);
 // Scan the complete parsed response, not just the panel. Boolean assertions avoid logging proof values.
 function assertNoContext(text: string, where: string) {
  assert.equal(text.includes(company), false, where + ": company");
  assert.equal(text.includes(ORG_ID), false, where + ": org id");
 }
 assertNoContext(JSON.stringify(value), "response body");
 response.headers.forEach((headerValue, key) => assertNoContext(headerValue, "header " + key));
 for (const cookie of response.headers.getSetCookie()) assertNoContext(cookie, "Set-Cookie");
 assert.equal(value.panel.includes(company), false);
 assert.equal(value.panel.includes(ORG_ID), false);
 assert.ok(value.panel.includes(makeT(locale)("i_portal_invite_invalid")));
 assert.doesNotMatch(value.panel, /<button\b/);
}

async function assertDeadRedeem(response: Response, company: string) {
 const value = await result(response);
 assert.equal(value.kind, "dead");
 assertDeadPanel(response, value, company);
}

// Spec-Change: 1124b #319 LINE parity
test("dead invitations leave the handoff unused and without a redeemed flow", async () => {
 // ASCII fixture marker is valid in header values as well as JSON/HTML.
 const company = "PLT59-Private-Property-Company";
 const originalName = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
 try {
  await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, company]);
  for (const status of ["revoked", "accepted", "expired", "missing"]) {
   const f = await invite(), code = await codeFrom(f.token);
   if (status === "expired") await db.query("UPDATE invitations SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [f.id]);
   else if (status === "missing") await db.query("UPDATE invitations SET code_hash=$2 WHERE id=$1", [f.id, lineHash(randomProof())]);
   else await db.query("UPDATE invitations SET status=$2 WHERE id=$1", [f.id,status]);
   await assertDeadRedeem(await open(code), company);
   const row = (await db.query("SELECT used_at,used_subject_hash,redeemed_flow_id FROM app.plt59_liff_handoffs WHERE code_hash=$1", [handoffHash(code)])).rows[0];
   assert.deepEqual(row, { used_at: null, used_subject_hash: null, redeemed_flow_id: null });
   await assertDeadRedeem(await open(code), company);
  }
 } finally {
  await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, originalName]);
 }
});
test("concurrent mint and redeem preserve a single consistent outcome", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 const [opened, next] = await Promise.all([open(code).then(r => result(r)), codeFrom(f.token)]);
 const row = (await db.query("SELECT used_at,voided_at,redeemed_flow_id FROM app.plt59_liff_handoffs WHERE code_hash=$1", [handoffHash(code)])).rows[0];
 if (opened.kind === "flow") {
  assert.ok(row.used_at && row.redeemed_flow_id); assert.equal(row.voided_at, null);
 } else {
  assert.equal(opened.kind, "dead"); assert.ok(row.voided_at); assert.equal(row.used_at, null); assert.equal(row.redeemed_flow_id, null);
 }
 assert.equal((await result(await open(next))).kind, "flow");
});
test("mint produces a consumed marker, not an ordinary entry or acceptance flow", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 const marker = (await db.query("SELECT f.consumed_at,f.flow_hash FROM app.b033_line_flows f JOIN app.plt59_liff_handoffs h ON h.mint_flow_id=f.id WHERE h.invitation_id=$1", [f.id])).rows[0];
 assert.ok(marker.consumed_at);
 assert.equal(marker.flow_hash === lineHash(code), false);
 const ordinary = await createUnifiedLiffHandlers().POST(req("/api/line/entry", { query: "?portal=tenant&flow=" + code }));
 assert.equal(ordinary.status, 404);
 assert.equal((await handlers.accept(req("/api/line/invites/accept", {flow:code,consentTextKey:"line.binding.v1"}))).status, 404);
 await unbound(f.id);
});
test("redeem pins invitation and fresh browser proof; concurrent replays produce one flow, no session or binding", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 browser = randomProof(); csrf = randomProof();
 const responses = await Promise.all([open(code), open(code)]);
 const outcomes = await Promise.all(responses.map(r => result(r)));
 assert.deepEqual(outcomes.map(v => v.kind).sort(), ["expired", "flow"]);
 const flow = outcomes.find(v => v.kind === "flow").flow;
 const row = (await db.query("SELECT org_id,invitation_id,verified_hash,browser_hash,csrf_hash FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(flow)])).rows[0];
 assert.equal(row.org_id, ORG_ID); assert.equal(row.invitation_id, f.id);
 assert.ok(row.verified_hash && row.browser_hash === lineHash(browser) && row.csrf_hash === lineHash(csrf));
 assert.equal(responses.some(r => (r.headers.get("set-cookie") ?? "").includes("condola_session=")), false);
 assert.equal((await redeem(req("/api/line/handoff/redeem", { code, idToken: jwt(), orgId: ORG2_ID }))).status, 400);
 await unbound(f.id);
});
test("expired page and one-time restart; old recovery outside 30 minutes is dead", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 await db.query("UPDATE app.plt59_liff_handoffs SET expires_at=clock_timestamp()-interval '1 second' WHERE invitation_id=$1", [f.id]);
 assert.equal((await open(code,true)).status, 403);
 const expired = await result(await open(code)); assert.equal(expired.kind, "expired"); assert.match(expired.panel, /操作時間已過，請重新開始/);
 const restarted = await result(await open(code,true)); assert.equal(restarted.kind, "flow");
 assert.equal((await result(await open(code,true))).kind, "dead");
 const next = await codeFrom(f.token);
 await db.query("UPDATE app.plt59_liff_handoffs SET expires_at=clock_timestamp()-interval '31 minutes' WHERE code_hash=$1", [handoffHash(next)]);
 assert.equal((await result(await open(next))).kind, "dead");
});
// Round 7 / CoS 12/07 — counters are independent of the business transaction.
test("redeem admission persists after denied verification and caps the code at ten", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 const key = lineHash(`handoff-redeem-code:${handoffHash(code)}`);
 const orgKey = lineHash(`handoff-redeem-org:${ORG_ID}`);
 const attempts = async (hash: string) => (await db.query(
  "SELECT attempts FROM app.b033_line_limits WHERE key_hash=$1", [hash])).rows[0]?.attempts;
 for (let i = 1; i <= 10; i++) {
  const denied = await redeem(req("/api/line/handoff/redeem", {code, idToken: "invalid"}));
  assert.equal(denied.status, 401);
  assert.equal(await attempts(key), i);
  assert.equal(await attempts(orgKey), i);
 }
 const limited = createHandoffRedeemHandler({ resolve: async () => assert.fail("admission must precede LINE secret resolution") });
 assert.deepEqual(await result(await limited(req("/api/line/handoff/redeem", {code, idToken: jwt()})), 429), {error: "rate_limited"});
 assert.equal(await attempts(key), 10);
 assert.equal(await attempts(orgKey), 10);
 const row = (await db.query("SELECT used_at FROM app.plt59_liff_handoffs WHERE code_hash=$1", [handoffHash(code)])).rows[0];
 assert.equal(row.used_at, null);
});

test("unmatched handoff has its own durable counter and selected-channel budget", async () => {
 const code = randomProof(), admission = await unifiedEntryAdmission();
 assert.ok(admission);
 assert.equal((await open(code)).status, 404);
 const count = async (scope: string) => (await db.query(
  "SELECT attempts FROM app.b033_line_limits WHERE key_hash=$1", [lineHash(scope)])).rows[0]?.attempts;
 assert.equal(await count(`handoff-redeem-code:${handoffHash(code)}`), 1);
 assert.equal(await count(`handoff-redeem-channel:${admission.channel.id}`), 1);
});

test("aggregate redeem budget caps the eligible mint org or fallback channel before verification", async () => {
 const f = await invite(), known = await codeFrom(f.token), unknown = randomProof();
 const admission = await unifiedEntryAdmission();
 assert.ok(admission);
 const limited = createHandoffRedeemHandler({ resolve: async () => assert.fail("aggregate admission must precede LINE secret resolution") });
 for (const [code, scope] of [[known, `handoff-redeem-org:${ORG_ID}`], [unknown, `handoff-redeem-channel:${admission.channel.id}`]]) {
  const key = lineHash(scope);
  await db.query("INSERT INTO app.b033_line_limits(key_hash,attempts,reset_at) VALUES($1,300,now()+interval '15 minutes')", [key]);
  assert.deepEqual(await result(await limited(req("/api/line/handoff/redeem", {code, idToken: jwt()})), 429), {error: "rate_limited"});
  assert.equal((await db.query("SELECT attempts FROM app.b033_line_limits WHERE key_hash=$1", [key])).rows[0].attempts, 300);
 }
});

// Spec-Change: CoS 12/07 #487 point 1 + 1124b #319 — a different subject replaying a used or recovery-bound code
// gets the dead panel; body, headers and Set-Cookie carry no company, org id or brand.
for (const used of [false,true]) test(`${used ? "used" : "expired recovery-bound"} handoff denies a different subject the R38 restart panel; original subject retains recovery`, async () => {
 const originalName = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
 // ASCII fixture marker is valid in header values as well as JSON/HTML.
 await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, "PLT59-Private-Property-Company"]);
 try {
  const f = await invite(), code = await codeFrom(f.token);
  if (used) assert.equal((await result(await open(code))).kind, "flow");
  else await db.query("UPDATE app.plt59_liff_handoffs SET expires_at=clock_timestamp()-interval '1 second' WHERE code_hash=$1", [handoffHash(code)]);
  const expired = await result(await open(code));
  assert.equal(expired.kind,"expired"); assert.equal(expired.restartAllowed,true);
  assert.match(expired.panel, /id="plt59-restart"/);
  const company = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
  assert.ok(expired.panel.includes(company), "same-subject R38 retains company");
  const original = { sub, browser, csrf };
  try {
   sub = "U" + randomBytes(16).toString("hex");
   const foreignResponse = await open(code), foreign = await result(foreignResponse);
   assert.equal(foreign.kind,"dead"); assert.equal(foreign.restartAllowed ?? false,false);
   assertDeadPanel(foreignResponse, foreign, company);
   assert.doesNotMatch(foreign.panel, /id="plt59-restart"/);
   assert.equal((await open(code,true)).status,403);
   sub = original.sub; browser = randomProof();
   assert.equal((await open(code,true)).status,403);
   browser = original.browser; csrf = randomProof();
   assert.equal((await open(code,true)).status,403);
  } finally { ({sub,browser,csrf} = original); }
  const control = await result(await open(code));
  assert.equal(control.kind,"expired"); assert.equal(control.restartAllowed,true);
  assert.match(control.panel, /id="plt59-restart"/);
  assert.ok(control.panel.includes(company));
  if (used) await db.query("UPDATE app.plt59_liff_handoffs SET used_at=clock_timestamp()-interval '31 minutes' WHERE code_hash=$1", [handoffHash(code)]);
  else await db.query("UPDATE app.plt59_liff_handoffs SET expires_at=clock_timestamp()-interval '31 minutes' WHERE code_hash=$1", [handoffHash(code)]);
  assert.equal((await result(await open(code,true))).kind,"dead");
 } finally {
  await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, originalName]);
 }
});
test("concurrent restart creates one new flow and voids previous pending email codes", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 assert.equal((await result(await open(code))).kind,"flow");
 const challenge = randomUUID();
 await db.query(`INSERT INTO app.plt59_email_codes(id,org_id,invitation_id,flow_id,user_id,subject_hash,email_hash,code_hash)
  SELECT $2,org_id,invitation_id,redeemed_flow_id,$3,used_subject_hash,$4,$5 FROM app.plt59_liff_handoffs WHERE code_hash=$1`,
  [handoffHash(code),challenge,USERS.tenant,lineHash(randomProof()),lineHash(randomProof())]);
 assert.equal((await result(await open(code))).restartAllowed,true);
 const outcomes = await Promise.all([open(code,true),open(code,true)].map(async r => result(await r)));
 assert.deepEqual(outcomes.map(v=>v.kind).sort(),["dead","flow"]);
 const row = (await db.query("SELECT voided_at,consumed_at FROM app.plt59_email_codes WHERE id=$1",[challenge])).rows[0];
 assert.ok(row.voided_at); assert.equal(row.consumed_at,null);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_line_flows WHERE invitation_id=$1",[f.id])).rows[0].n,3);
});
test("ordinary redeem racing a recovery restart cannot create another flow", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 await db.query("UPDATE app.plt59_liff_handoffs SET expires_at=clock_timestamp()-interval '1 second' WHERE code_hash=$1",[handoffHash(code)]);
 assert.equal((await result(await open(code))).restartAllowed,true);
 const [ordinary,restarted] = await Promise.all([open(code),open(code,true)].map(async r=>result(await r)));
 assert.ok(["expired","dead"].includes(ordinary.kind));
 assert.equal(restarted.kind,"flow");
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_line_flows WHERE invitation_id=$1",[f.id])).rows[0].n,2);
});
test("handoff expiry is evaluated after waiting for the invitation lock", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 const locker = new Client({connectionString:process.env.DATABASE_URL});
 await locker.connect();
 let pending: Promise<Response> | undefined;
 try {
  await locker.query("BEGIN");
  await locker.query("SELECT id FROM invitations WHERE id=$1 FOR UPDATE",[f.id]);
  const pid = (await locker.query("SELECT pg_backend_pid() pid")).rows[0].pid;
  await db.query("UPDATE app.plt59_liff_handoffs SET expires_at=clock_timestamp()+interval '1.5 seconds' WHERE code_hash=$1",[handoffHash(code)]);
  pending = open(code);
  // Observe the actual lock wait; do not rely on a guessed request start time.
  const end = Date.now()+1200;
  let waiting = false;
  while (Date.now()<end && !waiting) {
   waiting = (await db.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) waiting",[pid])).rows[0].waiting;
  }
  assert.ok(waiting,"redeemer reached invitation lock while code live");
  assert.equal((await db.query("SELECT expires_at>clock_timestamp() live FROM app.plt59_liff_handoffs WHERE code_hash=$1",[handoffHash(code)])).rows[0].live,true);
  // Only this lock-boundary test waits for real DB time to elapse (< lock_timeout).
  await db.query("SELECT pg_sleep(GREATEST(0,extract(epoch FROM expires_at-clock_timestamp()))+0.05) FROM app.plt59_liff_handoffs WHERE code_hash=$1",[handoffHash(code)]);
  await locker.query("COMMIT");
  assert.equal((await result(await pending)).kind,"expired");
 } finally {
  await locker.query("ROLLBACK"); await locker.end();
  await pending?.catch(()=>{});
 }
});
test("revoked after mint uses dead view; flag OFF denies before handoff access", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 await flag(false);
 await db.query("ALTER TABLE app.plt59_liff_handoffs RENAME TO plt59_handoff_hidden_test");
 try {
  assert.equal((await open(code)).status, 404);
  const prior = await result(await mint(f.token), 201); assert.ok(prior.flow && !prior.handoffUrl);
 } finally { await db.query("ALTER TABLE app.plt59_handoff_hidden_test RENAME TO plt59_liff_handoffs"); }
 await flag(true); await db.query("UPDATE invitations SET status='revoked' WHERE id=$1", [f.id]);
 assert.equal((await result(await open(code))).kind, "dead");
});
test("redemption reaches ordinary NEW join; verified same-subject replay after join uses scoped login", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 const opened = await result(await open(code)); assert.equal(opened.kind, "flow");
 const entry = await createUnifiedLiffHandlers().POST(req("/api/line/entry", { query: "?portal=tenant&flow=" + opened.flow }));
 assert.match((await result(entry)).panel, /plt59-line-new/);
 const accepted = await handlers.accept(req("/api/line/invites/accept", { flow: opened.flow, consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: await shownTerms() }));
 assert.equal(accepted.status, 200);
 assert.equal((await result(accepted)).next, "/t");
 const replay = await result(await open(code)); assert.deepEqual(replay, { kind: "home", orgId: ORG_ID });
});
test("existing verified subject for another principal cannot bind or establish an invite session", async () => {
 // Establish an ordinary prior binding with the fixture account.
 await db.query("UPDATE contacts SET user_id=$2,email=(SELECT email FROM auth.users WHERE id=$2) WHERE id=$1", [contact, USERS.tenant]);
 await connectLine(db, handlers, { user: USERS.tenant, org: ORG_ID, contact, idToken: jwt() });
 // A distinct invited principal must still go through ordinary conflict/refusal logic.
 contact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG_ID, USERS.tenant2])).rows[0].id;
 lease = (await db.query("SELECT lease_id FROM lease_parties WHERE org_id=$1 AND contact_id=$2 AND role='primary'", [ORG_ID, contact])).rows[0].lease_id;
 await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
 await db.query("UPDATE contacts SET user_id=NULL,email=$2 WHERE id=$1", [contact, `plt59-${randomUUID()}@example.test`]);
 const next = await invite(), code = await codeFrom(next.token), opened = await result(await open(code));
 const refused = await handlers.accept(req("/api/line/invites/accept", { flow: opened.flow, consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: await shownTerms() }));
 assert.equal(refused.status,409);
 // Spec-Change: 20-build/specs/B-033.md:35 — the refusal also says that this LINE account is linked to another login, never whose.
 assert.deepEqual(await refused.clone().json(),{error:"identity_conflict",linked:true});
 assert.equal((refused.headers.get("set-cookie") ?? "").includes("condola_session="), false);
 assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [next.id])).rows[0].status, "pending");
 assert.equal((await db.query("SELECT user_id FROM contacts WHERE id=$1", [contact])).rows[0].user_id, null);
});
test("handoff RLS and privileges; composite FK rejects unrelated org scope", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 const table = "app.plt59_liff_handoffs";
 assert.equal((await db.query("SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass", [table])).rows[0].relrowsecurity, true);
 assert.equal((await db.query("SELECT count(*)::int n FROM pg_policies WHERE schemaname='app' AND tablename='plt59_liff_handoffs'")).rows[0].n, 0);
 for (const role of ["anon", "authenticated"]) for (const privilege of ["SELECT","INSERT","UPDATE","DELETE"]) {
  assert.equal((await db.query("SELECT has_table_privilege($1,$2,$3) ok", [role,table,privilege])).rows[0].ok, false);
 }
 for (const role of ["anon", "authenticated"] as const) {
  await db.query("BEGIN");
  try { await asApiRole(db,role); await assert.rejects(db.query("SELECT * FROM app.plt59_liff_handoffs"), (e:{code:string})=>e.code==="42501"); }
  finally { await db.query("ROLLBACK"); }
 }
 for (const privilege of ["SELECT","INSERT","UPDATE","DELETE"])
  assert.equal((await db.query("SELECT has_table_privilege('service_role',$1,$2) ok",[table,privilege])).rows[0].ok,true);
 for (const privilege of ["TRUNCATE","REFERENCES","TRIGGER"])
  assert.equal((await db.query("SELECT has_table_privilege('service_role',$1,$2) ok",[table,privilege])).rows[0].ok,false);
 assert.equal((await db.query("SELECT count(*)::int n FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.oid=$1::regclass AND a.grantee=0",[table])).rows[0].n,0);
 await assert.rejects(db.query("UPDATE app.plt59_liff_handoffs SET org_id=$2 WHERE code_hash=$1", [handoffHash(code), ORG2_ID]), (e: {code: string}) => e.code === "23503");
});

test("mixed rollout: another enabled org cannot open an OFF org's handoff or touch its storage", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 for (const key of ["line_platform","line_tenant_portal","line_unified_entry","plt59_line_join"]) {
  await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, JSON.stringify({enabled:true,allowed_org_ids:[ORG_ID,ORG2_ID],expires_at:"2099-12-31T00:00:00Z"})]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1",[ORG2_ID,key]);
 }
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1",[ORG2_ID]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"plt59_line_join\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 const admission = await unifiedEntryAdmission(); assert.ok(admission?.scopes.some(s=>s.org_id===ORG2_ID && s.persona==="tenant"));
 await db.query("ALTER TABLE app.plt59_liff_handoffs RENAME TO plt59_handoff_hidden_test");
 try { assert.equal((await open(code)).status,404); }
 finally { await db.query("ALTER TABLE app.plt59_handoff_hidden_test RENAME TO plt59_liff_handoffs"); }
});

test("fresh LIFF context can establish same-origin proof, never from a foreign origin", async () => {
 const f = await invite(), code = await codeFrom(f.token);
 const foreign = new Request(origin + "/api/line/handoff/redeem", {method:"POST", headers:{"Content-Type":"application/json",Origin:"https://foreign.test"}, body:JSON.stringify({code,idToken:jwt(),csrf:""})});
 assert.equal((await redeem(foreign)).status,403);
 assert.equal((await redeem(req("/api/line/handoff/redeem",{code,idToken:"invalid"},true))).status,401);
 const r = await redeem(req("/api/line/handoff/redeem",{code,idToken:jwt()},true));
 assert.equal((await result(r)).kind,"flow");
 const cookies = r.headers.get("set-cookie") ?? "";
 assert.ok(cookies.includes(LINE_BROWSER_COOKIE+"=") && cookies.includes(LINE_CSRF_COOKIE+"=") && cookies.includes("HttpOnly"));
 assert.equal(cookies.includes("condola_session="),false);
 await unbound(f.id);
});

// Spec-Change: 1124b #319 LINE parity
for (const state of ["revoked", "accepted", "expired", "missing"] as const) test(`PLT-59 #319 unified entry ${state} invitation has no org context`, async () => {
 const company = "PLT59-Private-Property-Company";
 const originalName = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
 try {
  await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, company]);
  const f = await invite();
  const opened = await result(await open(await codeFrom(f.token)));
  assert.equal(opened.kind, "flow");
  if (state === "expired") await db.query("UPDATE invitations SET expires_at=now()-interval '1 minute' WHERE id=$1", [f.id]);
  // Missing pinned invite (the FK prevents deletion while an existing flow refers to it).
  else if (state === "missing") await db.query("UPDATE invitations SET code_hash=$2 WHERE id=$1", [f.id, lineHash(randomProof())]);
  else await db.query("UPDATE invitations SET status=$2 WHERE id=$1", [f.id, state]);
  const post = createUnifiedLiffHandlers().POST;
  const body = { query: "?portal=tenant&flow=" + opened.flow };
  const locales = state === "revoked" ? ["zh-TW", "en"] as const : ["zh-TW"] as const;
  for (const locale of locales) {
   const response = await post(req("/api/line/entry", body, false, locale));
   const value = await result(response);
   assert.equal(value.kind, "portal");
   assert.equal(value.config.joinDead, true);
   for (const key of ["company", "orgId", "vendorMatch", "brandV3", "brandV2"]) assert.equal(Object.hasOwn(value.config, key), false, key);
   assertDeadPanel(response, value, company, locale);
  }
  browser = randomProof();
  assert.equal((await post(req("/api/line/entry", body))).status, 404);
 } finally {
  await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, originalName]);
 }
});

// PLT-75 AC1–3. Real transactions, synthetic provider and mail, independent request cookie jars.
function phoneRequest(token: string, retry = false) {
 const request = req("/api/line/flows", { purpose: "invite", inviteToken: token, handoff: "authorize", ...(retry ? { retry: "true" } : {}) }, true);
 request.headers.set("user-agent", "iPhone Mobile Safari");
 return request;
}
async function preparePhone(token: string, retry = false) {
 const response = await handlers.flows(phoneRequest(token, retry));
 const data = await result(response, 201);
 assert.deepEqual(Object.keys(data).sort(), ["expiresIn", "url"]);
 const url = new URL(data.url), params = url.searchParams;
 assert.equal(url.origin + url.pathname, "https://access.line.me/oauth2/v2.1/authorize");
 assert.equal(params.get("redirect_uri"), origin + "/api/line/login/callback");
 assert.equal(params.get("disable_auto_login"), retry ? "true" : null);
 assert.equal(params.has("max_age"), false);
 const state = params.get("state")!, slot = lineHash(state).slice(0, 24);
 const jar = new Map(response.headers.getSetCookie().map(header => {
  assert.match(header, /Secure/);
  if (!header.startsWith(LINE_CSRF_COOKIE)) assert.match(header, /HttpOnly/);
  const [key, value] = header.split(";")[0].split("=");
  return [key, value] as const;
 }));
 const handle = jar.get("condola_line_flow_" + slot)!, verifier = jar.get("condola_line_pkce_" + slot)!;
 assert.ok(handle && verifier && jar.get(LINE_BROWSER_COOKIE + "_" + slot) && jar.get(LINE_CSRF_COOKIE + "_" + slot));
 for (const value of [token, handle, verifier]) assert.ok(!data.url.includes(value));
 assert.equal(params.get("code_challenge"), Buffer.from(lineHash(verifier), "hex").toString("base64url"));
 const row = (await db.query("SELECT * FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(handle)])).rows[0];
 assert.ok(row.oauth_started_at && !row.consumed_at);
 assert.equal(data.expiresIn, 900);
 assert.ok(Math.abs(row.expires_at.getTime() - Date.now() - data.expiresIn * 1000) < 10000);
 assert.equal(row.state_hash, lineHash(state));
 assert.equal(row.nonce_hash, lineHash(params.get("nonce")!));
 assert.equal(row.pkce_hash, lineHash(verifier));
 return { jar, slot, handle, verifier, state, nonce: params.get("nonce")! };
}
function phoneCookies(jar: Map<string, string>) { return Array.from(jar, ([key, value]) => key + "=" + value).join("; "); }
function phoneReturn(p: Awaited<ReturnType<typeof preparePhone>>, params: Record<string, string> = {}) {
 const url = new URL("/api/line/login/callback", origin);
 url.search = new URLSearchParams({ state: p.state, code: "fixture", ...params }).toString();
 // LINE returns a person by opening this address as a page.
 return new Request(url, { headers: { cookie: phoneCookies(p.jar), accept: "text/html" } });
}
for (const existing of [false, true]) test("PLT-75 AC1/2 two simultaneous first loads, either order, verified browser join " + (existing ? "with Email" : "with consent"), async () => {
 if (existing) await db.query("UPDATE contacts SET user_id=$2,email=(SELECT email FROM auth.users WHERE id=$2) WHERE id=$1", [contact, USERS.tenant]);
 const f = await invite();
 const pair = await Promise.all([preparePhone(f.token), preparePhone(f.token)]);
 const jar = new Map([...pair[0].jar, ...pair[1].jar]);
 let exchanges = 0, emailCode = "";
 const local = createLineHandlers({ resolveSecret: resolve, exchangeCode: async input => {
  exchanges++;
  assert.equal(input.redirectUri, origin + "/api/line/login/callback");
  return jwt(pair.find(p => p.verifier === input.verifier)!.nonce);
 }, sendJoinMail: async message => {
  emailCode = message.text.match(/\d{6}/)![0];
  return { ok: true, messageId: "fixture", provider: "cloudflare" };
 } });
 if (existing) pair.reverse();
 for (const p of pair) {
  p.jar = jar;
  await db.query("UPDATE app.b033_line_flows SET expires_at=clock_timestamp()+interval '1 minute' WHERE flow_hash=$1", [lineHash(p.handle)]);
  const response = await local.callback(phoneReturn(p));
  assert.equal(response.status, 303);
  assert.equal(new URL(response.headers.get("location")!, origin).search, "?join=" + p.slot);
  assert.ok(!response.headers.get("location")!.includes(p.handle));
  const refreshed = response.headers.getSetCookie();
  for (const key of [LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, "condola_line_flow"]) {
   const name = key + "_" + p.slot;
   const header = refreshed.find(value => value.startsWith(name + "="))!;
   assert.ok(header.startsWith(name + "=" + jar.get(name) + ";"));
   assert.match(header, /Max-Age=900\b/i);
   assert.equal(header.includes("HttpOnly"), key !== LINE_CSRF_COOKIE);
  }
  assert.ok(!refreshed.some(header => header.startsWith(LINE_BROWSER_COOKIE + "=") || header.startsWith(LINE_CSRF_COOKIE + "=")));
  const renewed = await db.query("SELECT expires_at BETWEEN clock_timestamp()+interval '890 seconds' AND clock_timestamp()+interval '900 seconds' AS live FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)]);
  assert.equal(renewed.rows[0].live, true);
 }
 const p = pair[0];
 // Spec-Change: PLT-75-AC3 — verified replay resumes without re-exchange, admission or renewal, even after PKCE deletion.
 const expiry = async () => (await db.query("SELECT expires_at FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0].expires_at;
 const original = await expiry();
 for (const cleared of [false, true]) {
  if (cleared) jar.delete(phoneCookieNames(p.slot).pkce);
  const replay = await local.callback(phoneReturn(p));
  assert.equal(replay.headers.get("location"), origin + "/liff?join=" + p.slot);
  assert.ok(!replay.headers.getSetCookie().some(value => /Max-Age=[1-9]/i.test(value)));
 }
 const wrong = new Map(jar);
 wrong.set(phoneCookieNames(p.slot).browser, randomProof());
 const mismatch = await local.callback(phoneReturn({ ...p, jar: wrong }));
 assert.equal(new URL(mismatch.headers.get("location")!).pathname, "/accept/line-" + p.slot);
 assert.deepEqual(await expiry(), original);
 assert.equal((await db.query("SELECT attempts FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0].attempts, 1);
 assert.equal(exchanges, 2);
 await unbound(f.id);
 const post = (path: string, fields: Record<string, string>) => new Request(origin + path, { method: "POST",
  headers: { "Content-Type": "application/json", Origin: origin, Cookie: phoneCookies(jar) },
  body: JSON.stringify({ ...fields, csrf: jar.get(LINE_CSRF_COOKIE + "_" + p.slot) }) });
 const entry = await result(await createUnifiedLiffHandlers().POST(post("/api/line/entry", { query: "?join=" + p.slot })));
 assert.equal(entry.config.verified, true);
 assert.ok(entry.config.company);
 assert.equal(entry.config.flow, "line-" + p.slot);
 const submit = (fields: Record<string, string>) => local.accept(post("/api/line/invites/accept", { flow: entry.config.flow, ...fields }));
 if (existing) {
  assert.match(entry.panel, /plt59-line-send/);
  const sent = await result(await submit({ emailAction: "send" }));
  assert.match(sent.panel, /name="emailCode"/);
  assert.ok(emailCode);
 } else {
  assert.match(entry.panel, /name="consent"/);
  assert.match(entry.panel, /name="portalConsent"/);
 }
 const joined = await result(await submit({ consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: await shownTerms(), ...(existing ? { emailCode } : {}) }));
 assert.equal(joined.next, "/t");
 assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [f.id])).rows[0].status, "accepted");
});

for (const reason of ["cancel", "mismatch", "expired", "lost verifier", "lost browser", "lost binding", "nonce"]) test("PLT-75 AC3 " + reason, async () => {
 const f = await invite(), p = await preparePhone(f.token);
 let exchanges = 0;
 const local = createLineHandlers({ resolveSecret: resolve, exchangeCode: async () => { exchanges++; return jwt(randomProof()); } });
 if (reason === "expired") await db.query("UPDATE app.b033_line_flows SET expires_at=now()-interval '1 second' WHERE flow_hash=$1", [lineHash(p.handle)]);
 if (reason === "lost verifier") p.jar.delete("condola_line_pkce_" + p.slot);
 if (reason === "lost browser") p.jar.delete(LINE_BROWSER_COOKIE + "_" + p.slot);
 if (reason === "lost binding") p.jar.clear();
 const before = (await db.query("SELECT expires_at FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0];
 const response = await local.callback(phoneReturn(p, { next: "/other", ...(reason === "cancel" ? { error: "access_denied" } : {}),
  ...(reason === "mismatch" ? { state: randomProof() } : {}) }));
 assert.equal(exchanges, reason === "nonce" ? 1 : 0);
 assert.equal(response.status, 303);
 const url = new URL(response.headers.get("location")!, origin);
 assert.equal(url.origin, origin);
 // Spec-Change: 20-build/specs/B-033.md:25 — an intact attempt returns to its own invitation. PLT-75-AC7: another
 // journey's state never opens the invitation this browser happens to hold.
 assert.equal(url.pathname, reason === "mismatch" ? "/accept/line-return" : "/accept/line-" + p.slot);
 if (reason === "lost binding") assert.equal(url.search, "?line=again");
 else if (reason === "mismatch") assert.equal(url.search, "");
 else assert.equal(url.search, reason === "expired" ? "" : "?line=incomplete");
 assert.ok(!url.href.includes(f.token));
 assert.equal(response.headers.get("referrer-policy"), "no-referrer");
 await unbound(f.id);
 const after = (await db.query("SELECT expires_at,attempts,consumed_at FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0];
 assert.deepEqual(after.expires_at, before.expires_at);
 // Spec-Change: 20-build/specs/B-033.md:25 — one attempt at a time: the earlier one closes when the invitation continues in another window.
 assert.equal(Boolean(after.consumed_at), ["cancel", "lost binding"].includes(reason));
 assert.equal(after.attempts, ["cancel", "mismatch", "expired", "lost binding"].includes(reason) ? 0 : 1);
 if (reason === "cancel") {
  assert.equal((await db.query("SELECT return_seal IS NULL AS cleared FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0].cleared, true);
  const cancelled = await local.callback(phoneReturn({ ...p, jar: new Map() }));
  assert.ok(cancelled.headers.get("location") === origin + "/accept/line-return" && !cancelled.headers.has("set-cookie"));
  const replay = await local.callback(phoneReturn(p));
  assert.equal(new URL(replay.headers.get("location")!, origin).pathname, "/accept/line-" + p.slot);
  assert.equal(exchanges, 0);
  const spent = await db.query("SELECT attempts FROM app.b033_line_limits WHERE key_hash=$1", [lineHash("invite:" + lineHash(f.token))]);
  assert.equal(spent.rows.length, 0);
  const consumed = (await db.query("SELECT expires_at,verified_hash FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0];
  assert.deepEqual(consumed, { expires_at: before.expires_at, verified_hash: null });
 }
 // Spec-Change: 20-build/specs/B-033.md:25 — only an unbound live return issues one recovery cookie.
 if (reason === "lost binding") {
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.ok(cookies[0].startsWith(phoneCookieNames(p.slot).recovery + "=") && /Max-Age=1800/i.test(cookies[0]));
  await preparePhone(f.token);
 } else {
  assert.ok(!response.headers.getSetCookie().some(value => /Max-Age=[1-9]/i.test(value)));
  await preparePhone(f.token, true);
 }
});

test("PLT-75 AC7 two windows opening one return together: one continues", async () => {
 const f = await invite();
 for (let i = 0; i < 4; i++) {
  const p = await preparePhone(f.token);
  let exchanges = 0;
  const local = createLineHandlers({ resolveSecret: resolve, exchangeCode: async () => { exchanges++; return jwt(p.nonce); } });
  const own = () => local.callback(phoneReturn(p)), other = () => local.callback(phoneReturn({ ...p, jar: new Map() }));
  // Either window may be first.
  const started = i % 2 ? [own(), other()] : [other(), own()].reverse();
  const [mine, theirs] = (await Promise.all(started)).map(r => { const url = new URL(r.headers.get("location")!, origin); return url.pathname + url.search; });
  const row = (await db.query("SELECT verified_hash IS NOT NULL AS verified,consumed_at IS NOT NULL AS ended FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0];
  if (theirs.endsWith("?line=again")) {
   assert.notEqual(mine, "/liff?join=" + p.slot);
   assert.deepEqual({ ...row, exchanges }, { verified: false, ended: true, exchanges: 0 });
  } else {
   assert.deepEqual([mine, theirs], ["/liff?join=" + p.slot, "/accept/line-return"]);
   assert.deepEqual({ ...row, exchanges }, { verified: true, ended: false, exchanges: 1 });
  }
 }
 await unbound(f.id);
});

test("PLT-75 AC2 preparing again clears all five older cookies only for this invitation", async () => {
 const other = await preparePhone((await invite()).token);
 const f = await invite(), older = await preparePhone(f.token), newest = await preparePhone(f.token);
 const request = phoneRequest(f.token);
 const jar = new Map([...newest.jar, ...other.jar, ...older.jar]);
 jar.delete(LINE_BROWSER_COOKIE);
 jar.delete(LINE_CSRF_COOKIE);
 request.headers.set("cookie", phoneCookies(jar));
 const response = await handlers.flows(request);
 assert.equal(response.status, 201);
 const removed = response.headers.getSetCookie().filter(value => /Max-Age=0\b/i.test(value)).map(value => value.split("=")[0]);
 assert.deepEqual(removed.sort(), Object.values(phoneCookieNames(older.slot)).sort());
});

test("PLT-75 AC5 flag OFF, foreign origin, CSRF and mixed handoff rate limit", async () => {
 const f = await invite();
 await flag(false);
 assert.equal((await handlers.flows(phoneRequest(f.token))).status, 404);
 await flag(true);
 const foreign = phoneRequest(f.token);
 foreign.headers.set("origin", "https://example.invalid");
 assert.equal((await handlers.flows(foreign)).status, 403);
 const wrong = phoneRequest(f.token);
 wrong.headers.set("cookie", LINE_BROWSER_COOKIE + "=" + browser + "; " + LINE_CSRF_COOKIE + "=" + csrf);
 assert.equal((await handlers.flows(wrong)).status, 403);
 await preparePhone(f.token);
 for (let i = 0; i < 9; i++) assert.equal((await mint(f.token)).status, 201);
 // PLT-75-AC7: LINE's own path stops at 10, a phone may go on to 16 in the same hour. Then both wait.
 const stopped = await mint(f.token);
 assert.equal(stopped.status, 429); assert.deepEqual(await stopped.json(), { error: "line_paused" });
 for (let i = 10; i < 16; i++) assert.equal((await handlers.flows(phoneRequest(f.token))).status, 201);
 const paused = await handlers.flows(phoneRequest(f.token));
 assert.equal(paused.status, 429); assert.deepEqual(await paused.json(), { error: "line_paused" });
 await unbound(f.id);
});

test("PLT-75 AC3/5 no client scope override, wrong browser or rollout change can verify this invitation", async () => {
 const f = await invite();
 const request = phoneRequest(f.token);
 const body = await request.json();
 const override = new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify({ ...body, orgId: ORG2_ID }) });
 assert.equal((await handlers.flows(override)).status, 400);
 const p = await preparePhone(f.token);
 let exchanges = 0;
 const local = createLineHandlers({ resolveSecret: resolve, exchangeCode: async () => { exchanges++; return jwt(p.nonce); } });
 const key = LINE_BROWSER_COOKIE + "_" + p.slot, original = p.jar.get(key)!;
 p.jar.set(key, randomProof());
 const wrong = await local.callback(phoneReturn(p));
 assert.equal(new URL(wrong.headers.get("location")!, origin).pathname, "/accept/line-" + p.slot);
 assert.equal((await db.query("SELECT attempts FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0].attempts, 1);
 p.jar.set(key, original);
 await flag(false);
 const off = await local.callback(phoneReturn(p));
 assert.equal(new URL(off.headers.get("location")!, origin).pathname, "/accept/line-" + p.slot);
 assert.equal(exchanges, 0);
 assert.deepEqual((await db.query("SELECT attempts,verified_hash FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows,
  [{ attempts: 1, verified_hash: null }]);
 await unbound(f.id);
});

test("PLT-75 AC2 late phone verification cannot outlive the invitation", async () => {
 const f = await invite(), p = await preparePhone(f.token);
 await db.query("UPDATE invitations SET expires_at=clock_timestamp()+interval '2 minutes' WHERE id=$1", [f.id]);
 const local = createLineHandlers({ resolveSecret: resolve, exchangeCode: async () => jwt(p.nonce) });
 const response = await local.callback(phoneReturn(p));
 assert.equal(new URL(response.headers.get("location")!, origin).search, "?join=" + p.slot);
 const ttl = Number(response.headers.getSetCookie().find(value => value.startsWith("condola_line_flow_" + p.slot + "="))?.match(/Max-Age=(\d+)/i)?.[1]);
 assert.ok(ttl > 100 && ttl <= 120);
 const row = (await db.query(`SELECT f.expires_at=i.expires_at AS capped FROM app.b033_line_flows f
  JOIN invitations i ON i.id=f.invitation_id WHERE flow_hash=$1`, [lineHash(p.handle)])).rows[0];
 assert.equal(row.capped, true);
});

for (const wrong of ["browser", "pkce"]) test("PLT-75 AC3 cancelled with wrong " + wrong + " spends admission without consuming", async () => {
 const f = await invite(), p = await preparePhone(f.token);
 p.jar.set((wrong === "browser" ? LINE_BROWSER_COOKIE : "condola_line_pkce") + "_" + p.slot, randomProof());
 const response = await handlers.callback(phoneReturn(p, { error: "access_denied" }));
 assert.equal(new URL(response.headers.get("location")!, origin).pathname, "/accept/line-" + p.slot);
 assert.deepEqual((await db.query("SELECT attempts,consumed_at,verified_hash FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows,
  [{ attempts: 1, consumed_at: null, verified_hash: null }]);
 await unbound(f.id);
});

test("PLT-75 AC3 another website opening the callback cannot use up the invitation's attempts", async () => {
 const f = await invite(), p = await preparePhone(f.token);
 let exchanges = 0;
 const local = createLineHandlers({ resolveSecret: resolve, exchangeCode: async () => { exchanges++; return jwt(p.nonce); } });
 for (let i = 0; i < 6; i++) for (const state of ["x", randomProof(), "p75_" + randomProof()]) {
  const forged = await local.callback(phoneReturn(p, { state, ...(i % 2 ? { error: "access_denied" } : {}) }));
  // Spec-Change: 20-build/specs/B-033.md:26 — a guessed state cannot open any invitation.
  assert.equal(new URL(forged.headers.get("location")!, origin).pathname, "/accept/line-return");
  assert.deepEqual(forged.headers.getSetCookie(), []);
 }
 assert.equal((await db.query("SELECT attempts FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0].attempts, 0);
 assert.equal((await db.query("SELECT 1 FROM app.b033_line_limits WHERE key_hash=$1", [lineHash("invite:" + lineHash(f.token))])).rows.length, 0);
 const genuine = await local.callback(phoneReturn(p));
 assert.equal(new URL(genuine.headers.get("location")!, origin).search, "?join=" + p.slot);
 assert.equal(exchanges, 1);
 assert.equal((await db.query("SELECT return_seal IS NULL AS cleared FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(p.handle)])).rows[0].cleared, true);
 assert.ok(genuine.headers.getSetCookie().some(value => value.startsWith(phoneCookieNames(p.slot).recovery + "=")), "the way back is renewed too");
});

test("PLT-74-AC2 an owner's invitation opens in LINE as a tenant's does: one card, the join, and the way home afterwards", async () => {
 const owner = await seedPhoneOwner(db), code = await codeFrom(owner.token), opened = await result(await open(code));
 assert.deepEqual([opened.kind, opened.portal], ["flow", "owner"]);
 // The role is the attempt's own: on the tenant's address there is nothing.
 assert.equal((await createUnifiedLiffHandlers().POST(req("/api/line/entry", { query: "?portal=tenant&flow=" + opened.flow }))).status, 404);
 const card = await result(await createUnifiedLiffHandlers().POST(req("/api/line/entry", { query: "?portal=owner&flow=" + opened.flow })));
 assert.match(card.panel, /plt59-line-new/); assert.match(card.panel, /屋主/);
 const accepted = await handlers.accept(req("/api/line/invites/accept", { flow: opened.flow, consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: await shownTerms() }));
 assert.equal((await result(accepted)).next, "/o/statements");
 assert.deepEqual(await result(await open(code)), { kind: "home", orgId: ORG_ID, portal: "owner" });
});
test("PLT-74-AC5 LINE is turned off for owners while the page is open in LINE: this browser is sent to the company, another one learns nothing", async () => {
 const owner = await seedPhoneOwner(db), opened = await result(await open(await codeFrom(owner.token)));
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"line_owner_portal\":false}'::jsonb WHERE id=$1", [ORG_ID]);
 const page = () => createUnifiedLiffHandlers().POST(req("/api/line/entry", { query: "?portal=owner&flow=" + opened.flow }));
 const mine = await result(await page()), company = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name as string;
 assert.ok(mine.panel.includes(`<p id="line-status" role="status">請聯絡${company}。</p>`), mine.panel);
 assert.doesNotMatch(mine.panel, /<form|<button/);
 browser = randomProof(); csrf = randomProof();
 const other = await page();
 assert.equal(other.status, 404); assert.ok(!(await other.text()).includes(company));
 assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [owner.id])).rows[0].status, "pending");
});
