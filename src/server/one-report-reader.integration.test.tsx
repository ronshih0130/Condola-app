// B-014, PLT-60 (20261231235980): who may read an owner's report stands in one function. Everybody gets the same answer as before it moved,
// from the function, the page's reader and the PDF. Before and after are the migration's own files on a disposable clone.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { generateStatement } from "./domain";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { statementPdfForSession } from "./pdf-download";
import { ownerStatementRentPayments } from "./owner-rent-payments";
import { statementDetail } from "./queries";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20261231235980_one_report_reader";
const apply = readFileSync(`supabase/migrations/${NAME}.sql`, "utf8"), undo = readFileSync(`scripts/rollback/${NAME}.sql`, "utf8");
const MODES = ["list", "detail", "history", "rent", "roster"] as const;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, today: string, admin: Session;
const q = async <T extends object = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const id = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  db = new Client({ connectionString: clone.url }); await db.connect();
  for (const key of ["owner_net_ledger", "billing_previews"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',to_jsonb($2::text[]))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, [ORG_ID, ORG2_ID]]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($1::text,true) WHERE id=ANY($2::uuid[])", [key, [ORG_ID, ORG2_ID]]);
  }
  today = (await q<{ d: string }>("SELECT (now() AT TIME ZONE timezone)::date::text d FROM organizations WHERE id=$1", [ORG_ID]))[0].d;
  admin = await decisionSession(db, USERS.admin, "staff", "admin");
});
test.after(async () => { await db?.end(); try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

const home = (org = ORG_ID) => id("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [org, `Synthetic ${randomUUID()}`]);
/** From and to in days from today; `to` is the first day it isn't theirs any more. */
const owns = (contact: string, property: string, from = -30, to: number | null = null, org = ORG_ID) =>
  q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from,effective_to) VALUES($1,$2,$3,false,$4::date+$5::int,$4::date+$6::int)", [org, property, contact, today, from, to]);
let months = 0;
/** As a report from before the details were stored: a head and its lines. Each in a month of its own, because an owner has one a month. */
const report = async (contact: string, homes: string[], status = "issued", org = ORG_ID) => {
  const made = await id(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at)
    SELECT $1,$2,'TWD',m::date,(m+interval '1 month')::date-1,$4::statement_status,CASE WHEN $4='issued' THEN now() END FROM (SELECT date_trunc('month',$3::date)-make_interval(months=>$5) m) x`, [org, contact, today, status, ++months]);
  for (const property of homes) await q("INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor) VALUES($1,$2,$3,'adjustment','Synthetic',0)", [org, made, property]);
  return made;
};
/** As the app issues one now, with its details. */
const issued = async (contact: string) => {
  const rule = await id("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic rule','management_fee','percent','TWD',1000)", [ORG_ID]);
  await q("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, contact, rule]);
  const month = today.slice(0, 7), preview = await statementPreview(admin, contact, month);
  const made = (await generateStatement(admin, { ownerContactId: contact, month, previewFingerprint: preview?.fingerprint })).statementId;
  assert.equal((await q<{ n: number }>("SELECT jsonb_array_length(detail->'properties') n FROM app.owner_statement_details WHERE statement_id=$1", [made]))[0].n, 1);
  return made;
};
type Person = { session: Session; contact?: string };
/** What one person gets for one report, by every way there is. */
async function answers(person: Person, statement: string) {
  const out: Record<string, string> = {}, s = person.session;
  for (const kind of ["owner", "staff"]) for (const mode of MODES) {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [s.userId, s.orgId]);
      out[`${kind} ${mode}`] = String((await db.query("SELECT app.statement_document($1,$2,$3,$4)::text doc", [statement, kind, s.sessionId, mode])).rows[0].doc);
    } finally { await db.query("ROLLBACK"); }
  }
  const say = async (run: () => Promise<unknown>) => { try { return JSON.stringify(await run()) ?? "undefined"; } catch (error) { return `threw ${(error as Error).message}`; } };
  out.page = await say(() => statementDetail(s, statement)); out.pdf = await say(() => statementPdfForSession(s, statement));
  out.payments = await say(() => ownerStatementRentPayments(s, statement));
  return out;
}

test("B-014 every person gets the same answer before and after, in the function, on the page and in the PDF", async () => {
  const make = async (org = ORG_ID): Promise<Required<Person>> => { const p = await syntheticOwner(db, org); return { session: p.session, contact: p.contact }; };
  const owner = await make(), former = await make(), leaving = await make(), coming = await make(), coOwner = await make(), archived = await make(), notOwner = await make(), stranger = await make(), foreign = await make(ORG2_ID);
  const one = await home(), two = await home(), third = await home(), abroad = await home(ORG2_ID);
  await owns(owner.contact, one); await owns(owner.contact, two); await owns(coOwner.contact, one);
  await owns(former.contact, one, -30, 0); await owns(leaving.contact, one, -30, 1); await owns(coming.contact, one, 1); await owns(stranger.contact, third);
  await owns(archived.contact, one); await owns(notOwner.contact, one); await owns(foreign.contact, abroad, -30, null, ORG2_ID);
  const keeper = await make(), seller = await make(), kept = await home(), sold = await home();
  await owns(keeper.contact, kept); await owns(seller.contact, sold); await owns(seller.contact, third);
  const reports: Record<string, string> = {
    "both homes": await report(owner.contact, [one, two]), "no home": await report(owner.contact, []), "a home of somebody else": await report(owner.contact, [one, third]),
    draft: await report(owner.contact, [one], "draft"), void: await report(owner.contact, [one], "void"),
    former: await report(former.contact, [one]), "last day": await report(leaving.contact, [one]), "from tomorrow": await report(coming.contact, [one]), "co-owner": await report(coOwner.contact, [one]),
    "co-owner, also the other's home": await report(coOwner.contact, [one, two]), archived: await report(archived.contact, [one]), "not an owner": await report(notOwner.contact, [one]),
    details: await issued(keeper.contact), "another company": await report(foreign.contact, [abroad], "issued", ORG2_ID),
  };
  // Sold after the report went out; the seller still has another home.
  await q("UPDATE property_owners SET effective_to=$2::date WHERE owner_contact_id=$1 AND property_id=$3", [seller.contact, today, third]);
  reports["details, sold since"] = await issued(seller.contact);
  await q("UPDATE property_owners SET effective_to=CASE WHEN property_id=$3 THEN $2::date END WHERE owner_contact_id=$1", [seller.contact, today, sold]);
  await q("UPDATE contacts SET archived_at=now() WHERE id=$1", [archived.contact]); await q("UPDATE contacts SET is_owner=false WHERE id=$1", [notOwner.contact]);
  const seeded = await q<{ id: string }>("SELECT id::text FROM owner_statements WHERE org_id=ANY($1::uuid[]) AND NOT id=ANY($2::uuid[])", [[ORG_ID, ORG2_ID], Object.values(reports)]);
  for (const [n, row] of seeded.entries()) reports[`seed ${n}`] = row.id;
  const wrongCompany: Person = { session: { ...owner.session, orgId: ORG2_ID, liveOrgId: ORG2_ID } };
  const people: Record<string, Person> = { owner, former, leaving, coming, coOwner, archived, notOwner, stranger, foreign, keeper, seller, wrongCompany, admin: { session: admin },
    seedOwner: { session: await decisionSession(db, USERS.owner, "owner") }, tenant: { session: await decisionSession(db, USERS.tenant, "tenant") }, vendor: { session: await decisionSession(db, (await make()).session.userId, "vendor" as never) } };
  const everything = async () => {
    const all: Record<string, string> = {};
    for (const [who, person] of Object.entries(people)) for (const [what, statement] of Object.entries(reports)) for (const [way, said] of Object.entries(await answers(person, statement))) all[`${who} | ${what} | ${way}`] = said;
    return all;
  };
  const facts = async () => (await q(`SELECT pg_get_functiondef(oid) body,proowner,proacl::text acl,proconfig,prosecdef,provolatile FROM pg_proc WHERE oid='app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure`))[0];
  const now = await everything(), definition = await facts();
  await db.query(undo);
  try {
    const before = await facts(), was = await everything();
    assert.deepEqual({ ...before, body: "" }, { ...definition, body: "" }, "rights, owner and settings stay"); assert.notEqual(before.body, definition.body);
    assert.equal((await q("SELECT to_regprocedure('app.owner_report_reader(uuid,uuid,uuid[],date)') f"))[0].f, null);
    assert.ok(Object.keys(was).length > 1000); assert.deepEqual(now, was);
  } finally { await db.query(apply); }
  assert.deepEqual(await facts(), definition); assert.deepEqual(await everything(), now);

  // The answers are the right ones, not only the same ones.
  const reads = (who: string, what: string) => { const ways = ["owner detail", "page", "pdf"].map(way => now[`${who} | ${what} | ${way}`] !== "null"); assert.equal(new Set(ways).size, 1, `${who} | ${what}`); return ways[0]; };
  for (const [who, what, may] of [["owner", "both homes", true], ["owner", "no home", true], ["owner", "a home of somebody else", false], ["owner", "draft", false], ["owner", "void", false], ["owner", "co-owner", false],
    ["former", "former", false], ["leaving", "last day", true], ["keeper", "details", true], ["seller", "details", false], ["seller", "details, sold since", false], ["keeper", "details, sold since", false], ["coming", "from tomorrow", false], ["coOwner", "co-owner", true], ["coOwner", "both homes", false], ["coOwner", "co-owner, also the other's home", false],
    ["archived", "archived", false], ["notOwner", "not an owner", false], ["foreign", "another company", true], ["foreign", "both homes", false], ["owner", "another company", false]] as const) assert.equal(reads(who, what), may, `${who} | ${what}`);
  for (const who of ["stranger", "tenant", "vendor", "wrongCompany"]) for (const what of Object.keys(reports)) for (const mode of MODES) for (const kind of ["owner", "staff"])
    if (!(who === "tenant" || who === "vendor") || kind === "owner") assert.equal(now[`${who} | ${what} | ${kind} ${mode}`], "null", `${who} | ${what} | ${kind} ${mode}`);
});

test("B-014 without the company's switch the history says so, and only to who may read the report", async () => {
  const mine = await syntheticOwner(db), other = await syntheticOwner(db), one = await home(); await owns(mine.contact, one); await owns(other.contact, await home());
  const statement = await report(mine.contact, [one]), history = async (person: Person) => (await answers(person, statement))["owner history"];
  const seen = async () => [await history({ session: mine.session }), await history({ session: other.session })];
  await q("UPDATE organizations SET feature_flags=feature_flags-'owner_net_ledger' WHERE id=$1", [ORG_ID]);
  try {
    const now = await seen(); assert.match(now[0], /"unavailable": true/); assert.equal(now[1], "null");
    await db.query(undo); try { assert.deepEqual(await seen(), now); } finally { await db.query(apply); }
  } finally { await q("UPDATE organizations SET feature_flags=feature_flags||'{\"owner_net_ledger\":true}'::jsonb WHERE id=$1", [ORG_ID]); }
});

test("B-014 the rule itself is for no caller, and a missing answer is a no", async () => {
  const signature = "app.owner_report_reader(uuid,uuid,uuid[],date)";
  for (const role of ["anon", "authenticated", "service_role"]) assert.equal((await q("SELECT has_function_privilege($1,$2,'EXECUTE') p", [role, signature]))[0].p, false, role);
  const person = await syntheticOwner(db), one = await home(); await owns(person.contact, one);
  const statement = await report(person.contact, [one]);
  const may = async (...values: unknown[]) => (await q("SELECT app.owner_report_reader($1,$2,$3,$4) v", values))[0].v;
  assert.equal(await may(statement, person.session.userId, [one], today), true); assert.equal(await may(statement, person.session.userId, [], today), true);
  for (const [name, values] of Object.entries({ "no report": [null, person.session.userId, [one], today], "no person": [statement, null, [one], today], "no list": [statement, person.session.userId, null, today],
    "a home without a number": [statement, person.session.userId, [one, null], today], "no day": [statement, person.session.userId, [one], null], "another report": [randomUUID(), person.session.userId, [one], today],
    "before it was theirs": [statement, person.session.userId, [one], "2000-01-01"] })) assert.equal(await may(...values), false, name);
});

test("B-014 over another text nothing changes", async () => {
  await db.query("BEGIN");
  try {
    const [{ body }] = await q<{ body: string }>("SELECT pg_get_functiondef('app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure) body");
    await db.query(body.replace("scope_day:=(now()", "scope_day:= (now()"));
    await assert.rejects(db.query(undo.replace(/^BEGIN;$/m, "").replace(/^COMMIT;$/m, "")), /differs from the reviewed text/);
  } finally { await db.query("ROLLBACK"); }
});
