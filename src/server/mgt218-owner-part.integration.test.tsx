// MGT-218-AC3 (20261231235820): of a repair cost that is split the owner's report has the owner's part, and says so. Real writers on a
// disposable clone, from the repair to the owner's report and its PDF. Reports from before stay as they are, to the byte.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { Client } from "pg";
import React from "react";
import { prerenderToNodeStream } from "react-dom/static";
import StaffReportPage from "../app/m/statements/[id]/page";
import OwnerReportPage from "../app/o/statements/page";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { generateStatement, recordPayment } from "./domain";
import { approveExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { recordStatementVersion } from "./owner-net-ledger";
import { statementPdfForSession } from "./pdf-download";
import { statementDetail } from "./queries";
import { saveRepairRecord } from "./repairs";
import { statementGroups, statementLines } from "./statement-groups";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const accountant: Session = { ...admin, userId: USERS.accountant, sessionId: randomUUID(), role: "accountant" };
const MIGRATION = "supabase/migrations/20261231235820_report_owner_part.sql";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
const monthsBack = async (n: number) => (await query<{ v: string }>("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei')-make_interval(months=>$1),'YYYY-MM') AS v", [n])).rows[0].v;
const spies: { mock: { restore(): void } }[] = [], jar = new Map<string, string>(), tokens = new Map<string, string>();
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
async function signIn(session: Session) {
  const token = randomUUID(), consent = buildStoredConsent(session.kind === "staff" ? "signup" : "portal");
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session.sessionId, session.userId, createHash("sha256").update(token).digest("hex")]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
    [session.userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  tokens.set(session.userId, token);
}
/** What this person's browser gets for a page of the app. Only the cookies are test ones. */
async function pageFor(session: Session, node: () => Promise<React.ReactNode>) {
  jar.clear(); jar.set("condola_session", tokens.get(session.userId)!); jar.set("condola_org", ORG_ID); jar.set("condola_portal_role", session.kind);
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const { prelude } = await prerenderToNodeStream(<AppRouterContext.Provider value={router}>{await node()}</AppRouterContext.Provider>);
  let out = ""; for await (const chunk of prelude) out += chunk.toString();
  return out;
}

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; runtime.React = React;
  spies.push(mock.method(nextHeaders, "cookies", async () => ({ get: (key: string) => jar.has(key) ? { value: jar.get(key)! } : undefined,
    set() {}, delete() {}, has: (key: string) => jar.has(key), getAll: () => [] }) as never),
    mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/o/statements" }) as never));
  for (const session of [admin, accountant]) await signIn(session);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"billing_previews":true,"owner_net_ledger":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["billing_previews", "owner_net_ledger"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
});
test.after(async () => { for (const spy of spies) spy.mock.restore(); runtime.React = previousReact; try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

type Home = { property: string; owner: string; session: Session; month: string };
/** A home with one owner who can sign in, and NT$20,000 of rent paid in the month. */
async function home(month: string): Promise<Home> {
  const session: Session = { ...admin, userId: randomUUID(), sessionId: randomUUID(), kind: "owner", role: null };
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [session.userId, `${session.userId}@example.invalid`]);
  await signIn(session);
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,'Synthetic owner',true,$2)", [ORG_ID, session.userId]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic rule','management_fee','percent','TWD',1000)", [ORG_ID]);
  await query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, owner, rule]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'1F')", [ORG_ID, property]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2020-01-01','TWD',2000000)`, [ORG_ID, property, unit]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  const invoice = await insert("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,'open')", [ORG_ID, property, lease, randomUUID(), `${month}-01`]);
  await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','rent',1,2000000,2000000)", [ORG_ID, invoice]);
  await recordPayment(admin, { leaseId: lease, amountMajor: 20000, paidOn: `${month}-01`, last5: "12345", reference: "", requestId: randomUUID() });
  return { property, owner, session, month };
}
/** A repair of NT$1,800 finished today, booked by staff for whoever is chosen: the draft, then 「核准並記帳」. */
async function repair(f: Home, title: string, payer: string, ownerPart = "") {
  const ticket = await insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency)
    VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal','assigned',$3,'TWD')`, [ORG_ID, f.property, title]);
  await saveRepairRecord(admin, ticket, { status: "resolved", note: "", internal: false, estimated: "", finalCost: "1800", costBearer: payer, scheduledOn: "", completedOn: "", postExpense: true });
  const expense = (await query<{ id: string }>("SELECT id::text FROM expenses WHERE org_id=$1 AND ticket_id=$2 AND status<>'void'", [ORG_ID, ticket])).rows[0].id;
  await approveExpense(admin, expense, { seenPayer: payer, ownerPart });
  return ticket;
}
const issue = async (f: Home, by = admin) => (await generateStatement(by, { ownerContactId: f.owner, month: f.month, previewFingerprint: (await statementPreview(by, f.owner, f.month))?.fingerprint })).statementId;
type Lines = Parameters<typeof statementGroups>[0];
const costs = (lines: Lines, locale: "zh-TW" | "en" = "zh-TW") => statementGroups(lines, { currency: "TWD" }, locale).find(group => group.key === "expense")!.rows.map(line => [line.label, line.amount]);
const pdfCosts = async (session: Session, id: string) => (await statementPdfForSession(session, id))!.blocks.flatMap(block => block.kind === "rows" && block.heading ? block.rows.map(line => line.label.split(" · ")[0]) : []).filter(label => /^Synthetic r\d/.test(label));
const expected = [["Synthetic r1（屋主負擔部分）", "100000"], ["Synthetic r2", "180000"]];

