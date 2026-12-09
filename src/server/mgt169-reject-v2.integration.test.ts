import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { recordPayment, rejectPayment } from "./domain";
import { tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { changeTenantReport } from "./b117-report-change";
import { quietRejectAvailable, rejectReport } from "./b169-reject";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// Synthetic, disposable database only. MGT-169 AC1–AC4 / 2026-12-09 lane.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const staff = {} as Record<"admin" | "manager" | "accountant" | "maintenance", Session>;

async function flags(results: boolean) {
  const on = { brand_v2: true, brand_v3: true, tenant_report_edit: true, tenant_payment_history: true,
    payment_results_v2: results, notification_center_v2: false, notification_events_v2: false,
    billing_previews: false, monthly_rent_posting: false };
  await db.query("UPDATE organizations SET feature_flags = feature_flags || $2::jsonb WHERE id = $1", [ORG_ID, JSON.stringify(on)]);
  for (const key of ["tenant_report_edit", "tenant_payment_history", "payment_results_v2", "notification_center_v2", "notification_events_v2", "billing_previews", "monthly_rent_posting"] as const)
    await db.query(`INSERT INTO platform_settings(key, value) VALUES ($3, jsonb_build_object('enabled', $2::boolean, 'allowed_org_ids', jsonb_build_array($1::text)))
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [ORG_ID, on[key], key]);
}
async function staffSession(role: keyof typeof staff): Promise<Session> {
  const sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS[role], randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [USERS[role], consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  return { userId: USERS[role], sessionId, email: "", name: role, kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
}
async function tenant() {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text", [ORG_ID, userId])).rows[0].id;
  const s: Session = { userId, sessionId, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
  return { s, contact };
}
/** A TWD by-room lease with one primary tenant and two open NT$1,000 rent bills, April and May 2090 (not due yet). */
async function reportLease() {
  const a = await tenant();
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `R35 ${randomUUID()}`])).rows[0].id;
  const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room') RETURNING id::text", [ORG_ID, p])).rows[0].id;
  const room = (await db.query<{ id: string }>("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, u])).rows[0].id;
  const l = (await db.query<{ id: string }>("INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id::text", [ORG_ID, p, u, room])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, l, a.contact]);
  for (const [period, due] of [["2090-04-01", "2090-04-05"], ["2090-05-01", "2090-05-05"]]) {
    const id = (await db.query<{ id: string }>("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5,$6,'open') RETURNING id::text", [ORG_ID, p, l, randomUUID(), due, period])).rows[0].id;
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [ORG_ID, id]);
  }
  return { a, lease: l };
}
const report = async (s: Session, leaseId: string) => (await recordPayment(s, { leaseId, amountMajor: 500, paidOn: "2090-04-03", last5: "12345", reference: "" })).paymentId;
const payment = async (id: string) => (await db.query<{ status: string; reason: string | null }>("SELECT status::text, rejected_reason AS reason FROM payments WHERE id=$1", [id])).rows[0];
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
test.after(async () => { try { if (db) await db.end(); } finally { await clone?.cleanup(); } });


const source = async (id: string) => (await db.query(
  `SELECT org_id::text,kind,source,occurrence_key,dedupe_key,actor_id::text,triggered_by_user_id::text
   FROM app.b010_source_events WHERE payment_id=$1`, [id])).rows;
const snapshot = async (id: string) => (await db.query(
  "SELECT status::text,rejected_reason,rejected_row_invoice_id::text FROM payments WHERE id=$1", [id])).rows[0];

test("MGT-169 v2 red-on-base: quiet rejection commits exactly one in-app-only result, pins month row, retry does not rewrite", async () => {
  await flags(true);
  const f = await reportLease(), id = await report(f.a.s, f.lease);
  const invoice = (await db.query("SELECT id::text FROM invoices WHERE lease_id=$1 AND period_start='2090-04-01'", [f.lease])).rows[0].id;
  const reason = "🙂".repeat(500);
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: " " + reason + " " }, { bell: false }), { ok: true }, "MGT-169 v2 quiet rejection must commit");
  assert.equal(await quietRejectAvailable(ORG_ID), true);
  assert.deepEqual(await snapshot(id), { status: "rejected", rejected_reason: reason, rejected_row_invoice_id: invoice });
  const expected = [{ org_id: ORG_ID, kind: "payment_rejected", source: "payment_result_in_app_only",
    occurrence_key: "payment_rejected", dedupe_key: `payment:${id}:payment_rejected`, actor_id: staff.manager.userId, triggered_by_user_id: staff.manager.userId }];
  assert.deepEqual(await source(id), expected);
  assert.deepEqual(await rejectReport(staff.admin, { paymentId: id, reason: "Retry" }, { bell: false }), { ok: true });
  assert.deepEqual(await snapshot(id), { status: "rejected", rejected_reason: reason, rejected_row_invoice_id: invoice });
  assert.deepEqual(await source(id), expected);
});

test("MGT-169 v2 ON and OFF: validation and B-117 tenant-won race still refuse without source events", async () => {
  for (const results of [true, false]) {
    await flags(results);
    const f = await reportLease(), id = await report(f.a.s, f.lease);
    assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "   " }), { ok: false, reason: "required" });
    assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "🙂".repeat(501) }), { ok: false, reason: "too_long" });
    assert.deepEqual(await rejectReport(staff.maintenance, { paymentId: id, reason: "Synthetic" }), { ok: false, reason: "failed" });
    assert.deepEqual(await rejectReport(f.a.s, { paymentId: id, reason: "Synthetic" }), { ok: false, reason: "failed" });
    assert.deepEqual(await payment(id), { status: "submitted", reason: null });
    assert.deepEqual(await source(id), []);
    for (const kind of ["withdraw", "edit"] as const) {
      const p = kind === "withdraw" ? id : await report(f.a.s, f.lease);
      assert.equal((await changeTenantReport(f.a.s, { requestId: randomUUID(), kind, paymentId: p, paidOn: "2090-04-04", last5: "54321", reference: "",
        ...(kind === "edit" ? { amountMajor: 400 } : {}) }, { waits: [20, 40] })).state, "changed");
      assert.deepEqual(await rejectReport(staff.manager, { paymentId: p, reason: "Synthetic" }), { ok: false, reason: "changed" });
      assert.equal((await payment(p)).status, kind === "withdraw" ? "withdrawn" : "replaced");
      assert.deepEqual(await source(p), []);
    }
  }
});

test("MGT-169 v2 source insert fault rolls back the rejection and leaves it retryable", async () => {
  await flags(true);
  const f = await reportLease(), id = await report(f.a.s, f.lease);
  const before = await snapshot(id);
  await db.query(`CREATE FUNCTION app.mgt169_test_source_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic source fault'; END $$`);
  await db.query(`CREATE TRIGGER mgt169_test_source_fault BEFORE INSERT ON app.b010_source_events FOR EACH ROW EXECUTE FUNCTION app.mgt169_test_source_fault()`);
  try {
    assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "Synthetic" }, { bell: false }), { ok: false, reason: "failed" });
    assert.deepEqual(await snapshot(id), before);
    assert.deepEqual(await source(id), []);
  } finally {
    await db.query("DROP TRIGGER mgt169_test_source_fault ON app.b010_source_events");
    await db.query("DROP FUNCTION app.mgt169_test_source_fault()");
  }
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "Synthetic" }, { bell: false }), { ok: true });
  assert.equal((await source(id)).length, 1);
});

