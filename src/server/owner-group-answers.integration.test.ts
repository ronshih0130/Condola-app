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
import { loadOwnerReport } from "./owner-report-v3";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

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

type Person = { contact: string; user: string; session: Session; line: string; home: string };
const home = (org = ORG_ID) => one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [org, `Synthetic ${randomUUID()}`]);
const owns = (contact: string, property: string, org = ORG_ID) => q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from) VALUES($1,$2,$3,false,$4::date-400)", [org, property, contact, today]);
async function connect(contact: string, user: string, persona: string, org = ORG_ID) {
  const line = providerUserHash("provider-demo", `U${randomBytes(16).toString("hex")}`, "local-test-pepper");
  const identity = await one("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,$4) RETURNING id::text", [channel, line, user, persona]);
  await q(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,identity_verified_at,persona) VALUES($1,$2,$3,'linked',now(),$4,now(),$5)`, [org, contact, channel, identity, persona]);
  return line;
}
const accept = (user: string, policy = POLICY) => q("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source,recorded_at) VALUES($1,clock_timestamp(),'terms',$2,'reconsent',clock_timestamp())", [user, policy]);
async function owner({ property, org = ORG_ID, accepted = true }: { property?: string; org?: string; accepted?: boolean } = {}): Promise<Person> {
  const made = await syntheticOwner(db, org), user = made.session.userId, mine = property ?? await home(org); await owns(made.contact, mine, org);
  if (accepted) await accept(user);
  return { contact: made.contact, user, session: made.session, home: mine, line: await connect(made.contact, user, "owner", org) };
}
/** A group that is tied, confirmed and told. How it gets there is tested in owner-groups.integration.test.ts. */
async function group(...people: { contact: string }[]) {
  const hash = hex(), id = await one(`INSERT INTO app.owner_groups(org_id,line_channel_id,code_hash,code_expires_at,group_hash,tied_at,confirmed_at,told_version,told_at)
    VALUES($1,$2,$3,now(),$4,now()-interval '2 hours',now()-interval '1 hour',$5,now()-interval '1 hour') RETURNING id::text`, [ORG_ID, channel, hex(), hash, OWNER_GROUP_NOTICE_VERSION]);
  for (const person of people) await q("INSERT INTO app.owner_group_owners(group_id,org_id,contact_id) VALUES($1,$2,$3)", [id, ORG_ID, person.contact]);
  return { id, hash };
}
type Said = { id: string; orgId: string; said: string; month: string | null } | null;
type Group = Awaited<ReturnType<typeof group>>;
const ask = (g: Group, line: string, question = "report", month: string | null = null, policies = [POLICY]) =>
  as<Said>("service_role", "SELECT app.owner_group_answer($1,$2,$3,now(),$4,$5,$6,$7) v", [channel, g.hash, line, OWNER_GROUP_NOTICE_VERSION, policies, question, month && `${month}-01`]);
const holds = (g: Group, answer: string, line: string) => as<boolean>("service_role", "SELECT app.owner_group_answer_holds($1,$2,$3,$4,now(),$5,$6) v", [answer, channel, g.hash, line, OWNER_GROUP_NOTICE_VERSION, [POLICY]]);
const answered = (answer: string) => as("service_role", "SELECT app.owner_group_answered($1) v", [answer]);
const say = async (g: Group, person: Person, month: string | null = null) => (await ask(g, person.line, "report", month))?.said;
/** YYYY-MM, n months from this one. */
const month = (n: number) => { const at = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 + n, 1)); return at.toISOString().slice(0, 7); };
async function report(contact: string, when: string, homes: string[], status = "issued", currency = "TWD") {
  const id = await one(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) SELECT $1,$2,$3,$4::date,($4::date+interval '1 month')::date-1,$5::statement_status,CASE WHEN $5='issued' THEN now() END RETURNING id::text`, [ORG_ID, contact, currency, `${when}-01`, status]);
  for (const property of homes) await q("INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor) VALUES($1,$2,$3,'adjustment','Synthetic',0)", [ORG_ID, id, property]);
  return id;
}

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