test("the preview, the report, the owner's page and the PDF name the owner's part of a split cost, and no other cost", async () => {
  const f = await home(await monthsBack(0));
  await repair(f, "Synthetic r1", "split", "1000");
  await repair(f, "Synthetic r2", "owner");
  await repair(f, "Synthetic r3", "tenant");
  await repair(f, "Synthetic r4", "manager");
  // The accountant issues it: they may read repairs, not change them.
  assert.deepEqual(costs(statementLines((await statementPreview(accountant, f.owner, f.month))!)), expected);
  const id = await issue(f, accountant);
  for (const session of [admin, accountant, f.session]) assert.deepEqual(costs((await statementDetail(session, id))!.lines), expected);
  assert.deepEqual(costs((await statementDetail({ ...f.session, locale: "en" }, id))!.lines, "en"), [["Synthetic r1 (owner's part)", "100000"], ["Synthetic r2", "180000"]]);
  assert.deepEqual(await pdfCosts(f.session, id), expected.map(([label]) => label));
  // The words are added when shown. Stored are the repair's own title and that it is a part.
  assert.deepEqual((await query("SELECT description, amount_minor::text AS amount FROM owner_statement_lines WHERE statement_id=$1 AND line_type='expense' ORDER BY 1", [id])).rows,
    [{ description: "Synthetic r1", amount: "100000" }, { description: "Synthetic r2", amount: "180000" }]);
  const document = (await statementDetail(f.session, id))!;
  assert.deepEqual(document.lines.filter(line => line.line_type === "expense").map(line => Object.keys(line).sort()), [["amount", "date", "description", "line_type", "ownerPart"], ["amount", "date", "description", "line_type"]]);
  // Without Brand 3.0 the one list has them too.
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v3":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  try { assert.deepEqual(await pdfCosts(f.session, id), expected.map(([label]) => label)); } finally { await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
});

test("a whole cost booked for the owner isn't called a part, also when the repair says 分攤 afterwards", async () => {
  const f = await home(await monthsBack(0)), ticket = await repair(f, "Synthetic r1", "owner");
  // As the form could still save it before MGT-218.
  await query("UPDATE maintenance_tickets SET cost_bearer='split' WHERE id=$1", [ticket]);
  assert.deepEqual(costs(statementLines((await statementPreview(admin, f.owner, f.month))!)), [["Synthetic r1", "180000"]]);
});

