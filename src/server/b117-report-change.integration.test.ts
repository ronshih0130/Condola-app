import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { approveMatch, confirmPayment, recordPayment, rejectPayment } from "./domain";
import { listMatches } from "./queries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantPayV3 } from "../components/v3/tenant/pay";
import { decideBankMatch } from "./bank-matching";
import { changeTenantReport, type ReportChangeInput } from "./b117-report-change";
import { moneyMonthChangeLines } from "./b117-money-lines";
import { moneyMonthBills } from "./b3-money-month";
import { calculateStatement } from "./statement-calculation";
import { incomeExpenseLines } from "./b3-income-report";
import { bankBoard } from "./bank-matching";
import { latestUnmatchedPayment } from "./queries";
import { tenantPaymentHistoryCopy as legacyCopy } from "../i18n/tenant-payment-history";
import { statusKey } from "../components/ui";
import { B124_REPORTS_LIST_SQL_FOR_TEST, REPORTS_LIST_SQL_FOR_TEST } from "./b3-money-month";
import { PAYMENT_TURN_MATTERS_SQL } from "./b3-payment-turns";
import { tenantPayView } from "./b090-tenant-pay";
import { tenantPaymentHistory } from "./tenant-payment-history";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// B-117 R8-REPORT-EDIT on a cloned disposable database (never a pg mock): the real gateway app.b117_change_report through
// changeTenantReport, real staff writers, real held transactions on a second connection for every race, and the real
// money-page change-line reader. Stories: TEN-53-AC8, TEN-53-AC9a–c, Round 10 batch 2 Q35–Q40; CEO Q5/Q6 (2026-11-21).
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const holders: Client[] = [];
const staff: Record<"admin" | "manager" | "accountant" | "maintenance", Session> = {} as never;
const key = (k: string) => (e: unknown) => (e as { key?: string }).key === k;
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c || (e as { cause?: { code?: string } }).cause?.code === c;

