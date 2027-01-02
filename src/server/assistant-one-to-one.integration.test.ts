// ASSISTANT: the LINE binding, the tenant's message box and the shared AI budget.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { consentCoversCurrent, effectiveConsent } from "./consent";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { directContext, directEnabled, type DirectContext } from "./line/direct-store";
import { aiSpend } from "./line/helper/ai-spend";
import { resetAndSeed } from "./seed";
import { tenantThreadCreateOn } from "./tenant-thread";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, channel: string, identity: string, lease: string, contact: string;
const hash = "a".repeat(64), key = "assistant_one_to_one", liffId = "1234567890-local";
const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
const setting = (name: string, value: object) => db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [name, JSON.stringify(value)]);
const enable = (over: object = {}) => setting(key, { enabled: true, allowed_org_ids: [ORG_ID], allowed_identity_ids: [identity], ...over });
/** Only while groups of owners are switched on is US$0.10 of the US$1 kept for them. */
const ownerGroups = (enabled: boolean) => setting("owner_group", { enabled });
const flags = (org: string, value: object) => db.query("UPDATE organizations SET feature_flags=feature_flags || $2::jsonb WHERE id=$1", [org, JSON.stringify(value)]);
async function bind(org: string, id: string, persona = "tenant") {
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [id]);
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at)
    VALUES($1,$2,$3,$4,$5,'linked',now(),now())`, [org, id, channel, identity, persona]);
}
const read = async (): Promise<DirectContext | null> => (await one("SELECT app.assistant_one_to_one($1,$2) AS facts", [channel, hash])).facts;
const book = async (purpose: string, nano = 1) => (await one("SELECT app.helper_ai_reserve($1,$2) AS id", [purpose, nano])).id;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  assert.equal(await one("SELECT key FROM platform_settings WHERE key=$1", [key]), undefined);
  const demo = process.env.DEMO_MODE, encryption = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (encryption === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = encryption;
  }
  for (const flag of ["line_platform", "line_unified_entry", "line_tenant_portal", "line_owner_portal"]) {
    await setting(flag, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID], expires_at: "2099-12-31T00:00:00Z" });
    for (const org of [ORG_ID, ORG2_ID]) await flags(org, { [flag]: true });
  }
  channel = (await one("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).id;
  await db.query("SELECT app.b033_liff_configure_unified($1,$2)", [channel, liffId]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  const tenant = await one(`SELECT p.contact_id,p.lease_id FROM lease_parties p JOIN contacts c ON c.id=p.contact_id
    WHERE p.org_id=$1 AND c.user_id=$2 AND c.is_tenant AND p.role='primary'`, [ORG_ID, USERS.tenant]);
  contact = tenant.contact_id; lease = tenant.lease_id;
  identity = (await one("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id", [channel, hash, USERS.tenant])).id;
  await bind(ORG_ID, contact);
  await flags(ORG_ID, { [key]: true });
  await db.query("UPDATE profiles SET locale='en' WHERE id=$1", [USERS.tenant]);
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => { await db.query("BEGIN"); });
test.afterEach(async () => { await db.query("ROLLBACK"); });

test("ASSISTANT off without a setting and only service_role can call either function", async () => {
  assert.equal(await directEnabled(), false); assert.equal(await directContext(channel, hash), null); assert.equal(await aiSpend.reserve("direct", 1), null);
  for (const fn of ["app.assistant_one_to_one(uuid,text)", "app.helper_ai_reserve(text,bigint)"]) {
    for (const role of ["anon", "authenticated", "service_role"])
      assert.equal((await one("SELECT has_function_privilege($1,$2,'EXECUTE') AS ok", [role, fn])).ok, role === "service_role");
    const row = await one("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [fn]);
    assert.equal(row.prosecdef, true); assert.ok(row.proconfig.includes("search_path=pg_catalog, pg_temp"));
  }
  await enable();
  await asApiRole(db, "authenticated");
  assert.equal(await one("SELECT key FROM platform_settings WHERE key=$1", [key]), undefined);
  assert.equal((await one("SELECT key FROM platform_settings WHERE key='line_platform'")).key, "line_platform");
  await db.query("RESET ROLE"); await setting("assistant_form", { enabled: true }); await asApiRole(db, "authenticated");
  assert.equal(await one("SELECT key FROM platform_settings WHERE key='assistant_form'"), undefined, "the form's switch names accounts too");
  await asApiRole(db, "service_role");
  assert.ok(await read()); assert.ok(await book("direct"));
});

test("ASSISTANT a verified binding, a strict switch, the identity and every company are required", async () => {
  for (const missing of [{ enabled: false }, { enabled: "true" }, { enabled: undefined }, { allowed_identity_ids: undefined },
    { allowed_identity_ids: [randomUUID()] }, { allowed_identity_ids: identity }, { allowed_org_ids: undefined }, { allowed_org_ids: [ORG2_ID] }, { allowed_org_ids: ORG_ID }]) {
    await enable(missing); assert.equal(await read(), null);
  }
  await enable(); assert.ok(await read());
  assert.equal((await one("SELECT app.assistant_one_to_one($1,$2) AS facts", [channel, "b".repeat(64)])).facts, null);
  assert.equal((await one("SELECT app.assistant_one_to_one($1,$2) AS facts", [randomUUID(), hash])).facts, null);
  await flags(ORG_ID, { [key]: "true" }); assert.equal(await read(), null);
  await flags(ORG_ID, { [key]: true });
  const other = await one("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG2_ID, USERS.tenant]);
  await bind(ORG2_ID, other.id);
  await enable({ allowed_org_ids: [ORG_ID, ORG2_ID] }); assert.equal(await read(), null, "second company flag absent");
  await flags(ORG2_ID, { [key]: true });
  const both = await read(); assert.equal(both?.companies, 2); assert.equal(both?.allThreads, null); assert.equal(both?.orgId, null);
  await enable(); assert.equal(await read(), null, "second company absent from the list");
  await flags(ORG2_ID, { line_tenant_portal: false });
  assert.equal(await read(), null, "a connected company whose LINE is off still counts");
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE login_identity_id=$1 AND org_id=$2", [identity, ORG2_ID]);
  assert.equal((await read())?.companies, 1);
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE login_identity_id=$1 AND org_id=$2", [identity, ORG_ID]);
  assert.equal(await read(), null);
});

test("ASSISTANT only the latest consent and the facts for the buttons leave the gateway", async () => {
  await enable();
  const facts = await read(); assert.ok(facts);
  assert.deepEqual(facts, { locale: "en", consent: facts.consent, liffId, personas: ["tenant"], companies: 1, allThreads: true,
    orgId: null, threadGlobal: null, threadFlags: null });
  assert.equal(consentCoversCurrent(effectiveConsent(facts, null)), true);
  assert.deepEqual(Object.keys(facts.consent as object).sort(), ["accepted_at", "privacy_version", "source", "terms_version"]);
  await db.query(`INSERT INTO public.consents(user_id,accepted_at,terms_version,privacy_version,source)
    VALUES($1,clock_timestamp(),'2020-01-01','2020-01-01','portal')`, [USERS.tenant]);
  const stale = await read(); assert.ok(stale); assert.equal(consentCoversCurrent(effectiveConsent(stale, null)), false);
  const owner = await one("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Fixture') RETURNING id", [ORG_ID, USERS.tenant]);
  await bind(ORG_ID, owner.id, "owner");
  const mixed = await read(); assert.deepEqual(mixed?.personas, ["owner", "tenant"]); assert.equal(mixed?.allThreads, null);
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
  const only = await read(); assert.deepEqual(only?.personas, ["owner"]); assert.equal(only?.allThreads, null);
});

test("ASSISTANT every running lease needs a conversation or permission to start one", async () => {
  await enable();
  const other = await one(`SELECT p.lease_id FROM lease_parties p JOIN contacts c ON c.id=p.contact_id
    WHERE p.org_id=$1 AND c.user_id IS NULL AND c.is_tenant AND p.role='primary' LIMIT 1`, [ORG_ID]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, other.lease_id, contact]);
  assert.equal((await read())?.allThreads, true);
  await db.query("DELETE FROM message_threads WHERE lease_id=$1 AND kind='lease'", [other.lease_id]);
  const canStart = async () => {
    const facts = await read(); assert.ok(facts); assert.equal(facts.allThreads, false); assert.equal(facts.orgId, ORG_ID);
    return tenantThreadCreateOn(facts.threadGlobal, facts.threadFlags, facts.orgId);
  };
  assert.equal(await canStart(), false);
  await setting("tenant_thread_create", { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  assert.equal(await canStart(), false);
  await flags(ORG_ID, { tenant_thread_create: true }); assert.equal(await canStart(), true);
  assert.ok(!JSON.stringify(await read()).includes(ORG2_ID));
  await setting("tenant_thread_create", { enabled: true, allowed_org_ids: [ORG2_ID] }); assert.equal(await canStart(), false);
  await db.query("UPDATE leases SET start_date=current_date+5 WHERE id=$1", [other.lease_id]);
  assert.equal((await read())?.allThreads, false, "the page lists a lease that hasn't begun too");
  await db.query("UPDATE leases SET status='pending_signature' WHERE id=$1", [other.lease_id]);
  assert.equal((await read())?.allThreads, false, "and one that waits for a signature");
  await db.query("UPDATE leases SET start_date=current_date+5 WHERE id=$1", [lease]);
  assert.equal((await read())?.allThreads, null);
});

test("ASSISTANT a lease in a company that isn't connected here counts, and an archived contact is nobody", async () => {
  await enable(); assert.equal((await read())?.allThreads, true);
  const there = await one("SELECT lease_id FROM lease_parties p JOIN contacts c ON c.id=p.contact_id JOIN leases l ON l.id=p.lease_id WHERE c.org_id=$1 AND c.user_id=$2 AND c.is_tenant AND l.status='active' LIMIT 1", [ORG2_ID, USERS.tenant]);
  assert.ok(there, "the seed has this tenant in both companies");
  await db.query("DELETE FROM message_threads WHERE lease_id=$1", [there.lease_id]);
  const facts = await read(); assert.equal(facts?.companies, 1); assert.equal(facts?.allThreads, null); assert.equal(facts?.orgId, null);
  await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [contact]);
  assert.equal(await read(), null);
});

test("ASSISTANT direct has US$0.20 inside US$1 and needs no group window", async () => {
  await enable({ enabled: false }); assert.equal(await book("direct"), null);
  await enable({ enabled: "true" }); assert.equal(await book("direct"), null);
  await enable(); assert.equal(await book("group"), null); assert.equal(await book("check"), null);
  const first = await book("direct", 200_000_000); assert.ok(first);
  assert.equal(await book("direct"), null);
  await db.query("SELECT app.helper_ai_settle($1,1000,0,1,'ok')", [first]);
  assert.ok(await book("direct", 199_900_000)); assert.equal(await book("direct"), null);
  await flags(ORG_ID, { helper_group_test: true });
  await db.query(`INSERT INTO app.helper_group_setups(org_id,lease_id,line_channel_id,line_identity_id,phrase_hash,expires_at)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day')`, [ORG_ID, lease, channel, identity, "b".repeat(64)]);
  assert.equal(await book("group"), null);
  assert.ok(await book("check", 300_000_000)); assert.equal(await book("check"), null);
  await db.query("UPDATE app.helper_group_setups SET used_at=now(),group_hash=$1", ["c".repeat(64)]);
  await ownerGroups(true);
  assert.ok(await book("group", 400_000_000)); assert.equal(await book("group"), null, "US$0.10 of the US$1 is for the owners' groups");
  await db.query("SELECT app.helper_ai_settle($1,0,0,1,'ok')", [first]);
  assert.equal(await book("direct"), null);
  await ownerGroups(false);
  assert.ok(await book("group", 100_000_000), "switched off: the others have all of the US$1"); assert.equal(await book("group"), null);
});

test("ASSISTANT the report form doesn't need the switch of the one-to-one answers", async () => {
  await db.query("INSERT INTO platform_settings(key,value) VALUES('assistant_form','{\"enabled\":true}') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  assert.ok(await book("form")); assert.equal(await book("direct"), null);
});

test("ASSISTANT the report form has its own switch and its own US$0.20", async () => {
  await enable(); assert.equal(await book("form"), null, "the other switch doesn't open it");
  await setting("assistant_form", { enabled: "true" }); assert.equal(await book("form"), null);
  await setting("assistant_form", { enabled: true }); assert.ok(await book("form", 200_000_000)); assert.equal(await book("form"), null);
  assert.ok(await book("direct"), "one doesn't take the other's share");
});

test("ASSISTANT group spend also limits a first direct call", async () => {
  await enable();
  await db.query("INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES('group',899999999)");
  await ownerGroups(true); assert.equal(await book("direct", 2), null); assert.ok(await book("direct")); assert.equal(await book("direct"), null);
  await ownerGroups(false); assert.ok(await book("direct", 100_000_000), "switched off: the others have all of the US$1"); assert.equal(await book("direct"), null);
});