test("20261231235820 changes no report that was issued before, to the byte; a corrected version of one says it", async () => {
  assert.ok(existsSync(MIGRATION), "the migration isn't there");
  const month = await monthsBack(0), before = await home(month), after = await home(month), migration = readFileSync(MIGRATION, "utf8");
  for (const f of [before, after]) { await repair(f, "Synthetic r1", "split", "1000"); await repair(f, "Synthetic r2", "owner"); }
  const signature = "'app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure", added = `\n    || CASE WHEN l->'ownerPart'='true'::jsonb THEN '{"ownerPart":true}'::jsonb ELSE '{}'::jsonb END`;
  const db = new Client({ connectionString: clone!.url });
  await db.connect();
  try {
    const facts = async () => (await db.query(`SELECT pg_get_functiondef(p.oid) AS text, p.proacl::text AS rights, p.proowner::text AS owner, p.provolatile, p.prosecdef, p.proconfig FROM pg_proc p WHERE p.oid=${signature}`)).rows[0];
    const now = await facts();
    assert.equal(now.text.split(added).length, 2, "the function passes the fact on in one place");

    // 1. The database before the migration. Both reports are issued on it.
    await db.query(now.text.replace(added, ""));
    const old = await issue(before), fresh = await issue(after);
    // The app before this change stored the lines without the new fact; the repair says 分攤 all the same. `fresh` keeps it.
    await db.query(`DO $$ BEGIN ALTER TABLE app.owner_statement_details DISABLE TRIGGER USER;
      UPDATE app.owner_statement_details SET detail=jsonb_set(detail,'{lines}',(SELECT jsonb_agg(l-'ownerPart') FROM jsonb_array_elements(detail->'lines') l)) WHERE statement_id='${old}';
      ALTER TABLE app.owner_statement_details ENABLE TRIGGER USER; END $$`);
    const stored = async (id: string) => (await db.query(`SELECT d.detail::text AS detail, s::text AS report, (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id)::text FROM owner_statement_lines l WHERE l.statement_id=s.id) AS lines
      FROM owner_statements s JOIN app.owner_statement_details d ON d.statement_id=s.id AND d.version_id IS NULL WHERE s.id=$1`, [id])).rows[0];
    const read = async () => {
      const all: Record<string, string | null> = {};
      for (const [f, id, name] of [[before, old, "old"], [after, fresh, "new"]] as const) {
        all[`${name} stored`] = JSON.stringify(await stored(id));
        for (const [session, kind] of [[f.session, "owner"], [admin, "staff"]] as const) {
          await db.query("BEGIN");
          await db.query("SELECT set_config('request.jwt.claim.sub',$1,true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)", [session.userId, ORG_ID]);
          for (const mode of ["list", "detail", "history", "rent", "roster"]) all[`${name} ${kind} ${mode}`] = (await db.query("SELECT app.statement_document($1,$2,$3,$4)::text AS doc", [id, kind, session.sessionId, mode])).rows[0].doc;
          await db.query("ROLLBACK");
          all[`${name} ${kind} pdf`] = JSON.stringify(await statementPdfForSession(session, id));
          all[`${name} ${kind} page`] = await pageFor(session, () => kind === "owner" ? OwnerReportPage({ searchParams: Promise.resolve({ month }) } as never) as Promise<React.ReactNode>
            : StaffReportPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never) as Promise<React.ReactNode>);
        }
      }
      return all;
    };
    const was = await read();
    assert.deepEqual(costs((await statementDetail(before.session, old))!.lines), [["Synthetic r1", "100000"], ["Synthetic r2", "180000"]]);
    assert.deepEqual(["old owner detail", "old staff detail", "old staff history", "new owner detail"].filter(key => was[key] === null), []);

    // 2. The migration's own file, and everything read again.
    await db.query(migration);
    assert.deepEqual(await facts(), now, "the same function as the migrated database has, with the same rights");
    const is = await read();
    for (const key of Object.keys(was)) {
      if (/(detail|history|pdf|page)$/.test(key) && was[key] !== null) assert.match(was[key]!, /Synthetic r1/, key);
      if (key.startsWith("old")) assert.equal(is[key], was[key], key);
      else if (/pdf|page/.test(key)) { assert.doesNotMatch(was[key]!, /屋主負擔部分/, key); assert.match(is[key]!, /Synthetic r1（屋主負擔部分）/, key); assert.doesNotMatch(is[key]!, /Synthetic r2（/, key); }
      else if (key !== "new stored") {
        assert.equal(is[key]?.replaceAll(', "ownerPart": true', "") ?? null, was[key], key);
        assert.equal(is[key]?.includes("ownerPart") ?? false, /detail|history/.test(key) && was[key] !== null, key);
      } else assert.equal(is[key], was[key], key);
    }

    // 3. Over another text it changes nothing.
    await db.query("BEGIN");
    await db.query(now.text.replace(added, "").replace("ELSE '{}'::jsonb END\n    ORDER BY", "ELSE '{}'::jsonb  END\n    ORDER BY"));
    await assert.rejects(db.query(migration.replace(/^BEGIN;$/m, "").replace(/^COMMIT;$/m, "")), /statement_document changed since this migration was written/);
    await db.query("ROLLBACK");
    assert.deepEqual(await facts(), now);

    // 4. A new version is issued now, so it says so. What was stored with the first one stays.
    const first = await stored(old);
    assert.equal((await recordStatementVersion(admin, { statementId: old, requestId: randomUUID(), reason: "Synthetic correction" })).state, "recorded");
    const current = (await statementDetail(before.session, old))!;
    assert.equal(current.statement.versionNo, 2);
    assert.deepEqual(costs(current.lines), expected);
    assert.deepEqual([(await stored(old)).detail, (await stored(old)).lines], [first.detail, first.lines]);
  } finally { await db.end(); }
});