async function flags(over: { v2?: boolean; v3?: boolean; item?: boolean; results?: boolean; center?: boolean } = {}) {
  const v2 = over.v2 ?? true, v3 = over.v3 ?? true, item = over.item ?? true, results = over.results ?? false, center = over.center ?? false;
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object('brand_v2', $6::boolean, 'brand_v3', $2::boolean,
    'tenant_report_edit', $3::boolean, 'tenant_payment_history', true, 'payment_results_v2', $4::boolean, 'notification_center_v2', $5::boolean, 'bank_matching', true) WHERE id = $1`,
    [ORG_ID, v3, item, results, center, v2]);
  for (const [k, on] of [["tenant_report_edit", item], ["tenant_payment_history", true], ["payment_results_v2", results], ["notification_center_v2", center], ["bank_matching", true]] as const)
    await db.query(`INSERT INTO platform_settings(key, value) VALUES ($3, jsonb_build_object('enabled', $2::boolean, 'allowed_org_ids', jsonb_build_array($1::text)))
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [ORG_ID, on, k]);
}
async function tenant() {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text", [ORG_ID, userId])).rows[0].id;
  const s: Session = { userId, sessionId, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "en", calendar: "gregorian", leaseId: null, consent };
  return { s, contact };
}
/** An eligible TWD lease (by-room) with a primary and a co-tenant and two open NT$1,000 bills: April and May 2090. */
async function lease() {
  const a = await tenant(), b = await tenant();
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `B117 ${randomUUID()}`])).rows[0].id;
  const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room') RETURNING id::text", [ORG_ID, p])).rows[0].id;
  const room = (await db.query<{ id: string }>("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, u])).rows[0].id;
  const l = (await db.query<{ id: string }>("INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id::text", [ORG_ID, p, u, room])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary'),($1,$2,$4,'co_tenant')", [ORG_ID, l, a.contact, b.contact]);
  const invoice = async (period: string, due: string) => {
    const id = (await db.query<{ id: string }>("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5,$6,'open') RETURNING id::text", [ORG_ID, p, l, randomUUID(), due, period])).rows[0].id;
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [ORG_ID, id]);
    return id;
  };
  return { a, b, lease: l, april: await invoice("2090-04-01", "2090-04-05"), may: await invoice("2090-05-01", "2090-05-05") };
}
const report = async (s: Session, leaseId: string, amountMajor: number) => {
  const r = await recordPayment(s, { leaseId, amountMajor, paidOn: "2090-04-03", last5: "12345", reference: "" });
  return r.paymentId;
};
const change = (s: Session, input: Partial<ReportChangeInput> & { paymentId: string; kind: ReportChangeInput["kind"] }) =>
  changeTenantReport(s, { requestId: randomUUID(), paidOn: "2090-04-04", last5: "54321", reference: "", ...input }, { waits: [20, 40] });
const row = async (id: string) => (await db.query<{ status: string; amount: string; replaces: string | null; changed: string | null }>(
  "SELECT status::text, amount_minor::text amount, replaces_payment_id::text replaces, tenant_changed_at::text changed FROM payments WHERE id=$1", [id])).rows[0];
const audits = async () => Number((await db.query<{ n: string }>("SELECT count(*)::text n FROM audit_log WHERE table_name='payments'")).rows[0].n);
const writes = async (leaseId: string) => (await db.query("SELECT id::text,status::text,amount_minor::text FROM payments WHERE lease_id=$1 ORDER BY id", [leaseId])).rows;
async function held(s: Session) {
  const h = new Client({ connectionString: process.env.DATABASE_URL }); holders.push(h); await h.connect(); await h.query("BEGIN");
  await h.query("SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)", [s.userId, ORG_ID]);
  return h;
}
async function heldChange(s: Session, kind: "edit" | "withdraw", paymentId: string, amountMinor: number | null = null, envV2 = false) {
  const h = await held(s);
  await h.query("SET LOCAL ROLE service_role");
  const r = (await h.query<{ result: { status: string } }>("SELECT app.b117_change_report($1,$1,'live',$2,$3,$4,$5,$6,$7,$8,NULL,$9) AS result",
    [ORG_ID, s.sessionId, randomUUID(), paymentId, kind, amountMinor, kind === "edit" ? "2090-04-04" : null, kind === "edit" ? "54321" : null, envV2])).rows[0].result;
  return { h, r };
}
async function waitForLockWait(min = 1) {
  for (let i = 0; i < 200; i++) {
    const n = Number((await db.query<{ n: string }>("SELECT count(*)::text n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n);
    if (n >= min) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("no lock wait observed");
}
async function staffSession(role: keyof typeof staff) {
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS[role], randomUUID()]);
  return { userId: USERS[role], sessionId, email: "", name: role, kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Session;
}
const notices = (s: Session, month: string, now: Date) => moneyMonthChangeLines(s, { month, reportIds: [] }, { now: () => now });

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, k = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (k === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = k;
  }
  delete process.env.BRAND_V2;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) staff[role] = await staffSession(role);
});
test.after(async () => {
  try { for (const h of holders) await h.end().catch(() => undefined); if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("schema: enum values, the copied B-010 guard (one added branch; owner, SECURITY DEFINER, config and ACL kept), service-only gateways, private tables and sequence", async () => {
  assert.deepEqual((await db.query<{ v: string }>("SELECT unnest(enum_range(NULL::payment_status))::text v")).rows.map(r => r.v), ["submitted", "confirmed", "rejected", "reversed", "withdrawn", "replaced"]);
  const fileA = readFileSync("supabase/migrations/20261121230000_b117_payment_status_values.sql", "utf8").replace(/--.*$/gm, "");
  assert.deepEqual(fileA.trim().split(/;\s*/).filter(Boolean), ["ALTER TYPE public.payment_status ADD VALUE IF NOT EXISTS 'withdrawn'", "ALTER TYPE public.payment_status ADD VALUE IF NOT EXISTS 'replaced'"]);
  const base = readFileSync("supabase/migrations/20261104120300_b010_flag_first_locks.sql", "utf8");
  const body = base.slice(base.indexOf("AS $$", base.indexOf("app.b010_guard_payment_transition()")) + 5, base.indexOf("$$;", base.indexOf("app.b010_guard_payment_transition()")));
  const branch = "\n  ELSIF TG_OP='UPDATE' AND OLD.status='submitted' AND NEW.status IN ('withdrawn','replaced') THEN RETURN NEW;";
  const anchor = "  ELSIF TG_OP='UPDATE' AND OLD.status=NEW.status THEN RETURN NEW;";
  const live = (await db.query<{ src: string; owner: string; secdef: boolean; config: string[]; acl: string | null; sibling: string }>(
    `SELECT p.prosrc src, p.proowner::regrole::text owner, p.prosecdef secdef, p.proconfig config, p.proacl::text acl,
            (SELECT q.proowner::regrole::text FROM pg_proc q WHERE q.oid='app.b010_lock_payment_context(uuid,uuid,text,uuid,uuid,text)'::regprocedure) sibling
       FROM pg_proc p WHERE p.oid='app.b010_guard_payment_transition()'::regprocedure`)).rows[0];
  assert.equal(live.src, body.replace(anchor, anchor + branch), "the live body is the 20261104120300 body plus exactly one branch");
  assert.equal(live.owner, live.sibling); assert.equal(live.secdef, true);
  assert.deepEqual(live.config, ["search_path=pg_catalog, public, app"]);
  assert.equal(live.acl, `{${live.owner}=X/${live.owner}}`, "no EXECUTE for PUBLIC, anon, authenticated or service_role");
  for (const [fn, service] of [["app.b117_change_report(uuid,uuid,text,uuid,uuid,uuid,text,bigint,date,text,text,boolean)", true], ["app.b117_withdrawn_notices(uuid,uuid,text,uuid,date,timestamptz)", true], ["app.b117_capture_report(uuid,uuid,boolean)", true],
    ["app.b117_report_bill_rows(uuid,uuid)", false], ["app.b117_capture(uuid,uuid,uuid,text)", false], ["app.b117_edit_enabled(uuid,boolean)", false],
    ["app.b117_capture_sent()", false], ["app.b117_payment_change_guard()", false]] as const) {
    const r = (await db.query<{ anon: boolean; auth: boolean; svc: boolean; pub: boolean; path: string[] | null }>(`SELECT has_function_privilege('anon',$1,'EXECUTE') anon,
      has_function_privilege('authenticated',$1,'EXECUTE') auth, has_function_privilege('service_role',$1,'EXECUTE') svc,
      coalesce(p.proacl::text,'') LIKE '%=X/%' AND coalesce(p.proacl::text,'') ~ '(^|[{,])=X' pub, p.proconfig path FROM pg_proc p WHERE p.oid=$1::regprocedure`, [fn])).rows[0];
    assert.deepEqual([r.anon, r.auth, r.svc, r.pub], [false, false, service, false], fn);
    assert.ok(r.path?.some(x => x.startsWith("search_path=pg_catalog")), `${fn} pins search_path`);
  }
  for (const t of ["app.b117_report_changes", "app.b117_report_captures", "app.b117_report_capture_rows"]) {
    const r = (await db.query<{ rls: boolean; any: boolean }>(`SELECT c.relrowsecurity rls, has_table_privilege('authenticated',$1,'SELECT') OR has_table_privilege('service_role',$1,'SELECT')
      OR has_table_privilege('anon',$1,'SELECT') OR has_table_privilege('authenticated',$1,'INSERT') OR has_table_privilege('service_role',$1,'INSERT') any FROM pg_class c WHERE c.oid=$1::regclass`, [t])).rows[0];
    assert.deepEqual(r, { rls: true, any: false }, t);
  }
  assert.deepEqual((await db.query(`SELECT has_sequence_privilege('authenticated','app.b117_event_seq','USAGE') a, has_sequence_privilege('service_role','app.b117_event_seq','USAGE') s, has_sequence_privilege('anon','app.b117_event_seq','USAGE') n`)).rows[0], { a: false, s: false, n: false });
});

test("withdraw and edit: happy paths, the rest + this cap (Q40), replay, conflict, actor-scoped request ids, sender only (CEO Q5), and refusals", async () => {
  await flags();
  const f = await lease();
  const r1 = await report(f.a.s, f.lease, 500);
  const before = await audits();
  // Edit: rest 150,000 + this 50,000 = 200,000; one minor unit more is refused with nothing changed.
  await assert.rejects(change(f.a.s, { kind: "edit", paymentId: r1, amountMajor: 2000.01 }), key("errors.amountOverUnreported"));
  assert.equal((await row(r1)).status, "submitted"); assert.equal(await audits(), before);
  const requestId = randomUUID();
  const edited = await change(f.a.s, { kind: "edit", paymentId: r1, amountMajor: 2000, requestId });
  assert.equal(edited.state, "changed"); if (edited.state !== "changed") return;
  assert.ok(edited.newPaymentId);
  assert.equal((await row(r1)).status, "replaced"); assert.ok((await row(r1)).changed);
  assert.deepEqual(await row(edited.newPaymentId!), { status: "submitted", amount: "200000", replaces: r1, changed: null });
  assert.deepEqual((await db.query("SELECT reason FROM audit_log WHERE table_name='payments' AND row_id=$1 AND action='update' ORDER BY occurred_at DESC LIMIT 1", [r1])).rows[0], { reason: "b117_tenant_edit" });
  // Same request, same payload: replay. Same request, other payload: conflict. The same request id from another actor is its own key.
  const replay = await changeTenantReport(f.a.s, { kind: "edit", paymentId: r1, requestId, amountMajor: 2000, paidOn: "2090-04-04", last5: "54321", reference: "" });
  assert.deepEqual(replay, { ...edited, replayed: true });
  await assert.rejects(changeTenantReport(f.a.s, { kind: "edit", paymentId: r1, requestId, amountMajor: 1999, paidOn: "2090-04-04", last5: "54321", reference: "" }), key("errors.generic"));
  const g = await lease();
  const other = await report(g.a.s, g.lease, 100);
  assert.equal((await changeTenantReport(g.a.s, { kind: "withdraw", paymentId: other, requestId })).state, "changed", "another actor's identical request id neither replays nor conflicts");
  // Sender only: the co-tenant on the same lease, a tenant of another lease and staff are refused.
  const r2 = await report(f.b.s, f.lease, 0.01).catch(() => null);
  assert.equal(r2, null, "nothing left to report");
  await assert.rejects(change(f.b.s, { kind: "withdraw", paymentId: edited.newPaymentId! }), key("errors.forbidden"));
  await assert.rejects(change(g.b.s, { kind: "withdraw", paymentId: edited.newPaymentId! }), key("errors.forbidden"));
  await assert.rejects(change(staff.admin, { kind: "withdraw", paymentId: edited.newPaymentId! }), key("errors.forbidden"));
  await db.query("UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [g.a.s.sessionId]);
  const r3 = await report(f.a.s, f.lease, 0.01).catch(() => "over");
  assert.equal(r3, "over");
  // Withdraw: counts no more; 回報已繳 room returns; withdrawn and rejected are gone, confirmed is the race answer.
  const w = await change(f.a.s, { kind: "withdraw", paymentId: edited.newPaymentId! });
  assert.equal(w.state, "changed"); assert.equal((await row(edited.newPaymentId!)).status, "withdrawn");
  assert.deepEqual(await change(f.a.s, { kind: "withdraw", paymentId: edited.newPaymentId! }), { state: "gone" });
  const r4 = await report(f.a.s, f.lease, 300), r5 = await report(f.a.s, f.lease, 300);
  await rejectPayment(staff.admin, r4, "Synthetic: not received"); await confirmPayment(staff.admin, r5);
  assert.deepEqual(await change(f.a.s, { kind: "withdraw", paymentId: r4 }), { state: "gone" });
  await assert.rejects(change(f.a.s, { kind: "withdraw", paymentId: r5 }), key("errors.reportConfirmed"));
});

test("CEO Q6: brand_v3 OFF or tenant_report_edit OFF (org or platform) — no write, no audit, no capture; the gateway itself answers disabled", async () => {
  await flags();
  const f = await lease();
  const r1 = await report(f.a.s, f.lease, 500);
  for (const off of [{ v3: false }, { item: false }] as const) {
    await flags(off);
    const before = { rows: await writes(f.lease), audit: await audits(), captures: (await db.query("SELECT count(*)::int n FROM app.b117_report_captures")).rows[0].n };
    await assert.rejects(change(f.a.s, { kind: "withdraw", paymentId: r1 }), key("errors.notFound"));
    const { h, r } = await heldChange(f.a.s, "withdraw", r1); await h.query("ROLLBACK");
    assert.deepEqual(r, { status: "disabled" });
    await report(f.b.s, f.lease, 1);
    assert.deepEqual((await db.query("SELECT count(*)::int n FROM app.b117_report_captures")).rows[0].n, before.captures, "OFF writes no capture for new reports either");
    assert.deepEqual((await writes(f.lease)).filter(x => !before.rows.some(b => b.id === x.id)).map(x => x.status), ["submitted"]);
    assert.equal((await row(r1)).status, "submitted");
    assert.ok(await audits() >= before.audit);
  }
  await db.query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false'::jsonb) WHERE key='tenant_report_edit'");
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_report_edit\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  const audit = await audits();
  await assert.rejects(change(f.a.s, { kind: "withdraw", paymentId: r1 }), key("errors.notFound"));
  assert.equal(await audits(), audit); assert.equal((await row(r1)).status, "submitted");
});

test("atomicity: a failure after the successor insert rolls back the old row, the successor, the captures, the audit rows and the command row together", async () => {
  await flags();
  const f = await lease();
  const r1 = await report(f.a.s, f.lease, 500);
  const counts = async () => (await db.query(`SELECT (SELECT count(*) FROM payments WHERE lease_id=$1)::int p, (SELECT count(*) FROM audit_log WHERE table_name='payments')::int a,
    (SELECT count(*) FROM app.b117_report_captures)::int c, (SELECT count(*) FROM app.b117_report_capture_rows)::int r, (SELECT count(*) FROM app.b117_report_changes)::int k`, [f.lease])).rows[0];
  const before = await counts();
  await db.query(`CREATE FUNCTION app.b117_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'b117 synthetic fault'; END $$`);
  await db.query("CREATE TRIGGER b117_test_fault BEFORE INSERT ON app.b117_report_changes FOR EACH ROW EXECUTE FUNCTION app.b117_test_fault()");
  try {
    await assert.rejects(change(f.a.s, { kind: "edit", paymentId: r1, amountMajor: 600 }));
    await assert.rejects(change(f.a.s, { kind: "withdraw", paymentId: r1 }));
  } finally { await db.query("DROP TRIGGER b117_test_fault ON app.b117_report_changes"); await db.query("DROP FUNCTION app.b117_test_fault()"); }
  assert.deepEqual(await counts(), before);
  assert.deepEqual(await row(r1), { status: "submitted", amount: "50000", replaces: null, changed: null });
});

test("direct writes: neither terminal status can be inserted (tenant RLS or service role), entered without the gateway, revived, or linked", async () => {
  await flags();
  const f = await lease();
  const r1 = await report(f.a.s, f.lease, 500);
  const ins = (status: string, extra = "") => `INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by${extra ? ",replaces_payment_id" : ""})
    SELECT org_id,property_id,lease_id,payer_contact_id,currency,100,paid_on,method,'${status}','tenant_portal',submitted_by${extra ? `,'${extra}'::uuid` : ""} FROM payments WHERE id='${r1}'`;
  for (const status of ["withdrawn", "replaced"]) {
    await assert.rejects(db.query(ins(status)), code("23514"), `service/superuser insert ${status}`);
    const h = await held(f.a.s); await h.query("SET LOCAL ROLE authenticated");
    await assert.rejects(h.query(ins(status))); await h.query("ROLLBACK");
  }
  const h = await held(f.a.s); await h.query("SET LOCAL ROLE authenticated");
  await assert.rejects(h.query(ins("submitted", r1)), "a tenant cannot link a successor"); await h.query("ROLLBACK");
  await assert.rejects(db.query("UPDATE payments SET status='withdrawn', tenant_changed_at=now() WHERE id=$1", [r1]), code("42501"), "no marker: refused even for the table owner");
  await change(f.a.s, { kind: "withdraw", paymentId: r1 });
  for (const to of ["submitted", "confirmed", "rejected"])
    await assert.rejects(db.query(`UPDATE payments SET status='${to}', tenant_changed_at=NULL, confirmed_by=$2, confirmed_at=now(), rejected_reason='x' WHERE id=$1`, [r1, USERS.admin]), code("23514"), `withdrawn → ${to}`);
  const r2 = await report(f.a.s, f.lease, 500);
  const e = await change(f.a.s, { kind: "edit", paymentId: r2, amountMajor: 400 });
  for (const to of ["submitted", "confirmed", "rejected"])
    await assert.rejects(db.query(`UPDATE payments SET status='${to}', tenant_changed_at=NULL, confirmed_by=$2, confirmed_at=now(), rejected_reason='x' WHERE id=$1`, [r2, USERS.admin]), code("23514"), `replaced → ${to}`);
  if (e.state === "changed") await assert.rejects(db.query("UPDATE payments SET replaces_payment_id=NULL WHERE id=$1", [e.newPaymentId]), code("23514"));
});

test("payment_results_v2 ON: edit and withdraw pass the copied B-010 guard and write no payment-result requirement", async () => {
  await flags({ results: true });
  const f = await lease();
  const r1 = await report(f.a.s, f.lease, 500), r2 = await report(f.a.s, f.lease, 500);
  assert.equal((await change(f.a.s, { kind: "withdraw", paymentId: r1 })).state, "changed");
  assert.equal((await change(f.a.s, { kind: "edit", paymentId: r2, amountMajor: 600 })).state, "changed");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b010_payment_requirements WHERE payment_id = ANY($1::uuid[])", [[r1, r2]])).rows[0].n, 0);
  await flags();
});

test("races: tenant first → confirm, reject and bank-match approve refuse with the approved staff line; staff first → the tenant gets confirmed/rejected; nothing double-counted", async () => {
  await flags();
  for (const writer of ["confirm", "reject", "approve"] as const) {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500);
    let suggestion: string | null = null;
    if (writer === "approve") {
      const account = (await db.query<{ id: string }>("INSERT INTO bank_accounts(org_id,nickname,bank_name,currency) VALUES($1,'Synthetic','Synthetic','TWD') RETURNING id::text", [ORG_ID])).rows[0].id;
      const file = (await db.query<{ id: string }>("INSERT INTO files(org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,'bank-imports',$2,'s.csv','text/csv',1,$3) RETURNING id::text", [ORG_ID, randomUUID(), USERS.admin])).rows[0].id;
      const imp = (await db.query<{ id: string }>("INSERT INTO bank_statement_imports(org_id,bank_account_id,file_id,status,uploaded_by) VALUES($1,$2,$3,'completed',$4) RETURNING id::text", [ORG_ID, account, file, USERS.admin])).rows[0].id;
      const bank = (await db.query<{ id: string }>("INSERT INTO bank_transactions(org_id,bank_account_id,import_id,row_number,posted_on,amount_minor,currency,raw,dedupe_hash,status) VALUES($1,$2,$3,1,'2090-04-03',50000,'TWD','{}'::jsonb,$4,'suggested') RETURNING id::text", [ORG_ID, account, imp, randomUUID()])).rows[0].id;
      suggestion = (await db.query<{ id: string }>("INSERT INTO bank_match_suggestions(org_id,bank_transaction_id,payment_id,score,reasons,status) VALUES($1,$2,$3,1,'{}'::jsonb,'suggested') RETURNING id::text", [ORG_ID, bank, r1])).rows[0].id;
    }
    const { h, r } = await heldChange(f.a.s, "withdraw", r1);
    assert.equal(r.status, "changed");
    const staffWrite = writer === "confirm" ? confirmPayment(staff.admin, r1) : writer === "reject" ? rejectPayment(staff.admin, r1, "Synthetic") : approveMatch(staff.admin, suggestion!);
    const settled = staffWrite.then(() => "ok", (e) => e);
    await waitForLockWait();
    await h.query("COMMIT");
    assert.equal(((await settled) as { key?: string }).key, "errors.paymentChangedByTenant", writer);
    assert.equal((await row(r1)).status, "withdrawn");
    assert.equal((await db.query<{ p: string }>("SELECT coalesce(sum(paid_minor),0)::text p FROM invoices WHERE lease_id=$1", [f.lease])).rows[0].p, "0");
  }
  // Staff first: a held confirm (row locked, status set) and a held reject; the tenant waits, then gets the race answer.
  for (const status of ["confirmed", "rejected"] as const) {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500);
    const h = new Client({ connectionString: process.env.DATABASE_URL }); holders.push(h); await h.connect(); await h.query("BEGIN");
    await h.query("SELECT 1 FROM payments WHERE id=$1 FOR UPDATE", [r1]);
    await h.query(`UPDATE payments SET status=$2::payment_status, confirmed_by=CASE WHEN $2='confirmed' THEN $3::uuid END, confirmed_at=CASE WHEN $2='confirmed' THEN now() END,
      rejected_reason=CASE WHEN $2='rejected' THEN 'Synthetic' END WHERE id=$1`, [r1, status, USERS.admin]);
    const tenantWrite = change(f.a.s, { kind: "edit", paymentId: r1, amountMajor: 600 }).then((x) => x, (e) => e);
    await waitForLockWait();
    await h.query("COMMIT");
    const out = await tenantWrite;
    if (status === "confirmed") assert.equal((out as { key?: string }).key, "errors.reportConfirmed");
    else assert.deepEqual(out, { state: "gone" });
    assert.equal((await db.query("SELECT count(*)::int n FROM payments WHERE replaces_payment_id=$1", [r1])).rows[0].n, 0, "no successor");
  }
});

test("NOWAIT (notification_center_v2 ON): confirm, reject and the real b009 decideBankMatch retry within the budget, then answer; past the budget the busy error with nothing written", async (t) => {
  await flags({ center: true });
  for (const writer of ["confirm", "reject", "b009"] as const) {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500);
    let bank: string | null = null;
    if (writer === "b009") {
      const account = (await db.query<{ id: string }>("INSERT INTO bank_accounts(org_id,nickname,bank_name,currency) VALUES($1,'Synthetic','Synthetic','TWD') RETURNING id::text", [ORG_ID])).rows[0].id;
      const file = (await db.query<{ id: string }>("INSERT INTO files(org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,'bank-imports',$2,'s.csv','text/csv',1,$3) RETURNING id::text", [ORG_ID, randomUUID(), USERS.admin])).rows[0].id;
      const imp = (await db.query<{ id: string }>("INSERT INTO bank_statement_imports(org_id,bank_account_id,file_id,status,uploaded_by) VALUES($1,$2,$3,'completed',$4) RETURNING id::text", [ORG_ID, account, file, USERS.admin])).rows[0].id;
      bank = (await db.query<{ id: string }>("INSERT INTO bank_transactions(org_id,bank_account_id,import_id,row_number,posted_on,amount_minor,currency,raw,dedupe_hash,status) VALUES($1,$2,$3,1,'2090-04-03',50000,'TWD','{}'::jsonb,$4,'unmatched') RETURNING id::text", [ORG_ID, account, imp, randomUUID()])).rows[0].id;
    }
    const run = () => writer === "confirm" ? confirmPayment(staff.admin, r1) : writer === "reject" ? rejectPayment(staff.admin, r1, "Synthetic")
      : decideBankMatch(staff.admin, { bankId: bank!, paymentId: r1, decision: "match", reason: "confirmed_amount" });
    // Within the budget: the holder commits as soon as the first 55P03 has been seen.
    const { h } = await heldChange(f.a.s, "withdraw", r1);
    const original = Client.prototype.query; let busy = 0;
    t.mock.method(Client.prototype, "query", (async function (this: Client, ...args: unknown[]) {
      try { return await (original as (...a: unknown[]) => Promise<unknown>).apply(this, args); }
      catch (e) { if ((e as { code?: string }).code === "55P03" && this !== h && busy++ === 0) await (original as (s: string) => Promise<unknown>).call(h, "COMMIT"); throw e; }
    }) as Client["query"]);
    const out = await run().then(() => "ok", (e) => e);
    t.mock.restoreAll();
    assert.ok(busy >= 1, `${writer}: the NOWAIT path was hit`);
    if (writer === "b009") assert.equal((out as Error).message, "Bank matching unavailable", "b009 keeps its public failure");
    else assert.equal((out as { key?: string }).key, "errors.paymentChangedByTenant", writer);
    assert.equal((await row(r1)).status, "withdrawn");
    // Past the budget: the holder never lets go while the writer runs.
    const r2 = await report(f.a.s, f.lease, 500);
    const { h: h2 } = await heldChange(f.a.s, "withdraw", r2);
    const before = { rows: await writes(f.lease), audit: await audits() };
    const run2 = writer === "confirm" ? confirmPayment(staff.admin, r2) : writer === "reject" ? rejectPayment(staff.admin, r2, "Synthetic")
      : decideBankMatch(staff.admin, { bankId: bank!, paymentId: r2, decision: "match", reason: "confirmed_amount" });
    const busyOut = await run2.then(() => "ok", (e) => e);
    await h2.query("ROLLBACK");
    if (writer === "b009") assert.equal((busyOut as Error).message, "Bank matching unavailable");
    else assert.ok(code("55P03")(busyOut), `${writer}: today's busy error`);
    assert.deepEqual(await writes(f.lease), before.rows); assert.equal(await audits(), before.audit);
  }
  await flags();
});

test("implicit invoice locks: withdrawing or editing R1 while staff confirm R2 on the same lease — no deadlock, one consistent cap, totals reconcile", async () => {
  await flags();
  for (let i = 0; i < 4; i++) {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500), r2 = await report(f.b.s, f.lease, 500);
    const [x, y] = await Promise.all([i % 2 ? change(f.a.s, { kind: "withdraw", paymentId: r1 }) : change(f.a.s, { kind: "edit", paymentId: r1, amountMajor: 1500 }), confirmPayment(staff.admin, r2)]);
    assert.equal(x.state, "changed"); assert.equal(y.status, "confirmed");
    const t = (await db.query<{ paid: string; pending: string; total: string }>(`SELECT (SELECT sum(paid_minor) FROM invoices WHERE lease_id=$1)::text paid,
      (SELECT coalesce(sum(amount_minor),0) FROM payments WHERE lease_id=$1 AND status='submitted')::text pending, (SELECT sum(total_minor) FROM invoices WHERE lease_id=$1)::text total`, [f.lease])).rows[0];
    assert.equal(t.paid, "50000");
    assert.ok(BigInt(t.paid) + BigInt(t.pending) <= BigInt(t.total), JSON.stringify(t));
  }
});

test("tenant competition: an edit against a concurrent new report, two edits of one report, an edit against a withdraw", async () => {
  await flags();
  const f = await lease();
  const r1 = await report(f.a.s, f.lease, 500); // rest 150,000
  const outcomes = await Promise.all([
    change(f.a.s, { kind: "edit", paymentId: r1, amountMajor: 1500 }).then(() => "edit", (e) => (e as { key?: string }).key),
    report(f.b.s, f.lease, 1000).then(() => "report", (e) => (e as { key?: string }).key),
  ]);
  assert.equal(outcomes.filter(o => o === "edit" || o === "report").length, 1, JSON.stringify(outcomes));
  assert.ok(outcomes.includes("errors.amountOverUnreported"));
  const pending = (await db.query<{ p: string }>("SELECT coalesce(sum(amount_minor),0)::text p FROM payments WHERE lease_id=$1 AND status='submitted'", [f.lease])).rows[0].p;
  assert.ok(BigInt(pending) <= BigInt(200000));
  for (const other of ["edit", "withdraw"] as const) {
    const g = await lease();
    const r = await report(g.a.s, g.lease, 500);
    const both = await Promise.all([change(g.a.s, { kind: "edit", paymentId: r, amountMajor: 600 }),
      other === "edit" ? change(g.a.s, { kind: "edit", paymentId: r, amountMajor: 700 }) : change(g.a.s, { kind: "withdraw", paymentId: r })]);
    assert.deepEqual(both.map(x => x.state).sort(), ["changed", "gone"], other);
    assert.ok((await db.query<{ n: number }>("SELECT count(*)::int n FROM payments WHERE replaces_payment_id=$1", [r])).rows[0].n <= 1);
  }
});

test("row attribution: the helper matches the 收款 reader's billRows for every pending report", async () => {
  await flags();
  const f = await lease();
  await report(f.a.s, f.lease, 300); await report(f.b.s, f.lease, 300);
  for (const month of ["2090-04-01", "2090-05-01", new Date().toISOString().slice(0, 8) + "01"]) {
    const rows = (await db.query<{ id: string; billRows: { leaseId: string; month: string }[] }>(REPORTS_LIST_SQL_FOR_TEST, [ORG_ID, month, new Date().toISOString(), null, null, null, 1000])).rows;
    for (const r of rows) {
      const helper = (await db.query<{ lease_id: string; m: string }>("SELECT lease_id::text, to_char(bill_month,'YYYY-MM') m FROM app.b117_report_bill_rows($1,$2) ORDER BY 2,1", [ORG_ID, r.id])).rows;
      assert.deepEqual(helper.map(x => ({ leaseId: x.lease_id, month: x.m })), r.billRows, `${month} ${r.id}`);
    }
  }
});

test("B-124 S2a parity: the row helper follows the 收款 reader's population — a written_off bill is never attributed; an ended lease only with lease_end_invoices ON", async () => {
  await flags();
  const leaseEnd = async (on: boolean) => {
    await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',CASE WHEN $1 THEN jsonb_build_array($2::text) ELSE '[]'::jsonb END) WHERE key='lease_end_invoices'`, [on, ORG_ID]);
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('lease_end_invoices',$2::boolean) WHERE id=$1", [ORG_ID, on]);
  };
  /** Fixture only (as b124-bill-stop's forceStatus): set a status with triggers off. */
  const force = async (sql: string, params: unknown[]) => {
    await db.query("BEGIN");
    try { await db.query("SET LOCAL session_replication_role = replica"); await db.query(sql, params); await db.query("COMMIT"); }
    catch (e) { await db.query("ROLLBACK"); throw e; }
  };
  const helper = async (id: string) => (await db.query<{ lease_id: string; m: string }>(
    "SELECT lease_id::text, to_char(bill_month,'YYYY-MM') m FROM app.b117_report_bill_rows($1,$2) ORDER BY 2,1", [ORG_ID, id])).rows.map(x => ({ leaseId: x.lease_id, month: x.m }));
  const reader = async (on: boolean, month: string, id: string) => (await db.query<{ id: string; billRows: { leaseId: string; month: string }[] }>(
    on ? B124_REPORTS_LIST_SQL_FOR_TEST : REPORTS_LIST_SQL_FOR_TEST, [ORG_ID, month, new Date().toISOString(), null, null, null, 100000])).rows.find(r => r.id === id)?.billRows;
  try {
    // A written_off April bill: the report's row is May, whatever the flag (S2a's base text excludes written_off too).
    const f = await lease();
    await force("UPDATE invoices SET status='written_off' WHERE id=$1", [f.april]);
    const r = await report(f.a.s, f.lease, 300);
    for (const on of [false, true]) {
      await leaseEnd(on);
      assert.deepEqual(await helper(r), [{ leaseId: f.lease, month: "2090-05" }], `written_off, lease_end_invoices ${on}`);
      assert.deepEqual(await reader(on, "2090-05-01", r), [{ leaseId: f.lease, month: "2090-05" }], `the reader agrees (${on})`);
    }
    // A report sent while the lease was active; the lease then ended with April still open.
    const g = await lease();
    const r2 = await report(g.a.s, g.lease, 300);
    await force("UPDATE leases SET status='ended' WHERE id=$1", [g.lease]);
    await leaseEnd(false);
    assert.deepEqual(await helper(r2), [], "OFF: an ended lease is outside the population");
    assert.deepEqual(await reader(false, "2090-04-01", r2), [], "and the OFF reader lists it with no bill row (其他回報)");
    await leaseEnd(true);
    assert.deepEqual(await helper(r2), [{ leaseId: g.lease, month: "2090-04" }], "ON: the lease-end bill row");
    assert.deepEqual(await reader(true, "2090-04-01", r2), [{ leaseId: g.lease, month: "2090-04" }], "the ON reader agrees");
  } finally {
    await leaseEnd(false);
    await db.query("UPDATE organizations SET feature_flags=feature_flags - 'lease_end_invoices' WHERE id=$1", [ORG_ID]);
  }
});

test("AC9b: the withdrawn line through the real reader — two-month regression, counter-case, 7 days, unmatched, OFF→ON, serialized order through a later confirm and reject", async () => {
  await flags();
  const force = async (sql: string, params: unknown[]) => {
    await db.query("BEGIN");
    try { await db.query("SET LOCAL session_replication_role = replica"); await db.query(sql, params); await db.query("COMMIT"); }
    catch (e) { await db.query("ROLLBACK"); throw e; }
  };
  const at = async (paymentId: string) => new Date((await db.query<{ t: string }>("SELECT tenant_changed_at::text t FROM payments WHERE id=$1", [paymentId])).rows[0].t);
  const day = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
  // Two-month regression: R1 on April, withdrawn; April then cleared; R2 two days later is May's. April's notice stays.
  {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500);
    await change(f.a.s, { kind: "withdraw", paymentId: r1 });
    const w = await at(r1);
    await recordPayment(staff.admin, { leaseId: f.lease, amountMajor: 1000, paidOn: "2090-04-02", last5: "11111", reference: "" });
    await report(f.a.s, f.lease, 500);
    const april = await notices(staff.admin, "2090-04", day(w, 2)), may = await notices(staff.admin, "2090-05", day(w, 2));
    assert.ok(april.withdrawn[f.lease], "April keeps its notice");
    assert.equal(may.withdrawn[f.lease], undefined);
    assert.ok((await notices(staff.admin, "2090-04", day(w, 6))).withdrawn[f.lease], "day 6");
    assert.equal((await notices(staff.admin, "2090-04", day(w, 8))).withdrawn[f.lease], undefined, "day 8");
  }
  // Counter-case: April still unpaid, the next report is April's → the notice goes.
  {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500);
    await change(f.a.s, { kind: "withdraw", paymentId: r1 });
    const w = await at(r1);
    assert.ok((await notices(staff.admin, "2090-04", day(w, 1))).withdrawn[f.lease]);
    await report(f.b.s, f.lease, 500);
    assert.equal((await notices(staff.admin, "2090-04", day(w, 1))).withdrawn[f.lease], undefined);
  }
  // A later report captured as unmatched (其他回報: no row) never suppresses; a withdrawn 其他回報 gives no notice.
  {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500);
    await change(f.a.s, { kind: "withdraw", paymentId: r1 });
    const w = await at(r1);
    await force("UPDATE invoices SET status='void', void_reason='Synthetic' WHERE lease_id=$1", [f.lease]);
    await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status) SELECT org_id,property_id,lease_id,$2,'TWD','2090-06-05','open' FROM invoices WHERE id=$1`, [f.april, randomUUID()]);
    const inv = (await db.query<{ id: string }>("SELECT id::text FROM invoices WHERE lease_id=$1 AND status='open'", [f.lease])).rows[0].id;
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','No period',100000,100000)", [ORG_ID, inv]);
    const later = await report(f.a.s, f.lease, 500);
    assert.deepEqual((await db.query("SELECT kind FROM app.b117_report_captures WHERE payment_id=$1", [later])).rows, [{ kind: "sent" }]);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b117_report_capture_rows WHERE payment_id=$1", [later])).rows[0].n, 0, "captured, unmatched");
    assert.ok((await notices(staff.admin, "2090-04", day(w, 1))).withdrawn[f.lease], "unmatched never suppresses");
    await change(f.a.s, { kind: "withdraw", paymentId: later });
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b117_report_capture_rows WHERE payment_id=$1 AND kind='withdrawn'", [later])).rows[0].n, 0, "a withdrawn 其他回報: no row");
    for (const m of ["2090-05", "2090-06"]) assert.equal((await notices(staff.admin, m, day(w, 1))).withdrawn[f.lease], undefined, m);
  }
  // OFF→ON: withdraw April; brand_v3 OFF; clear April; report May (not captured); ON again within 7 days → April stays.
  {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500);
    await change(f.a.s, { kind: "withdraw", paymentId: r1 });
    const w = await at(r1);
    await flags({ v3: false });
    await recordPayment(staff.admin, { leaseId: f.lease, amountMajor: 1000, paidOn: "2090-04-02", last5: "11111", reference: "" });
    const may = await report(f.a.s, f.lease, 500);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b117_report_captures WHERE payment_id=$1", [may])).rows[0].n, 0, "not captured");
    await flags();
    assert.ok((await notices(staff.admin, "2090-04", day(w, 3))).withdrawn[f.lease], "a not-captured report never suppresses");
  }
  // Serialized order: T2 starts before the withdraw (earlier submitted_at), waits, and inserts after it on April's row.
  for (const then of ["confirm", "reject"] as const) {
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 500);
    const t2 = await held(f.b.s); await t2.query("SET LOCAL ROLE authenticated");
    await t2.query("SELECT now()"); // fixes T2's transaction start
    await new Promise(r => setTimeout(r, 20));
    await change(f.a.s, { kind: "withdraw", paymentId: r1 });
    const w = await at(r1);
    // F20: co-tenant B can no longer read A's payment row under RLS, so the fixture reads it as the owner.
    const src = (await db.query<{ org_id: string; property_id: string; lease_id: string; currency: string; paid_on: string; method: string }>(
      "SELECT org_id::text, property_id::text, lease_id::text, currency, paid_on::text, method FROM payments WHERE id=$1", [r1])).rows[0];
    const id = (await t2.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
      VALUES ($1,$2,$3,$4,$5,40000,$6,$7,'22222','submitted','tenant_portal',$8) RETURNING id::text`,
      [src.org_id, src.property_id, src.lease_id, f.b.contact, src.currency, src.paid_on, src.method, f.b.s.userId])).rows[0].id;
    await t2.query("COMMIT");
    const seq = (await db.query<{ submitted: boolean; later: boolean }>(`SELECT (SELECT submitted_at FROM payments WHERE id=$2) < (SELECT tenant_changed_at FROM payments WHERE id=$1) submitted,
      (SELECT event_seq FROM app.b117_report_captures WHERE payment_id=$2 AND kind='sent') > (SELECT event_seq FROM app.b117_report_captures WHERE payment_id=$1 AND kind='withdrawn') later`, [r1, id])).rows[0];
    assert.deepEqual(seq, { submitted: true, later: true }, "earlier submitted_at, later serialized event");
    assert.equal((await notices(staff.admin, "2090-04", day(w, 1))).withdrawn[f.lease], undefined, "suppressed by the later event");
    if (then === "confirm") await confirmPayment(staff.admin, id); else await rejectPayment(staff.admin, id, "Synthetic");
    assert.equal((await notices(staff.admin, "2090-04", day(w, 1))).withdrawn[f.lease], undefined, `still suppressed after the ${then}`);
  }
  // Converse: a report captured before the withdraw never suppresses it.
  {
    const f = await lease();
    await report(f.b.s, f.lease, 300);
    const r1 = await report(f.a.s, f.lease, 500);
    await change(f.a.s, { kind: "withdraw", paymentId: r1 });
    assert.ok((await notices(staff.admin, "2090-04", day(await at(r1), 1))).withdrawn[f.lease]);
  }
});