test("MGT-169 v2-OFF parity and non-quiet v2-ON control", async () => {
  await flags(false);
  const f = await reportLease(), id = await report(f.a.s, f.lease);
  assert.equal(await quietRejectAvailable(ORG_ID), true);
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "Synthetic" }, { bell: false }), { ok: true });
  assert.deepEqual(await payment(id), { status: "rejected", reason: "Synthetic" });
  assert.deepEqual(await source(id), []);
  await flags(true);
  const legacy = await report(f.a.s, f.lease);
  await rejectPayment(staff.manager, legacy, "x".repeat(501));
  assert.deepEqual(await snapshot(legacy), { status: "rejected", rejected_reason: "x".repeat(501), rejected_row_invoice_id: null });
  assert.equal((await source(legacy))[0].source, "payment_result");
  assert.equal((await source(legacy)).length, 1);
});

test("MGT-169 v2 cross-org rejection is refused and new emitter has no anon privilege", async () => {
  await flags(true);
  const f = await reportLease(), id = await report(f.a.s, f.lease);
  const sid = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, USERS.coastAdmin, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [USERS.coastAdmin, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const stranger: Session = { ...staff.admin, userId: USERS.coastAdmin, sessionId: sid, orgId: ORG2_ID, liveOrgId: ORG2_ID, consent };
  assert.deepEqual(await rejectReport(stranger, { paymentId: id, reason: "Synthetic" }), { ok: false, reason: "failed" });
  assert.deepEqual(await payment(id), { status: "submitted", reason: null });
  assert.deepEqual(await source(id), []);
  const grants = (await db.query(`SELECT has_function_privilege('anon','app.b010_emit_quiet_rejection(uuid,uuid)','EXECUTE') AS anon,
    has_function_privilege('authenticated','app.b010_emit_quiet_rejection(uuid,uuid)','EXECUTE') AS authenticated,
    has_function_privilege('service_role','app.b010_emit_quiet_rejection(uuid,uuid)','EXECUTE') AS service`)).rows[0];
  assert.deepEqual(grants, { anon: false, authenticated: true, service: false });
  // A correct session but no current transition requirement must be refused, just like the ordinary emitter.
  await assert.rejects(tx(staff.manager.userId, c => c.query("SELECT app.b010_emit_quiet_rejection($1,$2)", [ORG_ID,id]), requireOrgScope(staff.manager)), (e: unknown) => (e as { cause?: { code?: string } }).cause?.code === "42501");
  assert.deepEqual(await source(id), []);
  assert.deepEqual(await payment(id), { status: "submitted", reason: null });
});