test("PLT-60 \"ready\" is said exactly when the owner's page shows the month, report by report", async () => {
  const a = await owner(), other = await owner(), g = await group(a);
  const issued = await report(a.contact, month(-2), [a.home]); await report(a.contact, month(-3), [a.home, other.home]); await report(a.contact, month(-4), [a.home], "draft"); await report(a.contact, month(-5), [a.home], "void");
  await report(a.contact, month(-6), [a.home]); await report(a.contact, month(-6), [a.home], "draft", "USD"); await report(a.contact, month(-7), []); await report(other.contact, month(-8), [other.home]);
  const right: Record<number, string> = { "-2": "ready", "-7": "ready" };
  for (let n = -12; n <= 1; n++) {
    const when = month(n), page = await loadOwnerReport(a.session, when), shown = page.month === when && page.reports.length > 0 && page.reports.every(one => !("unavailable" in one && one.unavailable));
    const said = await say(g, a, when); assert.equal(said, right[n] ?? "button", when);
    // One currency is there and the other isn't issued yet: the page shows the first, and the helper doesn't say that all is ready.
    if (n !== -6) assert.equal(said === "ready", shown, when); else assert.equal(shown, true);
  }
  // A home that isn't theirs any more takes the report away, on the page and here.
  await q("DELETE FROM app.owner_group_answers"); await q("UPDATE property_owners SET effective_to=$2::date WHERE owner_contact_id=$1", [a.contact, today]); await owns(a.contact, await home());
  assert.equal(await say(g, a, month(-2)), "button"); const gone = await loadOwnerReport(a.session, month(-2)).catch(() => null);
  assert.deepEqual((gone?.reports ?? []).filter(one => one.id === issued && !("unavailable" in one && one.unavailable)), [], "this very report");
});
test("PLT-60 a corrected report counts by its newest version, as on the page", async () => {
  const a = await owner(), other = await owner(), g = await group(a), zero = { opening_minor: "0", company_rent_minor: "0", direct_rent_minor: "0", other_income_minor: "0", management_fee_minor: "0", expenses_minor: "0", payouts_minor: "0", closing_minor: "0", prepay_draws_minor: "0", schema: "b014-v1", fingerprint: "synthetic" };
  // Through the database's own checks. Without homes: a version from before details were kept, so the check that asks for them is off for it.
  const corrected = async (when: string, first: string[], homes: string[] | null) => {
    const id = await report(a.contact, when, first), [period] = await q("SELECT period_start::text s,period_end::text e FROM owner_statements WHERE id=$1", [id]), snapshot = { ...zero, statement_id: id, currency: "TWD", period_start: period.s, period_end: period.e };
    const old = (on: string) => homes ? null : q(`ALTER TABLE app.b014_statement_versions ${on} TRIGGER statement_version_requires_detail`);
    await old("DISABLE"); await q("BEGIN");
    try {
      const version = await one("INSERT INTO app.b014_statement_versions(org_id,statement_id,version_no,request_id,reason,actor_user_id,snapshot,closing_minor,fingerprint) VALUES($1,$2,2,$3,'Synthetic',$4,$5,0,'synthetic') RETURNING id::text", [ORG_ID, id, randomUUID(), USERS.admin, JSON.stringify(snapshot)]);
      if (homes) await q("INSERT INTO app.owner_statement_details(org_id,statement_id,version_id,detail) VALUES($1,$2,$3,$4)", [ORG_ID, id, version, JSON.stringify({ snapshot, owner_contact_id: a.contact, properties: homes, lines: [], receipts: [], transfers: [], deposits: [], deposit: "0" })]);
      await q("COMMIT");
    } catch (error) { await q("ROLLBACK"); throw error; } finally { await old("ENABLE"); }
  };
  await corrected(month(-2), [a.home], [a.home, other.home]); await corrected(month(-3), [other.home], [a.home]); await corrected(month(-4), [a.home], null);
  for (const [n, right] of [[-2, "button"], [-3, "ready"], [-4, "button"]] as const) {
    const page = await loadOwnerReport(a.session, month(n)).catch(() => null), shown = page?.month === month(n) && page.reports.length > 0 && page.reports.every(one => !("unavailable" in one && one.unavailable));
    assert.equal(await say(g, a, month(n)), right, month(n)); assert.equal(shown, right === "ready", month(n));
  }
});
test("PLT-60 \"not yet\" only while one can still be expected", async () => {
  const let_ = await one("SELECT property_id::text FROM leases WHERE org_id=$1 AND status='active' AND term @> $2::date AND term @> $3::date LIMIT 1", [ORG_ID, `${month(-1)}-28`, today]), a = await owner({ property: let_ }), g = await group(a), empty = await owner(), quiet = await group(empty);
  const said = async (when: string | null) => { await q("DELETE FROM app.owner_group_answers"); return say(g, a, when); };
  assert.deepEqual(await ask(g, a.line).then(got => [got!.said, got!.month, got!.orgId]), ["not_yet", month(-1), ORG_ID], "without a month: the last full one"); assert.equal(await said(month(0)), "not_yet"); assert.equal(await said(month(-2)), "button", "too long ago");
  assert.equal(await say(quiet, empty), "button", "nothing was let"); const draft = await report(a.contact, month(-1), [a.home], "draft"); assert.equal(await said(null), "not_yet");
  await q("UPDATE owner_statements SET status='void' WHERE id=$1", [draft]); assert.equal(await said(null), "button", "withdrawn"); await q("DELETE FROM owner_statement_lines WHERE statement_id=$1", [draft]); await q("DELETE FROM owner_statements WHERE id=$1", [draft]);
  await report(a.contact, month(0), [a.home]); assert.equal(await said(null), "button", "a later one is out");
});
test("PLT-60 with owners of different homes only the button; owners of exactly the same homes count as one", async () => {
  const a = await owner(), b = await owner(), same = await owner({ property: a.home }), when = month(-2);
  for (const person of [a, b, same]) await report(person.contact, when, [person.home]);
  const said = async (g: Group, person: Person) => { await q("DELETE FROM app.owner_group_answers"); return say(g, person, when); };
  const alone = await group(a), two = await group(a, b), pair = await group(a, same), all = await group(a, same, b), stranger = await syntheticOwner(db); await owns(stranger.contact, await home());
  assert.deepEqual([await said(alone, a), await said(two, a), await said(two, b), await said(pair, a), await said(pair, same), await said(all, a)], ["ready", "button", "button", "ready", "ready", "button"]);
  assert.equal(await said(await group(a, stranger), a), "button", "listed, without LINE");
  // The month stands in the button's answer too, because it is what was asked, not a state.
  await q("DELETE FROM app.owner_group_answers"); assert.deepEqual(await ask(two, a.line, "report", when).then(got => [got!.said, got!.month]), ["button", when]);
  await q("INSERT INTO app.owner_group_departures(group_id,org_id,contact_id,said_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 second')", [two.id, ORG_ID, b.contact]); assert.equal(await said(two, a), "ready", "the other one has left");
  const more = await home(); await owns(same.contact, more); assert.equal(await said(pair, a), "button", "one home more is another list");
  for (const question of ["paid", "repair"]) for (const g of [alone, two]) { await q("DELETE FROM app.owner_group_answers"); assert.deepEqual(await ask(g, a.line, question, when).then(got => [got!.said, got!.month]), ["button", null], question); }
});
test("PLT-60 another company's owner, a former owner, a tenant, a vendor and somebody without the consent get silence, and nothing is counted or answered", async () => {
  const a = await owner(), g = await group(a), without = await owner({ accepted: false }), h = await group(without), abroad = await owner({ org: ORG2_ID }), former = await owner(), f = await group(a, former);
  await q("UPDATE app.owner_group_owners SET removed_at=clock_timestamp() WHERE group_id=$1 AND contact_id=$2", [f.id, former.contact]);
  const kept = () => one<number>("SELECT (SELECT count(*) FROM app.owner_group_answers)::int+(SELECT count(*) FROM app.owner_group_days)::int"), before = await kept();
  assert.equal(await ask(g, abroad.line), null); assert.equal(await ask(f, former.line), null); assert.equal(await ask(f, a.line), null, "the group is silent while the former owner is there"); assert.equal(await ask(h, without.line), null);
  await accept(without.user, "another-policy"); assert.equal(await ask(h, without.line), null); assert.equal(await kept(), before); await accept(without.user); assert.ok(await ask(h, without.line)); await q("DELETE FROM app.owner_group_answers"); await q("DELETE FROM app.owner_group_days");
  const tenant = await syntheticOwner(db); await q("UPDATE contacts SET is_owner=false,is_tenant=true WHERE id=$1", [tenant.contact]); await accept(tenant.session.userId);
  const vendorUser = randomUUID(); await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [vendorUser, `${vendorUser}@example.invalid`]); await q("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT DO NOTHING", [vendorUser]);
  const vendor = await one("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade,locale) VALUES($1,true,'Synthetic vendor','+886900000095','plumbing','zh-TW') RETURNING id::text", [ORG_ID]);
  const invite = await one("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id::text", [ORG_ID, vendor, vendorUser, hex(), USERS.admin]);
  await q("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, vendor, vendorUser, invite]); await accept(vendorUser);
  for (const line of [await connect(tenant.contact, tenant.session.userId, "tenant"), await connect(vendor, vendorUser, "vendor")]) { const own = await group(a); assert.equal(await ask(own, line), null); assert.equal(await ask(own, a.line), null, "and now the group is silent"); }
  assert.equal(await kept(), 0);
  // The app's own calls: no policy names groups yet, so nobody is read, whoever asks.
  assert.equal(await ownerGroupStore.answer(channel, g.hash, a.line, new Date(), "report", null), null); assert.equal((await ownerGroupStore.heard(channel, g.hash, a.line, new Date()))!.do, "silent");
});
test("PLT-60 what changed between question and answer stops the reply", async () => {
  const when = month(-2), changes: [string, (a: Person, g: Group, report: string) => Promise<unknown>][] = [
    ["taken off", (a, g) => q("UPDATE app.owner_group_owners SET removed_at=clock_timestamp() WHERE group_id=$1 AND contact_id=$2", [g.id, a.contact])],
    ["withdrawn", (_a, _g, id) => q("UPDATE owner_statements SET status='void' WHERE id=$1", [id])],
    ["another owner added", async (_a, g) => q("INSERT INTO app.owner_group_owners(group_id,org_id,contact_id) VALUES($1,$2,$3)", [g.id, ORG_ID, (await owner()).contact])],
    ["another policy", a => accept(a.user, "another-policy")], ["ended", (_a, g) => q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff' WHERE id=$1", [g.id])],
    ["disconnected", a => q("UPDATE line_account_links SET status='unlinked',unlinked_at=now() WHERE contact_id=$1", [a.contact])],
  ];
  for (const [name, change] of changes) {
    const a = await owner(), g = await group(a), id = await report(a.contact, when, [a.home]), got = await ask(g, a.line, "report", when); assert.equal(got!.said, "ready");
    assert.equal(await holds(g, got!.id, a.line), true); await change(a, g, id); assert.equal(await holds(g, got!.id, a.line), false, name);
  }
  const a = await owner(), g = await group(a), other = await group(a), got = await ask(g, a.line, "report", when);
  assert.equal(await holds(other, got!.id, a.line), false, "another group's answer"); assert.equal(await holds(g, randomUUID(), a.line), false);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":false}'::jsonb WHERE id=$1`, [ORG_ID]); try { assert.equal(await holds(g, got!.id, a.line), false); } finally { await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
  assert.equal(await holds(g, got!.id, a.line), true); await answered(got!.id); assert.equal(await holds(g, got!.id, a.line), false, "sent once");
});
test("PLT-60 the same question isn't answered twice in ten minutes, and a month nobody can mean gets the button alone", async () => {
  const a = await owner(), g = await group(a), when = month(-1), first = await ask(g, a.line); assert.equal(await ask(g, a.line, "report", when), null, "on its way"); assert.ok(await ask(g, a.line, "report", month(-2)));
  await q("UPDATE app.owner_group_answers SET created_at=created_at-interval '2 minutes'"); const again = await ask(g, a.line); assert.ok(again, "LINE never took the first one"); await answered(again!.id); await answered(first!.id);
  await q("UPDATE app.owner_group_answers SET created_at=created_at-interval '2 minutes'"); assert.equal(await ask(g, a.line), null); await q("UPDATE app.owner_group_answers SET accepted_at=accepted_at-interval '11 minutes'"); assert.ok(await ask(g, a.line));
  for (const far of [month(-13), month(2), "2020-01"]) { await q("DELETE FROM app.owner_group_answers"); assert.deepEqual(await ask(g, a.line, "report", far).then(got => [got!.said, got!.month]), ["button", null], far); }
  for (const question of ["rents", "costs", "none", ""]) assert.equal(await ask(g, a.line, question), null, question);
  assert.deepEqual(Object.keys((await q("SELECT * FROM app.owner_group_answers"))[0]).sort(), ["accepted_at", "created_at", "group_id", "id", "month", "question", "said"], "no text and no person");
});
test("PLT-60 150 messages and 30 answers a day, and two at once can't both take the last place", async () => {
  const a = await owner(), g = await group(a), read = () => as<boolean>("service_role", "SELECT app.owner_group_read($1) v", [g.id]), day = async () => (await q("SELECT read_count r,answer_count a FROM app.owner_group_days WHERE group_id=$1", [g.id]))[0];
  assert.deepEqual((await Promise.all([read(), read(), read()])), [true, true, true]); assert.deepEqual(await day(), { r: 3, a: 0 });
  await q("UPDATE app.owner_group_days SET read_count=149,answer_count=29 WHERE group_id=$1", [g.id]);
  assert.deepEqual((await Promise.all([read(), read()])).sort(), [false, true]); assert.equal(await read(), false);
  assert.equal((await Promise.all([ask(g, a.line, "paid"), ask(g, a.line, "repair")])).filter(Boolean).length, 1); assert.deepEqual(await day(), { r: 150, a: 30 }); assert.equal(await one<number>("SELECT count(*)::int FROM app.owner_group_answers WHERE group_id=$1", [g.id]), 1);
  const next = await group(a); assert.equal(await as("service_role", "SELECT app.owner_group_read($1) v", [next.id]), true, "each group has its own"); await q("UPDATE app.owner_group_owners SET removed_at=clock_timestamp() WHERE group_id=$1", [next.id]); assert.equal(await as("service_role", "SELECT app.owner_group_read($1) v", [next.id]), false, "taken off since it was heard");
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":false}'::jsonb WHERE id=$1`, [ORG_ID]); try { await q("DELETE FROM app.owner_group_days"); assert.equal(await read(), false, "switched off since"); } finally { await q(`UPDATE organizations SET feature_flags=feature_flags||'{"owner_group":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
  assert.equal(await as("service_role", "SELECT app.owner_group_read($1) v", [randomUUID()]), false);
});
test("PLT-60 the last place of the day and the last of the money: the second one waits for the first, and gets nothing", async () => {
  const g = await group(await owner()); await q("INSERT INTO app.owner_group_days(group_id,day,read_count) SELECT $1,(now() AT TIME ZONE timezone)::date,149 FROM organizations WHERE id=$2", [g.id, ORG_ID]);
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
  await q("INSERT INTO platform_settings(key,value) VALUES('assistant_one_to_one','{\"enabled\":true}')"); await q("DELETE FROM app.helper_ai_calls"); await group(await owner());
  try {
    await spent("owner_group", 99_999_000); assert.ok(await book("owner_group", 1_000)); assert.equal(await book("owner_group", 1), null, "its own US$0.10"); assert.ok(await book("direct", 199_000_000), "the others don't notice");
    await q("DELETE FROM app.helper_ai_calls"); await spent("group", 899_999_000); assert.ok(await book("direct", 1_000)); assert.equal(await book("direct", 1), null, "US$0.90 for all others"); assert.ok(await book("owner_group", 100_000_000), "still all there");
    await q("DELETE FROM app.helper_ai_calls"); await q("UPDATE app.owner_groups SET ended_at=now(),ended_why='staff' WHERE ended_at IS NULL"); assert.equal(await book("owner_group", 1), null, "no group, no call");
  } finally { await q("DELETE FROM platform_settings WHERE key='assistant_one_to_one'"); await q("DELETE FROM app.helper_ai_calls"); }
});
test("PLT-60 only the server may ask, and answers go after 90 days", async () => {
  const a = await owner(), g = await group(a), got = await ask(g, a.line), h = "0".repeat(64);
  for (const call of [`owner_group_read('${g.id}')`, `owner_group_answer('${channel}','${h}','${h}',now(),'v','{}','report',NULL)`, `owner_group_answer_holds('${got!.id}','${channel}','${h}','${h}',now(),'v','{}')`, `owner_group_answered('${got!.id}')`])
    for (const role of ["anon", "authenticated"] as const) await assert.rejects(as(role, `SELECT app.${call} v`), { code: "42501" }, `${role} ${call}`);
  for (const call of [`owner_group_homes('${ORG_ID}','${a.contact}')`, `owner_group_alone('${g.id}','${a.contact}')`, `owner_report_homes('${g.id}')`, `owner_group_report_state('${ORG_ID}','${a.contact}',current_date)`, `owner_group_say('${g.id}','${a.contact}','report',current_date)`])
    for (const role of ["anon", "authenticated", "service_role"] as const) await assert.rejects(as(role, `SELECT app.${call} v`), { code: "42501" }, `${role} ${call}`);
  for (const table of ["owner_group_answers", "owner_group_days"]) for (const role of ["anon", "authenticated", "service_role"]) assert.equal(await one<boolean>("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')", [role, `app.${table}`]), false, `${role} ${table}`);
  // Asked of the catalog too: a refused call alone could have another reason.
  const rights = await q<{ name: string; anon: boolean; staff: boolean; server: boolean }>(`SELECT proname::text name,has_function_privilege('anon',oid,'EXECUTE') anon,has_function_privilege('authenticated',oid,'EXECUTE') staff,has_function_privilege('service_role',oid,'EXECUTE') server
    FROM pg_proc WHERE pronamespace='app'::regnamespace AND (proname='owner_report_homes' OR proname ~ '^owner_group_(homes|alone|report_state|say|read|answer|answer_holds|answered)$') ORDER BY 1`);
  assert.equal(rights.length, 9); assert.deepEqual(rights.filter(row => row.anon || row.staff), []); assert.deepEqual(rights.filter(row => row.server).map(row => row.name).sort(), ["owner_group_answer", "owner_group_answer_holds", "owner_group_answered", "owner_group_read"]);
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