test("B1 (r2): the notice read path — admin, manager and accountant through the real reader; maintenance, another org, a mismatched pin and a revoked session refused; captures unreadable to app roles", async () => {
  await flags();
  const f = await lease();
  const r1 = await report(f.a.s, f.lease, 500);
  await change(f.a.s, { kind: "withdraw", paymentId: r1 });
  const now = new Date(Date.now() + 86_400_000);
  for (const role of ["admin", "manager", "accountant"] as const) assert.ok((await notices(staff[role], "2090-04", now)).withdrawn[f.lease], role);
  await assert.rejects(notices(staff.maintenance, "2090-04", now));
  const call = async (user: string, session: string, pin: string, org = ORG_ID) => {
    const h = new Client({ connectionString: process.env.DATABASE_URL }); holders.push(h); await h.connect(); await h.query("BEGIN");
    try {
      await h.query("SELECT set_config('request.jwt.claim.sub',$1,true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)", [user, pin]);
      await h.query("SET LOCAL ROLE service_role");
      return await h.query("SELECT * FROM app.b117_withdrawn_notices($1,$1,'live',$2,'2090-04-01',now()+interval '1 day')", [org, session]);
    } finally { await h.query("ROLLBACK").catch(() => undefined); }
  };
  assert.equal((await call(USERS.admin, staff.admin.sessionId, ORG_ID)).rowCount! >= 1, true);
  const coast = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [coast, USERS.coastAdmin, randomUUID()]);
  await assert.rejects(call(USERS.coastAdmin, coast, ORG_ID), code("42501"), "a staff member of another org");
  await assert.rejects(call(USERS.admin, staff.admin.sessionId, randomUUID()), code("42501"), "pin differs from p_org");
  const revoked = await staffSession("admin");
  await db.query("UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1", [revoked.sessionId]);
  await assert.rejects(call(USERS.admin, revoked.sessionId, ORG_ID), code("42501"));
  await assert.rejects(notices(revoked, "2090-04", now));
  const h = await held(staff.admin); await h.query("SET LOCAL ROLE authenticated");
  await assert.rejects(h.query("SELECT * FROM app.b117_report_captures LIMIT 1"));
  await h.query("ROLLBACK");
  const h2 = await held(staff.admin); await h2.query("SET LOCAL ROLE authenticated");
  await assert.rejects(h2.query("SELECT * FROM app.b117_withdrawn_notices($1,$1,'live',$2,'2090-04-01',now())", [ORG_ID, staff.admin.sessionId]));
  await h2.query("ROLLBACK");
  // Q35: the edited line's time for a pending successor; none once it is confirmed or rejected.
  const r2 = await report(f.a.s, f.lease, 500);
  const e = await change(f.a.s, { kind: "edit", paymentId: r2, amountMajor: 600 });
  if (e.state !== "changed") throw new Error("edit failed");
  const lines = await moneyMonthChangeLines(staff.admin, { month: "2090-04", reportIds: [e.newPaymentId!, r1] });
  assert.deepEqual(Object.keys(lines.edited), [e.newPaymentId]);
  await confirmPayment(staff.admin, e.newPaymentId!);
  assert.deepEqual((await moneyMonthChangeLines(staff.admin, { month: "2090-04", reportIds: [e.newPaymentId!] })).edited, {});
});

