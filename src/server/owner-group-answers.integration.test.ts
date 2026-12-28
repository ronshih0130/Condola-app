// PLT-60 (20261231235990): what the helper may say in a LINE group of owners. The real functions, as the server's role; every name and id is made up.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { syntheticOwner } from "./b062-owner-payments.test.fixture";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { OWNER_GROUP_NOTICE_VERSION, ownerGroupStore } from "./line/owner-group/store";
import { providerUserHash } from "./line/webhook";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20261231235990_owner_group_answers", POLICY = "test-policy-names-groups-and-ai";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, channel: string, today: string;
const q = async <T extends object = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const one = async <T = string>(sql: string, values: unknown[] = []) => Object.values((await q(sql, values))[0])[0] as T;
const hex = () => randomBytes(32).toString("hex");
async function as<T>(role: "service_role" | "anon" | "authenticated", sql: string, values: unknown[] = []): Promise<T> {
  const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try { await c.query("BEGIN"); await asApiRole(c, role); const value = (await c.query(sql, values)).rows[0]?.v as T; await c.query("COMMIT"); return value; } finally { await c.end(); }
}

type Person = { contact: string; user: string; line: string };
const home = (org = ORG_ID) => one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [org, `Synthetic ${randomUUID()}`]);
const owns = (contact: string, property: string, org = ORG_ID) => q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from) VALUES($1,$2,$3,false,$4::date-400)", [org, property, contact, today]);
async function connect(contact: string, user: string, persona: string, org = ORG_ID) {
  const line = providerUserHash("provider-demo", `U${randomBytes(16).toString("hex")}`, "local-test-pepper");
  const identity = await one("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,$4) RETURNING id::text", [channel, line, user, persona]);
  await q(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,identity_verified_at,persona) VALUES($1,$2,$3,'linked',now(),$4,now(),$5)`, [org, contact, channel, identity, persona]);
  return line;
}
const accept = (user: string, policy = POLICY) => q("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source,recorded_at) VALUES($1,clock_timestamp(),'terms',$2,'reconsent',clock_timestamp())", [user, policy]);
async function owner({ org = ORG_ID, accepted = true }: { org?: string; accepted?: boolean } = {}): Promise<Person> {
  const made = await syntheticOwner(db, org), user = made.session.userId; await owns(made.contact, await home(org), org);
  if (accepted) await accept(user);
  return { contact: made.contact, user, line: await connect(made.contact, user, "owner", org) };
}
/** A group that is started and told. How it gets there is tested in owner-groups.integration.test.ts. */
async function group() {
  const hash = hex(), id = await one(`INSERT INTO app.owner_groups(org_id,line_channel_id,group_hash,token_hash,joined_at,shown_name,started_at,told_version,told_at)
    VALUES($1,$2,$3,$4,now()-interval '2 hours','Synthetic',now()-interval '1 hour',$5,now()-interval '1 hour') RETURNING id::text`, [ORG_ID, channel, hash, hex(), OWNER_GROUP_NOTICE_VERSION]);
  return { id, hash };
}
type Said = { id: string; orgId: string; month: string | null } | null;
type Group = Awaited<ReturnType<typeof group>>;
const ask = (g: Group, line: string, question = "report", month: string | null = null, policies = [POLICY]) =>
  as<Said>("service_role", "SELECT app.owner_group_answer($1,$2,$3,now(),$4,$5,$6,$7) v", [channel, g.hash, line, OWNER_GROUP_NOTICE_VERSION, policies, question, month && `${month}-01`]);
const holds = (g: Group, answer: string, line: string) => as<boolean>("service_role", "SELECT app.owner_group_answer_holds($1,$2,$3,$4,now(),$5,$6) v", [answer, channel, g.hash, line, OWNER_GROUP_NOTICE_VERSION, [POLICY]]);
const answered = (answer: string) => as("service_role", "SELECT app.owner_group_answered($1) v", [answer]);
/** YYYY-MM, n months from this one. */
const month = (n: number) => { const at = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 + n, 1)); return at.toISOString().slice(0, 7); };
test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  for (const key of ["line_platform", "owner_group", "vendor_account"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($1::text,true) WHERE id=ANY($2::uuid[])", [key, [ORG_ID, ORG2_ID]]);
  }
  channel = await one("SELECT id::text FROM line_channels WHERE mode='platform_default' AND is_active");
  await q("UPDATE line_channels SET liff_id_tenant='local-tenant' WHERE id=$1", [channel]); await q("SELECT app.b033_channel_verify($1)", [channel]);
  today = await one("SELECT (now() AT TIME ZONE timezone)::date::text FROM organizations WHERE id=$1", [ORG_ID]);
});
test.after(async () => { await db?.end(); try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

test("PLT-60 an answer names the company and, for a report, a month; it is the same for every owner and says no state", async () => {
  const a = await owner(), b = await owner(), g = await group(), clear = () => q("DELETE FROM app.owner_group_answers");
  for (const person of [a, b]) { await clear(); const got = (await ask(g, person.line))!; assert.deepEqual([Object.keys(got).sort(), got.orgId, got.month], [["id", "month", "orgId"], ORG_ID, month(-1)], "without a month: the last full one"); }
  for (const when of [month(-12), month(-2), month(0), month(1)]) { await clear(); assert.equal((await ask(g, a.line, "report", when))!.month, when); }
  for (const question of ["paid", "repair"]) { await clear(); assert.equal((await ask(g, a.line, question, month(-2)))!.month, null, question); }
});
test("PLT-60 another company's owner, a former owner, a tenant, a vendor and somebody without the consent get silence, and nothing is counted", async () => {
  const a = await owner(), g = await group(), without = await owner({ accepted: false }), abroad = await owner({ org: ORG2_ID }), former = await owner();
  await q("UPDATE property_owners SET effective_to=$2::date WHERE owner_contact_id=$1", [former.contact, today]);
  const tenant = await syntheticOwner(db); await q("UPDATE contacts SET is_owner=false,is_tenant=true WHERE id=$1", [tenant.contact]); await accept(tenant.session.userId);
  const vendorUser = randomUUID(); await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [vendorUser, `${vendorUser}@example.invalid`]); await q("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT DO NOTHING", [vendorUser]);
  const vendor = await one("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade,locale) VALUES($1,true,'Synthetic vendor','+886900000095','plumbing','zh-TW') RETURNING id::text", [ORG_ID]);
  const invite = await one("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id::text", [ORG_ID, vendor, vendorUser, hex(), USERS.admin]);
  await q("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, vendor, vendorUser, invite]); await accept(vendorUser);
  const kept = () => one<number>("SELECT (SELECT count(*) FROM app.owner_group_answers)::int+(SELECT count(*) FROM app.owner_group_days)::int"), before = await kept();
  for (const [who, line] of [["abroad", abroad.line], ["former", former.line], ["without", without.line], ["tenant", await connect(tenant.contact, tenant.session.userId, "tenant")], ["vendor", await connect(vendor, vendorUser, "vendor")]]) assert.equal(await ask(g, line), null, who);
  await accept(without.user, "another-policy"); assert.equal(await ask(g, without.line), null); assert.equal(await kept(), before);
  await accept(without.user); assert.ok(await ask(g, without.line), "agreed now"); assert.ok(await ask(g, a.line, "paid"), "the others being there changes nothing");
  // The app's own calls: no policy names groups yet, so nobody is read, whoever asks.
  assert.equal(await ownerGroupStore.answer(channel, g.hash, a.line, new Date(), "report", null), null); assert.equal((await ownerGroupStore.heard(channel, g.hash, a.line, new Date()))!.do, "unread");
});
test("PLT-60 what changed between question and answer stops the reply", async () => {
  const when = month(-2), changes: [string, (a: Person, g: Group) => Promise<unknown>][] = [
    ["their last home was sold", a => q("UPDATE property_owners SET effective_to=$2::date WHERE owner_contact_id=$1", [a.contact, today])], ["another policy", a => accept(a.user, "another-policy")],
    ["ended", (_a, g) => q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL WHERE id=$1", [g.id])], ["disconnected", a => q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [a.contact])],
    ["somebody joined", (_a, g) => as("service_role", "SELECT app.owner_group_joined($1,$2) v", [channel, g.hash])],
  ];
  for (const [name, change] of changes) {
    const a = await owner(), g = await group(), got = await ask(g, a.line, "report", when);
    assert.equal(await holds(g, got!.id, a.line), true); await change(a, g); assert.equal(await holds(g, got!.id, a.line), false, name);
  }
  const a = await owner(), g = await group(), other = await group(), got = await ask(g, a.line, "report", when);
  assert.equal(await holds(other, got!.id, a.line), false, "another group's answer"); assert.equal(await holds(g, randomUUID(), a.line), false);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":false}'::jsonb WHERE id=$1`, [ORG_ID]); try { assert.equal(await holds(g, got!.id, a.line), false); } finally { await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
  assert.equal(await holds(g, got!.id, a.line), true); await answered(got!.id); assert.equal(await holds(g, got!.id, a.line), false, "sent once");
});
test("PLT-60 the same question isn't answered twice in ten minutes, and a month nobody can mean gets the button alone", async () => {
  const a = await owner(), g = await group(), when = month(-1), first = await ask(g, a.line); assert.equal(await ask(g, a.line, "report", when), null, "on its way"); assert.ok(await ask(g, a.line, "report", month(-2)));
  await q("UPDATE app.owner_group_answers SET created_at=created_at-interval '2 minutes'"); const again = await ask(g, a.line); assert.ok(again, "LINE never took the first one"); await answered(again!.id); await answered(first!.id);
  await q("UPDATE app.owner_group_answers SET created_at=created_at-interval '2 minutes'"); assert.equal(await ask(g, a.line), null); await q("UPDATE app.owner_group_answers SET accepted_at=accepted_at-interval '11 minutes'"); assert.ok(await ask(g, a.line));
  for (const far of [month(-13), month(2), "2020-01"]) { await q("DELETE FROM app.owner_group_answers"); assert.equal(await ask(g, a.line, "report", far).then(got => got!.month), null, far); }
  for (const question of ["rents", "costs", "none", ""]) assert.equal(await ask(g, a.line, question), null, question);
  assert.deepEqual(Object.keys((await q("SELECT * FROM app.owner_group_answers"))[0]).sort(), ["accepted_at", "created_at", "group_id", "id", "month", "question"], "no text and no person");
});
test("PLT-60 a call by @ gets one fixed reply an hour in a group, whoever calls, never before the notice, and as one of the day's 30", async () => {
  const a = await owner(), g = await group(), call = (at: Group, line: string | null, when = new Date()) => as<string | null>("service_role", "SELECT app.owner_group_called($1,$2,$3,$4,$5,$6) v", [channel, at.hash, line, when, OWNER_GROUP_NOTICE_VERSION, [POLICY]]);
  const holdsFor = (at: Group, answer: string, line: string | null) => as<boolean>("service_role", "SELECT app.owner_group_answer_holds($1,$2,$3,$4,now(),$5,$6) v", [answer, channel, at.hash, line, OWNER_GROUP_NOTICE_VERSION, [POLICY]]), back = (minutes: number) => q("UPDATE app.owner_group_answers SET created_at=created_at-make_interval(mins=>$2),accepted_at=accepted_at-make_interval(mins=>$2) WHERE group_id=$1", [g.id, minutes]);
  const first = (await call(g, null))!; assert.ok(first, "LINE didn't say who"); assert.equal(await call(g, hex()), null, "on its way"); assert.equal(await holdsFor(g, first, null), true); assert.equal(await holdsFor(await group(), first, null), false, "another group's");
  await back(2); assert.equal(await call(g, a.line), null, "LINE may have shown the first one without our hearing so"); await answered(first); assert.equal(await holdsFor(g, first, null), false, "sent once");
  await back(57); assert.equal(await call(g, hex()), null, "within the hour"); await back(2); const third = (await call(g, a.line))!; assert.ok(third, "an owner whose question has no answer reads the same"); assert.deepEqual(await q("SELECT answer_count n FROM app.owner_group_days WHERE group_id=$1", [g.id]), [{ n: 2 }]);
  const both = await group(); assert.equal((await Promise.all([call(both, hex()), call(both, hex()), call(both, null)])).filter(Boolean).length, 1, "at the same moment");
  assert.deepEqual(await q("SELECT question,month FROM app.owner_group_answers WHERE id=$1", [third]), [{ question: "called", month: null }], "no text and no person"); assert.ok(await ask(g, a.line), "a question is answered all the same"); assert.equal(await ask(g, a.line, "called"), null, "not a question");
  const waits = await group(); await q("UPDATE app.owner_groups SET told_version=NULL,told_at=NULL WHERE id=$1", [waits.id]); assert.equal(await call(waits, null), null, "the notice comes first"); await q("UPDATE app.owner_groups SET told_version=$2,told_at=now() WHERE id=$1", [waits.id, OWNER_GROUP_NOTICE_VERSION]); assert.equal(await call(waits, null, new Date(Date.now() + 1000)), null, "two seconds after it"); assert.ok(await call(waits, null, new Date(Date.now() + 5000)));
  assert.equal(await call({ id: "", hash: hex() }, null), null, "not a group of owners"); const full = await group(); await q("INSERT INTO app.owner_group_days(group_id,day,answer_count) VALUES($1,$2,30)", [full.id, today]); assert.equal(await call(full, null), null, "the day is full");
  await as("service_role", "SELECT app.owner_group_joined($1,$2) v", [channel, g.hash]); assert.equal(await holdsFor(g, third, null), false, "somebody joined in between"); await q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL WHERE id=$1", [waits.id]); assert.equal(await call(waits, null, new Date(Date.now() + 5000)), null, "stopped");
});
test("PLT-60 150 messages and 30 answers a day, and two at once can't both take the last place", async () => {
  const a = await owner(), g = await group(), read = () => as<boolean>("service_role", "SELECT app.owner_group_read($1) v", [g.id]), day = async () => (await q("SELECT read_count r,answer_count a FROM app.owner_group_days WHERE group_id=$1", [g.id]))[0];
  assert.deepEqual((await Promise.all([read(), read(), read()])), [true, true, true]); assert.deepEqual(await day(), { r: 3, a: 0 });
  await q("UPDATE app.owner_group_days SET read_count=149,answer_count=29 WHERE group_id=$1", [g.id]);
  assert.deepEqual((await Promise.all([read(), read()])).sort(), [false, true]); assert.equal(await read(), false);
  assert.equal((await Promise.all([ask(g, a.line, "paid"), ask(g, a.line, "repair")])).filter(Boolean).length, 1); assert.deepEqual(await day(), { r: 150, a: 30 }); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_answers WHERE group_id=$1", [g.id]), 1);
  const next = await group(); assert.equal(await as("service_role", "SELECT app.owner_group_read($1) v", [next.id]), true, "each group has its own"); await q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL WHERE id=$1", [next.id]); assert.equal(await as("service_role", "SELECT app.owner_group_read($1) v", [next.id]), false, "stopped since it was heard");
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":false}'::jsonb WHERE id=$1`, [ORG_ID]); try { await q("DELETE FROM app.owner_group_days"); assert.equal(await read(), false, "switched off since"); } finally { await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
  assert.equal(await as("service_role", "SELECT app.owner_group_read($1) v", [randomUUID()]), false);
});
test("PLT-60 the last place of the day and the last of the money: the second one waits for the first, and gets nothing", async () => {
  const g = await group(); await q("INSERT INTO app.owner_group_days(group_id,day,read_count) SELECT $1,(now() AT TIME ZONE timezone)::date,149 FROM organizations WHERE id=$2", [g.id, ORG_ID]);
  await q("DELETE FROM app.helper_ai_calls"); await q("INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES('owner_group',99999000)");
  try {
    for (const [sql, values, none] of [["SELECT app.owner_group_read($1) v", [g.id], false], ["SELECT app.helper_ai_reserve('owner_group',$1) v", [1000], null]] as const) {
      const [x, y] = [0, 1].map(() => new Client({ connectionString: process.env.DATABASE_URL }));
      try {
        for (const c of [x, y]) { await c.connect(); await c.query("BEGIN"); await asApiRole(c, "service_role"); }
        const pid = (await y.query("SELECT pg_backend_pid() v")).rows[0].v; assert.ok((await x.query(sql, [...values])).rows[0].v, sql);
        const second = y.query(sql, [...values]).then(done => done.rows[0].v, (error: Error) => error.message);
        let waits = false; for (let n = 0; n < 100 && !waits; n++) { waits = await one<boolean>("SELECT cardinality(pg_blocking_pids($1))>0", [pid]); if (!waits) await new Promise(next => setTimeout(next, 20)); }
        assert.equal(waits, true, sql); await x.query("COMMIT"); assert.equal(await second, none, sql); await y.query("COMMIT");
      } finally { await x.end(); await y.end(); }
    }
    assert.deepEqual(await q("SELECT read_count r FROM app.owner_group_days WHERE group_id=$1", [g.id]), [{ r: 150 }]); assert.equal(await one("SELECT sum(reserved_nano)::text FROM app.helper_ai_calls"), "100000000");
  } finally { await q("DELETE FROM app.helper_ai_calls"); }
});
test("PLT-60 the owners' groups can't use up what the others need, nor the other way round", async () => {
  const book = (purpose: string, nano: number) => as<string | null>("service_role", "SELECT app.helper_ai_reserve($1,$2) v", [purpose, nano]), spent = (purpose: string, nano: number) => q("INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES($1,$2)", [purpose, nano]);
  await q("INSERT INTO platform_settings(key,value) VALUES('assistant_one_to_one','{\"enabled\":true}')"); await q("DELETE FROM app.helper_ai_calls"); await group();
  try {
    await spent("owner_group", 99_999_000); assert.ok(await book("owner_group", 1_000)); assert.equal(await book("owner_group", 1), null, "its own US$0.10"); assert.ok(await book("direct", 199_000_000), "the others don't notice");
    await q("DELETE FROM app.helper_ai_calls"); await spent("group", 899_999_000); assert.ok(await book("direct", 1_000)); assert.equal(await book("direct", 1), null, "US$0.90 for all others"); assert.ok(await book("owner_group", 100_000_000), "still all there");
    await q("DELETE FROM app.helper_ai_calls WHERE purpose<>'group'"); await q("UPDATE platform_settings SET value=value||'{\"enabled\":false}' WHERE key='owner_group'"); try { assert.ok(await book("direct", 100_000_000), "switched off: the others have all of it, as before"); assert.equal(await book("direct", 1_001), null); } finally { await q("UPDATE platform_settings SET value=value||'{\"enabled\":true}' WHERE key='owner_group'"); }
    await q("DELETE FROM app.helper_ai_calls"); await q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff',shown_name=NULL WHERE ended_at IS NULL"); assert.equal(await book("owner_group", 1), null, "no group, no call");
  } finally { await q("DELETE FROM platform_settings WHERE key='assistant_one_to_one'"); await q("DELETE FROM app.helper_ai_calls"); }
});
test("PLT-60 only the server may ask, and answers go after 90 days", async () => {
  const a = await owner(), g = await group(), got = await ask(g, a.line), h = "0".repeat(64);
  for (const call of [`owner_group_read('${g.id}')`, `owner_group_answer('${channel}','${h}','${h}',now(),'v','{}','report',NULL)`, `owner_group_answer_holds('${got!.id}','${channel}','${h}','${h}',now(),'v','{}')`, `owner_group_answered('${got!.id}')`, `owner_group_called('${channel}','${h}','${h}',now(),'v','{}')`])
    for (const role of ["anon", "authenticated"] as const) await assert.rejects(as(role, `SELECT app.${call} v`), { code: "42501" }, `${role} ${call}`);
  for (const table of ["owner_group_answers", "owner_group_days"]) for (const role of ["anon", "authenticated", "service_role"]) assert.equal(await one<boolean>("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')", [role, `app.${table}`]), false, `${role} ${table}`);
  // Asked of the catalog too: a refused call alone could have another reason.
  const rights = await q<{ name: string; anon: boolean; staff: boolean; server: boolean }>(`SELECT proname::text name,has_function_privilege('anon',oid,'EXECUTE') anon,has_function_privilege('authenticated',oid,'EXECUTE') staff,has_function_privilege('service_role',oid,'EXECUTE') server
    FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname ~ '^owner_group_(read|answer|answer_holds|answered|called)$' ORDER BY 1`);
  assert.equal(rights.length, 5); assert.deepEqual(rights.filter(row => row.anon || row.staff), []); assert.deepEqual(rights.filter(row => row.server).map(row => row.name).sort(), ["owner_group_answer", "owner_group_answer_holds", "owner_group_answered", "owner_group_called", "owner_group_read"]);
  await q("UPDATE app.owner_group_answers SET created_at=now()-interval '89 days' WHERE id=$1", [got!.id]); await q("INSERT INTO app.owner_group_days(group_id,day,read_count) VALUES($1,current_date-91,1),($1,current_date-89,1)", [g.id]);
  await as("service_role", "SELECT app.owner_group_purge() v"); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_answers WHERE id=$1", [got!.id]), 1); assert.deepEqual(await q("SELECT current_date-day AS age FROM app.owner_group_days WHERE group_id=$1 AND day<current_date-2", [g.id]), [{ age: 89 }]);
  await q("UPDATE app.owner_group_answers SET created_at=now()-interval '91 days' WHERE id=$1", [got!.id]); await as("service_role", "SELECT app.owner_group_purge() v"); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_answers WHERE id=$1", [got!.id]), 0);
});
test("PLT-60 the undo takes the answers away, keeps what was spent, and the migration can come back", async () => {
  const body = () => one("SELECT string_agg(md5(prosrc),',' ORDER BY proname) FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname IN ('helper_ai_reserve','owner_group_purge')"), now = await body();
  await q("INSERT INTO app.helper_ai_calls(purpose,reserved_nano) VALUES('owner_group',5)"); await db.query(readFileSync(`scripts/rollback/${NAME}.sql`, "utf8"));
  assert.equal(await one("SELECT to_regclass('app.owner_group_answers')::text"), null); assert.equal(await one<number>("SELECT count(*)::int FROM app.helper_ai_calls WHERE purpose='owner_group'"), 1); assert.notEqual(await body(), now);
  await assert.rejects(as("service_role", "SELECT app.helper_ai_reserve('owner_group',1) v"), { code: "22023" });
  await db.query(readFileSync(`supabase/migrations/${NAME}.sql`, "utf8")); assert.equal(await body(), now);
});
