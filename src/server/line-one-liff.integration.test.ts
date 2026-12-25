/** PLT-34-AC4. Run only against the designated disposable DB after the full migration train.
 * Auth regression companions: b033-line-login-link, b034-tenant-liff, b035-vendor-liff,
 * b036-owner-liff and b101-vendor-line-match integration suites, unchanged assertions.
 */
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, USERS } from "./ids";
import { createSession } from "./auth";
import { providerUserHash } from "./line/webhook";
import { createLineFlow, exchangeLineSession, randomProof } from "./line/login-link";
import { lineHash } from "./line/login-token";
import { resolveBoundLineEntry, resolveLiffEntry, unifiedEntryAdmission } from "./line/entry";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, channel: string, identity: string, contact: string;
const previous = { ...process.env }, secret = "local-only-test-key", pepper = "local-only-pepper", subject = `U${"a".repeat(32)}`;
const proof = { browser: randomProof(), csrf: randomProof() }, meta = { ua: "PLT-34-AC4 fixture", ip: null };
const hash = providerUserHash("local-provider", subject, pepper);
const resolve = async () => ({ secret, identityPepper: pepper, destination: "local-bot" });
function token(sub = subject, age = 0) {
 const now = Math.floor(Date.now() / 1000) - age;
 const content = [{ alg: "HS256" }, { iss: "https://access.line.me", aud: "local-login", sub, iat: now - 1, exp: now + 300 }].map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return `${content}.${createHmac("sha256", secret).update(content).digest("base64url")}`;
}
test.before(async () => {
 clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
 await resetAndSeed(); process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true";
 for (const flag of ["line_platform", "line_tenant_portal", "line_owner_portal", "line_vendor_portal", "line_unified_entry"]) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [flag, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2099-12-31T00:00:00Z" })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, flag]);
 }
 channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
 await db.query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref',line_provider_id='local-provider' WHERE id=$1", [channel]);
 await db.query("SELECT app.b033_liff_configure($1,'legacy-tenant','legacy-vendor','legacy-owner')", [channel]);
 await db.query("SELECT app.b033_liff_configure_unified($1,'1234567890-Shared')", [channel]);
 await db.query("SELECT app.b033_channel_verify($1)", [channel]);
 contact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG_ID, USERS.tenant])).rows[0].id;
 await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
 identity = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id", [channel, hash, USERS.tenant])).rows[0].id;
 await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at)
  VALUES($1,$2,$3,$4,'tenant','linked',now(),now())`, [ORG_ID, contact, channel, identity]);
});
test.after(async () => {
 await db?.end(); await clone?.cleanup();
 for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED"]) {
  if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
 }
});
test("PLT-34-AC4 RLS and service-only gateway path deny direct reads/writes by every API role", async () => {
 assert.equal((await db.query("SELECT relrowsecurity FROM pg_class WHERE oid='app.b033_liff_preferences'::regclass")).rows[0].relrowsecurity, true);
 for (const role of ["anon", "authenticated", "service_role"] as const) {
  await db.query("BEGIN"); await asApiRole(db, role);
  await assert.rejects(db.query("SELECT * FROM app.b033_liff_preferences"), /permission denied/); await db.query("ROLLBACK");
  if (role !== "service_role") {
   await db.query("BEGIN"); await asApiRole(db, role);
   await assert.rejects(db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, hash]), /permission denied/); await db.query("ROLLBACK");
  }
 }
});
test("PLT-34-AC4 ordinary admission writes last-used, does not expose it across LINE identities, and denies wrong portal", async () => {
 const admission = await unifiedEntryAdmission(); assert.ok(admission);
 assert.equal((await resolveBoundLineEntry(admission, token(), undefined, resolve))?.context.persona, "tenant");
 const flow = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "tenant" }, proof, { identityId: identity });
 const result = await exchangeLineSession(flow.flow, proof, token(), resolve, meta, {}); assert.ok("token" in result && result.token);
 assert.deepEqual((await db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, hash])).rows, [{ org_id: ORG_ID, persona: "tenant", show_switch: false }]);
 assert.equal((await db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, "b".repeat(64)])).rowCount, 0);
 // A second real bound identity has its own preference row; it cannot read the first identity's preference.
 const foreignHash = providerUserHash("local-provider", `U${"b".repeat(32)}`, pepper);
 const foreignContact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner", [ORG_ID, USERS.owner])).rows[0].id;
 await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [foreignContact]);
 const foreignIdentity = (await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'owner') RETURNING id", [channel, foreignHash, USERS.owner])).rows[0].id;
 await db.query("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at) VALUES($1,$2,$3,$4,'owner','linked',now(),now())", [ORG_ID, foreignContact, channel, foreignIdentity]);
 assert.equal((await db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, foreignHash])).rowCount, 0);
 const foreignFlow = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "owner" }, proof, { identityId: foreignIdentity });
 const foreignResult = await exchangeLineSession(foreignFlow.flow, proof, token(`U${"b".repeat(32)}`), resolve, meta, {});
 assert.ok("token" in foreignResult && foreignResult.token);
 assert.equal((await db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, foreignHash])).rows[0].persona, "owner");
 assert.equal((await db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, hash])).rows[0].persona, "tenant");
 const wrong = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "owner" }, proof);
 assert.deepEqual(await exchangeLineSession(wrong.flow, proof, token(), resolve, meta, {}), { action: "account_required" });
 const existing = await createSession(USERS.owner, false, meta);
 await assert.rejects(resolveBoundLineEntry(admission, token(), existing, resolve), /account_mismatch/);
});
test("PLT-34-AC4 a link with its company: an old proof is said at the opening, and the company in the address gives no right", async () => {
 const admission = await unifiedEntryAdmission(); assert.ok(admission);
 const open = (persona: "tenant" | "owner" | "vendor", idToken: string, more: { org?: string; next?: string; flow?: string } = {}) =>
  resolveLiffEntry({ selectors: more.flow ? { kind: "flow", portal: persona, flow: more.flow } : { kind: "portal", portal: persona, org: more.org ?? ORG_ID, ...(more.next ? { next: more.next } : {}) }, admission, proof, idToken }, resolve);
 const old = { status: 401, code: "invalid_line_token", unchecked: false };
 for (const persona of ["tenant", "owner"] as const) {
  await assert.rejects(open(persona, token(subject, 3700)), old, persona);
  const begun = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona }, proof);
  await assert.rejects(open(persona, token(subject, 3700), { flow: begun.flow }), old, persona);
  assert.equal((await open(persona, token(), { flow: begun.flow })).kind, "portal");
  // Without a proof the page opens as before and asks LINE itself.
  assert.equal((await open(persona, "")).kind, "portal");
 }
 // A vendor's job link needs no LINE sign-in, so nothing is said about one.
 const job = (idToken: string) => open("vendor", idToken, { next: "/v/" + "a".repeat(43) }).then(r => r.kind as string, e => e.code as string);
 assert.equal(await job(token(subject, 3700)), await job(""));
 // The page opens alike for everybody. Who comes in is decided by the sign-in, for this company and this role.
 const stranger = `U${"c".repeat(32)}`, sessions = async () => (await db.query("SELECT count(*)::int n FROM auth_sessions")).rows[0].n;
 for (const [persona, who, enters] of [["tenant", subject, true], ["tenant", stranger, false], ["owner", stranger, false], ["owner", subject, false]] as const) {
  const mine = await open(persona, token(subject)), theirs = await open(persona, token(who));
  assert.deepEqual(theirs, mine, "the answer names nobody");
  const { flow } = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona }, proof), before = await sessions();
  const result = await exchangeLineSession(flow, proof, token(who), resolve, meta, {});
  if (enters) assert.ok("token" in result && result.token); else assert.deepEqual(result, { action: "account_required" }, `${persona}`);
  assert.equal(await sessions(), before + (enters ? 1 : 0));
 }
 // Another company in the address: neither its page nor a sign-in.
 const other = (await db.query("SELECT id FROM organizations WHERE id<>$1 LIMIT 1", [ORG_ID])).rows[0]?.id ?? "00000000-0000-4000-8000-0000000000aa";
 await assert.rejects(open("tenant", token(), { org: other }));
 await assert.rejects(createLineFlow({ purpose: "login", orgId: other, persona: "tenant" }, proof));
});
test("PLT-34-AC4 preference is discarded after unlink and cannot authorize remember for a foreign identity", async () => {
 await db.query("BEGIN");
 try {
  const flow = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "tenant" }, proof);
  const session = await createSession(USERS.owner, false, meta);
  await assert.rejects(db.query("SELECT app.b033_liff_remember($1,(SELECT id FROM app.b033_line_flows WHERE flow_hash=$2),$3)", [lineHash(session), lineHash(flow.flow), identity]), /not_found/);
 } finally { await db.query("ROLLBACK"); }
 await db.query("BEGIN");
 try {
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE login_identity_id=$1", [identity]);
  assert.equal((await db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, hash])).rowCount, 0);
 } finally { await db.query("ROLLBACK"); }
});
test("PLT-34-AC4 config preserves old IDs, verifies last, and never falls back to legacy ID in unified mode", async () => {
 await db.query("BEGIN");
 try {
  assert.deepEqual((await db.query("SELECT liff_id_tenant,liff_id_vendor,liff_id_owner FROM line_channels WHERE id=$1", [channel])).rows[0], { liff_id_tenant: "legacy-tenant", liff_id_vendor: "legacy-vendor", liff_id_owner: "legacy-owner" });
  await db.query("SELECT app.b033_liff_configure_unified($1,'1234567890-New')", [channel]);
  assert.equal((await db.query("SELECT tenant_config_verified_at FROM line_channels WHERE id=$1", [channel])).rows[0].tenant_config_verified_at, null);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  for (const persona of ["tenant", "owner", "vendor"]) assert.equal((await db.query("SELECT liff_id FROM app.b033_liff_entry_config($1,$2)", [ORG_ID, persona])).rows[0].liff_id, "1234567890-New");
  await db.query("UPDATE line_channels SET liff_id=NULL WHERE id=$1", [channel]); await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  assert.equal((await db.query("SELECT liff_id FROM app.b033_liff_entry_config($1,'tenant')", [ORG_ID])).rows[0].liff_id, null);
 } finally { await db.query("ROLLBACK"); }
 await db.query("BEGIN"); await asApiRole(db, "service_role");
 await assert.rejects(db.query("UPDATE line_channels SET liff_id='1234567890-Direct' WHERE id=$1", [channel]), /gateway|permission denied/); await db.query("ROLLBACK");
});

test("PLT-34-AC4 missing, malformed and expired rollout metadata fail closed without changing portal admission", async () => {
 for (const value of [{ enabled: false, allowed_org_ids: [ORG_ID] }, { enabled: "true", allowed_org_ids: [ORG_ID] }, { enabled: true, allowed_org_ids: "all" },
  { enabled: true, allowed_org_ids: [ORG_ID], expires_at: "bad" }, { enabled: true, allowed_org_ids: [ORG_ID, 1], expires_at: "2099-12-31T00:00:00Z" },
  { enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2020-01-01T00:00:00Z" }]) {
  await db.query("BEGIN");
  try {
   await db.query("UPDATE platform_settings SET value=$1 WHERE key='line_unified_entry'", [JSON.stringify(value)]);
   const row = (await db.query("SELECT app.b033_unified_enabled($1) unified,app.b033_portal_enabled($1,'tenant') portal", [ORG_ID])).rows[0];
   assert.equal(row.unified, false); assert.equal(row.portal, true);
   assert.equal((await db.query("SELECT liff_id,mode FROM app.b033_liff_entry_config($1,'tenant')", [ORG_ID])).rows[0].liff_id, "legacy-tenant");
  } finally { await db.query("ROLLBACK"); }
 }
});

// The setting's own expires_at is the only end date: no date in the function may end LINE entry earlier.
test("PLT-34-AC4 only the setting's expires_at ends the shared LINE entry, also after 2027-01-01", async () => {
 await db.query("BEGIN");
 try {
  await db.query("UPDATE platform_settings SET value=$1 WHERE key='line_unified_entry'", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID], expires_at: "2027-01-31T08:00:00Z" })]);
  const live = (await db.query("SELECT pg_get_functiondef('app.b033_unified_enabled(uuid)'::regprocedure) def")).rows[0].def as string;
  assert.ok(live.includes("clock_timestamp()"));
  // Run the installed function's own text at a chosen moment; the rollback restores the real one.
  const at = async (moment: string) => {
   await db.query(live.replaceAll("clock_timestamp()", `'${moment}'::timestamptz`));
   return (await db.query("SELECT app.b033_unified_enabled($1) unified", [ORG_ID])).rows[0].unified;
  };
  assert.equal(await at("2027-01-15T00:00:00Z"), true, "before the setting's end");
  assert.equal(await at("2027-01-31T08:00:00Z"), false, "at the setting's end");
 } finally { await db.query("ROLLBACK"); }
});

test("PLT-34-AC4 two bound companies: first ordered identity opens sheet, dismissal stays, next login remembers last", async () => {
 const secondOrg = "10000000-0000-4000-8000-000000000003";
 // Spec-Change: review r1 L6 — the server orders same-role companies by name like the SH-SWITCH sheet, so the
 // second company is named to sort after the seed org (its name plus a suffix) and ORG_ID stays the first identity.
 const seedName=(await db.query("SELECT name FROM organizations WHERE id=$1",[ORG_ID])).rows[0].name as string;
 await db.query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,$2,'TW','TWD')", [secondOrg, seedName+'（第二）']);
 assert.ok(seedName.localeCompare(seedName+'（第二）')<0);
 for (const flag of ["line_platform", "line_tenant_portal", "line_unified_entry"]) {
  await db.query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',$2::jsonb) WHERE key=$1", [flag, JSON.stringify([ORG_ID, secondOrg])]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,true) WHERE id=$1", [secondOrg, flag]);
 }
 const secondContact = (await db.query("INSERT INTO contacts(org_id,user_id,display_name,is_tenant) VALUES($1,$2,'PLT-34 tenant',true) RETURNING id", [secondOrg, USERS.tenant])).rows[0].id;
 await db.query("INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at) VALUES($1,$2,$3,$4,'tenant','linked',now(),now())", [secondOrg, secondContact, channel, identity]);
 await db.query("DELETE FROM app.b033_liff_preferences WHERE identity_id=$1", [identity]);
 const admission = await unifiedEntryAdmission(); assert.ok(admission);
 const first = await resolveBoundLineEntry(admission, token(), undefined, resolve);
 assert.equal(first?.context.org_id, ORG_ID); assert.equal(first?.showSwitch, true);
 const firstFlow = await createLineFlow({ purpose: "login", orgId: ORG_ID, persona: "tenant" }, proof, { identityId: identity, showSwitch: true });
 const firstLogin = await exchangeLineSession(firstFlow.flow, proof, token(), resolve, meta, {});
 assert.ok("token" in firstLogin && firstLogin.token);
 assert.equal((await db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, hash])).rows[0].show_switch, true);
 await db.query("SELECT app.b033_liff_dismiss($1)", [lineHash(firstLogin.token)]);
 assert.deepEqual((await db.query("SELECT * FROM app.b033_liff_preference($1,$2)", [channel, hash])).rows, [{ org_id: ORG_ID, persona: "tenant", show_switch: false }]);
 const nextFlow = await createLineFlow({ purpose: "login", orgId: secondOrg, persona: "tenant" }, proof, { identityId: identity });
 const nextLogin = await exchangeLineSession(nextFlow.flow, proof, token(), resolve, meta, { sessionToken: firstLogin.token });
 assert.ok("token" in nextLogin); assert.equal(nextLogin.token, firstLogin.token, "reuse admitted same-user session");
 const next = await resolveBoundLineEntry(admission, token(), firstLogin.token, resolve);
 assert.equal(next?.context.org_id, secondOrg); assert.equal(next?.showSwitch, false);
 await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE org_id=$1 AND login_identity_id=$2", [secondOrg, identity]);
 const stale = await resolveBoundLineEntry(admission, token(), firstLogin.token, resolve);
 assert.equal(stale?.context.org_id, ORG_ID); assert.equal(stale?.showSwitch, false);
});