test("readers: 繳款 stays ready with withdrawn and replaced rows; redo and P2 are main's (PR-060 a: the Q7 refinement is dropped); flag-OFF paging visits every row once", async () => {
  await flags();
  const f = await lease();
  const r0 = await report(f.a.s, f.lease, 500);
  await rejectPayment(staff.admin, r0, "Synthetic: not received");
  const p2 = async () => (await db.query<{ id: string }>(`${PAYMENT_TURN_MATTERS_SQL} SELECT id::text FROM matters WHERE rule='P2'`, [ORG_ID])).rows.map(r => r.id);
  let view = await tenantPayView(f.a.s, f.lease);
  assert.equal(view.state, "ready"); if (view.state !== "ready") return;
  assert.ok(view.redo, "four-status data: the TEN-51 redo is unchanged"); assert.ok((await p2()).includes(r0));
  const r1 = await report(f.a.s, f.lease, 500);
  const e = await change(f.a.s, { kind: "edit", paymentId: r1, amountMajor: 400 });
  if (e.state !== "changed") throw new Error("edit failed");
  await change(f.a.s, { kind: "withdraw", paymentId: e.newPaymentId! });
  view = await tenantPayView(f.a.s, f.lease);
  assert.equal(view.state, "ready"); if (view.state !== "ready") return;
  assert.ok(view.redo, "PR-060 a: redo stays main's rule (latest refusal, nothing pending); a withdrawal does not change it");
  assert.ok((await p2()).includes(r0), "and so does the staff P2 turn");
  assert.equal(view.pay.canReport, true, "「回報已繳」 returns");
  const statuses = view.history.flatMap(l => l.reports.map(r => r.status)).sort();
  assert.deepEqual(statuses, ["rejected", "replaced", "withdrawn"]);
  assert.equal(view.editEnabled, true);
  // Flag-OFF paging across mixed rows (the shared reader's SQL is unchanged): every row exactly once.
  const g = await lease();
  await flags({ v3: false });
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) ids.push((await db.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by,submitted_at)
    VALUES($1,(SELECT property_id FROM leases WHERE id=$2),$2,$3,'TWD',100,'2090-04-03','bank_transfer','12345','submitted','tenant_portal',$4,clock_timestamp()) RETURNING id::text`, [ORG_ID, g.lease, g.a.contact, g.a.s.userId])).rows[0].id);
  for (const id of ids.filter((_, i) => i % 3 === 0)) {
    await db.query("BEGIN"); await db.query("SELECT set_config('app.b117_change',$1,true)", [id]);
    await db.query("UPDATE payments SET status='withdrawn', tenant_changed_at=clock_timestamp() WHERE id=$1", [id]); await db.query("COMMIT");
  }
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const h = await tenantPaymentHistory(g.a.s, g.lease, { view: "current", ...(cursor ? { cursor } : {}) });
    assert.equal(h.state, "ready"); if (h.state !== "ready") return;
    seen.push(...h.reports.map(r => r.id));
    if (!h.nextCursor) break;
    cursor = h.nextCursor;
  }
  assert.deepEqual([...seen].sort(), [...ids].sort());
  await flags();
});

test("Codex code r1 SHOULD: the legacy /m/bank suggestions (listMatches) never list a withdrawn or replaced report; a live one stays listed", async () => {
  await flags();
  const f = await lease();
  const suggest = async (paymentId: string, amountMinor: number) => {
    const account = (await db.query<{ id: string }>("INSERT INTO bank_accounts(org_id,nickname,bank_name,currency) VALUES($1,'Synthetic','Synthetic','TWD') RETURNING id::text", [ORG_ID])).rows[0].id;
    const file = (await db.query<{ id: string }>("INSERT INTO files(org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,'bank-imports',$2,'s.csv','text/csv',1,$3) RETURNING id::text", [ORG_ID, randomUUID(), USERS.admin])).rows[0].id;
    const imp = (await db.query<{ id: string }>("INSERT INTO bank_statement_imports(org_id,bank_account_id,file_id,status,uploaded_by) VALUES($1,$2,$3,'completed',$4) RETURNING id::text", [ORG_ID, account, file, USERS.admin])).rows[0].id;
    const bank = (await db.query<{ id: string }>("INSERT INTO bank_transactions(org_id,bank_account_id,import_id,row_number,posted_on,amount_minor,currency,raw,dedupe_hash,status) VALUES($1,$2,$3,1,'2090-04-03',$4,'TWD','{}'::jsonb,$5,'suggested') RETURNING id::text", [ORG_ID, account, imp, amountMinor, randomUUID()])).rows[0].id;
    return (await db.query<{ id: string }>("INSERT INTO bank_match_suggestions(org_id,bank_transaction_id,payment_id,score,reasons,status) VALUES($1,$2,$3,1,'{}'::jsonb,'suggested') RETURNING id::text", [ORG_ID, bank, paymentId])).rows[0].id;
  };
  const live = await report(f.a.s, f.lease, 100), gone = await report(f.a.s, f.lease, 200), edited = await report(f.a.s, f.lease, 300);
  const [sLive, sGone, sEdited] = [await suggest(live, 10000), await suggest(gone, 20000), await suggest(edited, 30000)];
  const listed = async () => new Set((await listMatches(staff.admin)).map(m => m.id));
  const before = await listed();
  assert.ok(before.has(sLive) && before.has(sGone) && before.has(sEdited), "all three are offered while pending");
  await change(f.a.s, { kind: "withdraw", paymentId: gone });
  await change(f.a.s, { kind: "edit", paymentId: edited, amountMajor: 250 });
  const after = await listed();
  assert.ok(after.has(sLive), "a live report's suggestion stays listed");
  assert.equal(after.has(sGone), false, "a withdrawn report is not offered");
  assert.equal(after.has(sEdited), false, "a replaced report is not offered");
  assert.equal((await db.query("SELECT status::text s FROM bank_match_suggestions WHERE id=$1", [sGone])).rows[0].s, "suggested", "read-only: nothing is written");
});

test("payment review 2 / PR-056 a + B001-S3-flags: org brand_v2 OFF cannot be stored with brand_v3 ON; with both OFF and BRAND_V2 unset nothing is written, captured or audited; BRAND_V2 alone does not restore it, the org flags do", async () => {
  const savedEnv = process.env.BRAND_V2;
  try {
    delete process.env.BRAND_V2;
    await flags();
    const f = await lease();
    const r1 = await report(f.a.s, f.lease, 300);
    // B001-S3-flags: brand_v3 ON with org brand_v2 OFF is refused by the organizations CHECK; v2 OFF means v3 OFF.
    await assert.rejects(flags({ v2: false }), code("23514"));
    await flags({ v2: false, v3: false });
    const snapshot = async () => ({
      rows: await writes(f.lease), audit: await audits(),
      captures: (await db.query<{ n: number }>("SELECT count(*)::int n FROM app.b117_report_captures")).rows[0].n,
      rows2: (await db.query<{ n: number }>("SELECT count(*)::int n FROM app.b117_report_capture_rows")).rows[0].n,
      changes: (await db.query<{ n: number }>("SELECT count(*)::int n FROM app.b117_report_changes")).rows[0].n,
    });
    const before = await snapshot();
    for (const kind of ["withdraw", "edit"] as const)
      await assert.rejects(change(f.a.s, { kind, paymentId: r1, amountMajor: 200 }), key("errors.notFound"), `${kind} through the app`);
    // The gateway itself (as if called past the TS gate) answers disabled for env v2 OFF, and writes nothing.
    for (const kind of ["withdraw", "edit"] as const) {
      const { h, r } = await heldChange(f.a.s, kind, r1, kind === "edit" ? 20000 : null, false);
      await h.query("COMMIT");
      assert.deepEqual(r, { status: "disabled" }, kind);
    }
    assert.deepEqual(await snapshot(), before, "no write, no capture, no audit");
    assert.equal((await row(r1)).status, "submitted");
    // A new tenant report in this state is stored (the B-087 legacy rule applies) but never captured.
    const r2 = (await db.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
      SELECT org_id,property_id,lease_id,payer_contact_id,currency,100,paid_on,method,'12345','submitted','tenant_portal',submitted_by FROM payments WHERE id=$1 RETURNING id::text`, [r1])).rows[0].id;
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int n FROM app.b117_report_captures WHERE payment_id=$1", [r2])).rows[0].n, 0, "unknown env v2 is OFF: no capture");
    const viaApp = await report(f.b.s, f.lease, 1);
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int n FROM app.b117_report_captures WHERE payment_id=$1", [viaApp])).rows[0].n, 0, "recordPayment with BRAND_V2 unset: no capture");
    // BRAND_V2 alone no longer makes Brand 3 effective: org brand_v3 is OFF with org brand_v2 (B001-S3-flags).
    process.env.BRAND_V2 = "true";
    const viaEnv = await report(f.b.s, f.lease, 1);
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int n FROM app.b117_report_captures WHERE payment_id=$1 AND kind='sent'", [viaEnv])).rows[0].n, 0, "BRAND_V2 alone: not captured");
    await assert.rejects(change(f.a.s, { kind: "withdraw", paymentId: r1 }), key("errors.notFound"), "BRAND_V2 alone: the writer still refuses");
    // The organization's own flags restore it.
    await flags();
    assert.equal((await change(f.a.s, { kind: "withdraw", paymentId: r1 })).state, "changed", "org brand_v2 and brand_v3 ON: the writer admits it");
  } finally {
    if (savedEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedEnv;
    await flags();
  }
});

const capturesOf = async (paymentId: string) => (await db.query<{ n: number }>("SELECT count(*)::int n FROM app.b117_report_captures WHERE payment_id=$1 AND kind='sent'", [paymentId])).rows[0].n;

test("PR-058 a + B001-S3-flags: a tenant-role session that sets any session setting, then inserts a report, gets no capture; BRAND_V2 alone captures nothing; an org with both flags is captured exactly once", async () => {
  const savedEnv = process.env.BRAND_V2;
  try {
    delete process.env.BRAND_V2;
    // Brand 3 OFF by the org's own flags. B001-S3-flags: the env-only org (brand_v3 ON without org brand_v2) can no
    // longer be stored, so org brand_v2 OFF comes with brand_v3 OFF.
    await flags({ v2: false, v3: false });
    const f = await lease();
    const seed = (await db.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
      VALUES($1,(SELECT property_id FROM leases WHERE id=$2),$2,$3,'TWD',100,'2090-04-03','bank_transfer','12345','submitted','tenant_portal',$4) RETURNING id::text`, [ORG_ID, f.lease, f.a.contact, f.a.s.userId])).rows[0].id;
    const h = await held(f.a.s); await h.query("SET LOCAL ROLE authenticated");
    for (const [k, v] of [["app.b117_env_v2", "true"], ["app.brand_v2", "true"], ["request.jwt.claim.role", "service_role"], ["b117.anything", "on"]])
      await h.query("SELECT set_config($1, $2, true)", [k, v]);
    const forged = (await h.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
      SELECT org_id,property_id,lease_id,payer_contact_id,currency,100,paid_on,method,'12345','submitted','tenant_portal',submitted_by FROM payments WHERE id=$1 RETURNING id::text`, [seed])).rows[0].id;
    await assert.rejects(h.query("SELECT app.b117_capture_report($1,$2,true)", [ORG_ID, forged]), "the server capture function is not callable by the tenant role");
    await h.query("ROLLBACK");
    const h2 = await held(f.a.s); await h2.query("SET LOCAL ROLE authenticated");
    await h2.query("SELECT set_config('app.b117_env_v2', 'true', true)");
    const forged2 = (await h2.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
      SELECT org_id,property_id,lease_id,payer_contact_id,currency,100,paid_on,method,'12345','submitted','tenant_portal',submitted_by FROM payments WHERE id=$1 RETURNING id::text`, [seed])).rows[0].id;
    await h2.query("COMMIT");
    assert.equal(await capturesOf(forged2), 0, "a client-set session value never turns capture on");
    assert.equal(await capturesOf(seed), 0);
    // The server path: BRAND_V2 on with the org flags OFF → nothing is captured (env alone is not Brand 3 any more).
    process.env.BRAND_V2 = "true";
    const viaServer = await report(f.b.s, f.lease, 1);
    assert.equal(await capturesOf(viaServer), 0, "BRAND_V2 alone: not captured through the server path");
    // An org with its own brand_v2 and brand_v3 and the server's BRAND_V2: the trigger captures, the server call adds nothing.
    await flags();
    const both = await report(f.b.s, f.lease, 1);
    assert.equal(await capturesOf(both), 1, "never twice");
    const edited = await change(f.b.s, { kind: "edit", paymentId: both, amountMajor: 2 });
    if (edited.state !== "changed") throw new Error("edit failed");
    assert.equal(await capturesOf(edited.newPaymentId!), 1, "the edit successor is captured once too");
  } finally {
    if (savedEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedEnv;
    await flags();
  }
});


test("PR-061 a: readers show withdrawn/replaced truthfully whatever the flag (item OFF, effective v2 OFF, ON); the actions alone are gated", async () => {
  const savedEnv = process.env.BRAND_V2;
  try {
    delete process.env.BRAND_V2;
    await flags();
    const f = await lease(), g = await lease(); // separate leases: a later report on the same row would suppress the notice
    const w = await report(f.a.s, f.lease, 300), e = await report(g.a.s, g.lease, 300);
    await change(f.a.s, { kind: "withdraw", paymentId: w });
    const edited = await change(g.a.s, { kind: "edit", paymentId: e, amountMajor: 200 });
    if (edited.state !== "changed") throw new Error("edit failed");
    const now = new Date(Date.now() + 86_400_000);
    // B001-S3-flags: org brand_v2 OFF can only be stored with brand_v3 OFF.
    for (const state of [{}, { item: false }, { v2: false, v3: false }] as const) {
      await flags(state);
      const label = JSON.stringify(state);
      // Effective v2 OFF: the v3 pages are not served at all (the legacy pages are), so only the legacy labels apply.
      const v3Served = !("v2" in state);
      const lines = await moneyMonthChangeLines(staff.admin, { month: "2090-04", reportIds: [edited.newPaymentId!] }, { now: () => now });
      assert.equal(Boolean(lines.withdrawn[f.lease] && lines.edited[edited.newPaymentId!]), v3Served, `${label}: staff 來源 lines shown wherever the v3 page is served`);
      for (const [t, leaseId, gone] of [[f.a.s, f.lease, w], [g.a.s, g.lease, e]] as const) {
        const view = await tenantPayView(t, leaseId);
        // The 繳款 reader itself is not brand-gated (its page is); its output is truthful either way.
        if (view.state !== "ready") assert.fail(`${label}: v3 繳款 ${view.state}`);
        else {
          const html = renderToStaticMarkup(React.createElement(TenantPayV3, { view, locale: "zh-TW", place: "P", company: "安居物業", brand: "租多啦" }));
          assert.ok(view.history.some(l => l.reports.some(r => r.id === gone)), `${label}: the B-117 report is listed`);
          assert.match(html, gone === w ? /已撤回[^]*已撤回，不計入已繳。/ : /已修改/, `${label}: with its neutral label`);
          assert.equal(/tenant-report-actions/.test(html), view.editEnabled === true && (view.ownPending ?? []).length > 0, `${label}: 修改／撤回 only when the gate is ON (and something is pending)`);
        }
        // The flag-OFF legacy page and the legacy staff list label it too.
        const legacy = await tenantPaymentHistory(t, leaseId, { view: "current" });
        assert.equal(legacy.state, "ready"); if (legacy.state !== "ready") return;
        assert.ok(legacy.reports.some(r => r.id === gone));
        assert.equal(legacyCopy("zh-TW")[gone === w ? "withdrawn" : "replaced"], gone === w ? "已撤回" : "已修改", `${label}: legacy tenant label`);
      }
      assert.equal(statusKey("withdrawn"), "i_pay_withdrawn"); assert.equal(statusKey("replaced"), "i_pay_replaced");
    }
    // The actions: OFF → 404 before any write (b073 covers the actions; here the writer and its gateway).
    await flags({ item: false });
    const r = await report(f.b.s, f.lease, 100);
    await assert.rejects(change(f.b.s, { kind: "withdraw", paymentId: r }), key("errors.notFound"));
    assert.equal((await row(r)).status, "submitted");
  } finally {
    if (savedEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = savedEnv;
    await flags();
  }
});

test("PR-061 a money-sum safety: withdrawn and replaced never count as paid, confirmed or reducing what is owed — every money reader, flag ON and OFF", async () => {
  await flags();
  const f = await lease();
  // One confirmed payment so the sums are not trivially zero, plus three pending reports.
  const paid = await report(f.a.s, f.lease, 400);
  await confirmPayment(staff.admin, paid);
  const w = await report(f.a.s, f.lease, 300), e = await report(f.a.s, f.lease, 200), live = await report(f.b.s, f.lease, 100);
  const owner = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'Synthetic owner') RETURNING id::text", [ORG_ID])).rows[0].id;
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) SELECT org_id,property_id,$2,'2090-01-01' FROM leases WHERE id=$1", [f.lease, owner]);
  const sums = async () => {
    const inv = (await db.query<{ paid: string; balance: string }>("SELECT sum(paid_minor)::text paid, sum(balance_minor)::text balance FROM invoices WHERE lease_id=$1", [f.lease])).rows[0];
    const bills = await moneyMonthBills(staff.admin, { month: "2090-04" });
    const bill = bills.state === "ready" ? bills.rows.find(b => b.leaseId === f.lease) : undefined;
    // The 收款 report list's own SQL, unpaged (the page holds 50 and this org has many fixtures).
    const reportIds = (await db.query<{ id: string }>(REPORTS_LIST_SQL_FOR_TEST, [ORG_ID, "2090-04-01", new Date().toISOString(), null, null, null, 100000])).rows.map(r => r.id);
    const view = await tenantPayView(f.a.s, f.lease);
    const statement = await calculateStatement(db as never, ORG_ID, owner, "2090-04");
    const income = await incomeExpenseLines(staff.admin, { month: "2090-04" });
    const board = await bankBoard(staff.admin);
    const unmatched = await latestUnmatchedPayment(staff.admin);
    const ownerVisible = (await db.query<{ id: string }>("SELECT id::text FROM payments WHERE lease_id=$1 AND status='confirmed'", [f.lease])).rows.map(x => x.id);
    return {
      invoicePaid: inv.paid, invoiceBalance: inv.balance,
      billConfirmed: bill?.confirmedMinor, billRemaining: bill?.remainingMinor, billStatus: bill?.status,
      reportIds: reportIds.filter(id => [w, e, live].includes(id)).sort(),
      tenantPending: view.state === "ready" ? view.pay.pendingMinor : null, tenantRest: view.state === "ready" ? view.pay.restMinor : null,
      tenantCounted: view.state === "ready" ? view.history.reduce((n, l) => n + (["submitted", "confirmed"].includes(l.status) ? l.amountMinor ?? 0 : 0), 0) : null,
      statementPayments: statement.payments.map(p => p.id).sort(),
      incomeTotals: income.state === "ready" ? JSON.stringify(income.totals) : income.state,
      v3States: [bills.state, income.state],
      boardPayments: board ? board.payments.map(p => p.id).filter(id => [w, e, live].includes(id)).sort() : null,
      unmatchedAmount: unmatched?.amount_minor ?? null, ownerVisible,
    };
  };
  const before = await sums();
  await change(f.a.s, { kind: "withdraw", paymentId: w });
  const edited = await change(f.a.s, { kind: "edit", paymentId: e, amountMajor: 150 });
  if (edited.state !== "changed") throw new Error("edit failed");
  const successor = edited.newPaymentId!;
  // B001-S3-flags: org brand_v2 OFF can only be stored with brand_v3 OFF.
  for (const state of [{}, { item: false }, { v2: false, v3: false }] as const) {
    await flags(state);
    const after = await sums();
    const label = JSON.stringify(state);
    // Effective v2 OFF: the v3 staff readers (收款 bills, income report) are not served; the legacy readers below are.
    const v3Served = !("v2" in state);
    if (!v3Served) assert.deepEqual(after.v3States, ["off", "off"], `${label}: v3 staff readers not served`);
    // Confirmed money never moves: invoices, the 收款 row's confirmed/remaining, the owner statement, the income report.
    assert.equal(after.invoicePaid, before.invoicePaid, label); assert.equal(after.invoiceBalance, before.invoiceBalance, label);
    if (v3Served) { assert.equal(after.billConfirmed, before.billConfirmed, label); assert.equal(after.billRemaining, before.billRemaining, label); }
    assert.deepEqual(after.statementPayments, before.statementPayments, label);
    if (v3Served) assert.equal(after.incomeTotals, before.incomeTotals, label);
    assert.deepEqual(after.ownerVisible, [paid], `${label}: the owner (confirmed only) sees just the confirmed payment`);
    // Pending money: only live reports count (the withdrawn one freed its part; the replaced one counts as its successor).
    assert.deepEqual(after.reportIds, [live].sort(), `${label}: 收款 pending reports are the live ones (+ the successor below)`);
    assert.equal(after.tenantPending, 10000 + 15000, `${label}: 繳款 waiting = live + successor`);
    assert.equal(after.tenantRest, 200000 - 40000 - 25000, `${label}: rest = owed − live waiting`);
    assert.ok(!(after.boardPayments ?? []).includes(w) && !(after.boardPayments ?? []).includes(e), `${label}: never a bank-match candidate`);
    assert.notEqual(after.unmatchedAmount, "30000", `${label}: latestUnmatchedPayment never picks the withdrawn one`);
    // The B-087 unreported guard (itself brand_v3-only since B-087, so not under effective v2 OFF): the withdrawn part is
    // free again, the replaced one is not double-counted.
    if (v3Served) await assert.rejects(report(f.b.s, f.lease, 1350.01), key("errors.amountOverUnreported"), `${label}: one minor unit over rest is refused`);
  }
  await flags();
  assert.ok(successor);
});

test("PR-061 a: tenantPaymentHistory paging with many withdrawn reports never hides the TEN-51 redo reason", async () => {
  await flags();
  const f = await lease();
  const refused = await report(f.a.s, f.lease, 100);
  await rejectPayment(staff.admin, refused, "Synthetic: amount does not match");
  const ids: string[] = [];
  for (let i = 0; i < 55; i++) {
    const id = await report(f.a.s, f.lease, 1);
    await change(f.a.s, { kind: "withdraw", paymentId: id });
    ids.push(id);
  }
  // The shared reader's first page is full of withdrawn reports (truthfully listed); the rejection is on a later page.
  const first = await tenantPaymentHistory(f.a.s, f.lease, { view: "current" });
  assert.equal(first.state, "ready"); if (first.state !== "ready") return;
  assert.equal(first.reports.length, 50);
  assert.ok(first.reports.every(r => (r.status as string) === "withdrawn"), "the newest 50 are the withdrawn ones");
  assert.ok(!first.reports.some(r => r.id === refused), "the rejection is not on the first page");
  assert.ok(first.nextCursor, "paging continues to the rejection");
  // The v3 redo line reads the reason directly, not from that page.
  for (const state of [{}, { item: false }] as const) {
    await flags(state);
    const view = await tenantPayView(f.a.s, f.lease);
    assert.equal(view.state, "ready"); if (view.state !== "ready") return;
    assert.deepEqual(view.redo, { reason: "Synthetic: amount does not match" }, `${JSON.stringify(state)}: redo with its reason`);
  }
  await flags();
});

test("PR-062 a: direct SQL as the tenant, staff or service role, with the marker and every other setting set, cannot withdraw, replace or link a successor; the gateway still can", async () => {
  await flags({ item: false }); // flag OFF too: the guard, not the flag, is what refuses
  const f = await lease();
  await flags();
  const r1 = await report(f.a.s, f.lease, 500);
  await flags({ item: false });
  const successor = `INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,replaces_payment_id)
    SELECT org_id,property_id,lease_id,payer_contact_id,currency,100,paid_on,method,'submitted','tenant_portal',submitted_by,id FROM payments WHERE id=$1`;
  const attempts = [
    ["withdraw", "UPDATE payments SET status='withdrawn', tenant_changed_at=clock_timestamp() WHERE id=$1"],
    ["replace", "UPDATE payments SET status='replaced', tenant_changed_at=clock_timestamp() WHERE id=$1"],
    ["successor insert", successor],
  ] as const;
  const written: Record<string, number> = {};
  for (const [who, s, role] of [["tenant", f.a.s, "authenticated"], ["staff admin", staff.admin, "authenticated"], ["service role", f.a.s, "service_role"]] as const) {
    for (const [what, sql] of attempts) {
      const h = await held(s);
      await h.query(`SET LOCAL ROLE ${role}`);
      // Every setting the gateway sets, set by the caller: none of them is authority.
      await h.query("SELECT set_config('app.b117_change',$1,true), set_config('app.change_reason','b117_tenant_withdraw',true)", [r1]);
      written[`${who} ${what}`] = 0;
      try { written[`${who} ${what}`] = (await h.query(sql, [r1])).rowCount ?? 0; } catch (e) { assert.ok(code("42501")(e) || code("23514")(e) || /permission denied|row-level security/.test(String(e)), `${who} ${what}: ${String(e)}`); }
      await h.query("ROLLBACK");
    }
  }
  // Rows each direct statement wrote (inside its own rolled-back transaction): all zero.
  assert.deepEqual(written, Object.fromEntries(Object.keys(written).map(k => [k, 0])), "every direct attempt refused");
  assert.deepEqual(await row(r1), { status: "submitted", amount: "50000", replaces: null, changed: null }, "nothing written");
  assert.equal(Number((await db.query<{ n: string }>("SELECT count(*)::text n FROM payments WHERE replaces_payment_id=$1", [r1])).rows[0].n), 0, "no successor");
  // The gateway path still works (flag ON): edit links its successor, withdraw enters the terminal state.
  await flags();
  const edited = await change(f.a.s, { kind: "edit", paymentId: r1, amountMajor: 400 });
  assert.equal(edited.state, "changed");
  assert.equal((await row(r1)).status, "replaced");
  if (edited.state === "changed") {
    assert.equal((await row(edited.newPaymentId!)).replaces, r1);
    assert.equal((await change(f.a.s, { kind: "withdraw", paymentId: edited.newPaymentId! })).state, "changed");
    assert.equal((await row(edited.newPaymentId!)).status, "withdrawn");
  }
});
