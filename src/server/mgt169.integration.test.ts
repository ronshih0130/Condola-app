import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { recordPayment } from "./domain";
import { changeTenantReport } from "./b117-report-change";
import { moneyMonthChangeLines } from "./b117-money-lines";
import { moneyMonthBills, moneyMonthReports } from "./b3-money-month";
import { tenantPayView } from "./b090-tenant-pay";
import { quietRejectAvailable, rejectReport } from "./b169-reject";
import { rejectedReportHistory } from "./b169-history";
import { rejectPayment } from "./domain";
import { monthlyRentPreview } from "./monthly-rent-preview";
import { writeMonthlyRent } from "./monthly-rent-writer";
import { billPostingEnabledForOrg, billPreviewEnabledForOrg, billsView, generateBills, readBillPreview, type BillPreview } from "./b169-bills";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-169 (J3 rent pilot gaps; Round 35) on a cloned disposable database: the real rejectPayment writer behind
// rejectReport (reason stored, the tenant reads it in the app, the 來源 line, zero outbound, the B-117 race), and the real
// B-008 preview and writer behind 帳單預覽 (P-ADM / P-ACC only, flags OFF write nothing, retry generates only the missing
// leases, never a duplicate, zero outbound). Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const staff = {} as Record<"admin" | "manager" | "accountant" | "maintenance", Session>;

async function flags(over: { report?: boolean; previews?: boolean; posting?: boolean; results?: boolean; center?: boolean; events?: boolean } = {}) {
  const on = { brand_v2: true, brand_v3: true, tenant_report_edit: over.report ?? true, tenant_payment_history: true,
    payment_results_v2: over.results ?? false, notification_center_v2: over.center ?? false, notification_events_v2: over.events ?? false,
    billing_previews: over.previews ?? false, monthly_rent_posting: over.posting ?? false };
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
const report = async (s: Session, leaseId: string) => (await recordPayment(s, { leaseId, amountMajor: 500, paidOn: "2026-04-03", last5: "12345", reference: "" })).paymentId;
const payment = async (id: string) => (await db.query<{ status: string; reason: string | null }>("SELECT status::text, rejected_reason AS reason FROM payments WHERE id=$1", [id])).rows[0];
const OUTBOUND = ["app.b028_notification_events", "app.b028_notification_event_recipients", "app.b028_delivery_attempt_events", "app.b028_recipient_claims", "app.b033_push_fallbacks", "app.b010_payment_requirements", "app.b028_delivery_attempts", "app.b028_center_events", "app.b028_center_recipients", "app.b033_push_reservations",
  "app.b010_source_events", "app.b017_occurrences", "public.line_push_usage", "public.notifications", "public.deliveries", "public.email_log"];
async function outbound() {
  const out: Record<string, number> = {};
  for (const t of OUTBOUND) out[t] = (await db.query<{ n: number }>(`SELECT count(*)::int n FROM ${t}`)).rows[0].n;
  return out;
}
const lines = (s: Session, month: string) => moneyMonthChangeLines(s, { month, reportIds: [], rejected: true });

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

test("MGT-169-AC3: 確認不通過 stores the reason, the tenant reads it in the app, the row returns to its status with 回報未通過, and nothing is sent", async () => {
  await flags();
  const f = await reportLease();
  const id = await report(f.a.s, f.lease);
  const april = async () => (await moneyMonthBills(staff.manager, { month: "2090-04" })) as Extract<Awaited<ReturnType<typeof moneyMonthBills>>, { state: "ready" }>;
  assert.equal((await april()).rows.find(r => r.leaseId === f.lease)?.status, "reported");
  const before = await outbound();
  const reason = "金額是 NT$500，本月應繳 NT$1,000，請補繳差額後重新回報。";
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: `  ${reason}  ` }), { ok: true });
  assert.deepEqual(await payment(id), { status: "rejected", reason });
  assert.deepEqual(await outbound(), before, "P56: no notification, delivery, push, email or source event is queued");
  // The row is back to its own status by precedence (no new status: 2090 is not due yet, so 未到期) and the 來源 line
  // names the rejection.
  assert.equal((await april()).rows.find(r => r.leaseId === f.lease)?.status, "future");
  const changes = await lines(staff.accountant, "2090-04");
  assert.ok(changes.rejected?.[f.lease], "回報未通過・{日期} on the April row");
  assert.equal((await lines(staff.accountant, "2090-05")).rejected?.[f.lease], undefined, "only on the row the report was attached to");
  assert.equal((await moneyMonthChangeLines(staff.accountant, { month: "2090-04", reportIds: [] })).rejected, undefined, "OFF: the reader does not run the query");
  // TEN-53-AC5: 待你處理・重新回報 with the reason, in the app only.
  const view = await tenantPayView(f.a.s, f.lease);
  assert.equal(view.state, "ready"); if (view.state !== "ready") return;
  assert.equal(view.redo?.reason, reason);
  assert.equal(view.pay.canReport, true);
  // A retry after a lost reply is a success and writes nothing again.
  const audit = async () => Number((await db.query<{ n: string }>("SELECT count(*)::text n FROM audit_log WHERE table_name='payments' AND row_id=$1", [id])).rows[0].n);
  const audited = await audit();
  assert.deepEqual(await rejectReport(staff.admin, { paymentId: id, reason: "another" }), { ok: true });
  assert.deepEqual(await payment(id), { status: "rejected", reason }, "the first reason is kept");
  assert.equal(await audit(), audited);
  // A new report replaces the line until it is handled.
  await report(f.a.s, f.lease);
  assert.equal((await lines(staff.accountant, "2090-04")).rejected?.[f.lease], undefined, "a newer report hides 回報未通過");
  assert.deepEqual(await outbound(), before);
});

test("MGT-169-AC2: an empty or over-500-character reason writes nothing; 500 characters (emoji count once) are accepted; maintenance cannot reject", async () => {
  await flags();
  const f = await reportLease();
  const id = await report(f.a.s, f.lease);
  assert.deepEqual(await rejectReport(staff.admin, { paymentId: id, reason: "   " }), { ok: false, reason: "required" });
  assert.deepEqual(await rejectReport(staff.admin, { paymentId: id, reason: "字".repeat(501) }), { ok: false, reason: "too_long" });
  assert.deepEqual(await rejectReport(staff.maintenance, { paymentId: id, reason: "x" }), { ok: false, reason: "failed" });
  assert.deepEqual(await payment(id), { status: "submitted", reason: null });
  // The quiet writer refuses over 500 itself (a direct 3.0 caller): errors.reasonTooLong, nothing written.
  await assert.rejects(rejectPayment(staff.admin, id, "x".repeat(501), { quiet: true }), (e: unknown) => (e as { key?: string }).key === "errors.reasonTooLong");
  assert.deepEqual(await payment(id), { status: "submitted", reason: null });
  const emoji = "🙂".repeat(500);
  assert.deepEqual(await rejectReport(staff.accountant, { paymentId: id, reason: emoji }), { ok: true });
  assert.deepEqual(await payment(id), { status: "rejected", reason: emoji });
});

test("MGT-169-AC4 (Q39): a report the tenant just withdrew or edited is refused with the race result and stays as the tenant left it", async () => {
  await flags({ report: true });
  const f = await reportLease();
  const change = (kind: "edit" | "withdraw", paymentId: string) => changeTenantReport(f.a.s, { requestId: randomUUID(), paidOn: "2026-04-04", last5: "54321", reference: "", kind, paymentId,
    ...(kind === "edit" ? { amountMajor: 400 } : {}) }, { waits: [20, 40] });
  const withdrawn = await report(f.a.s, f.lease);
  assert.equal((await change("withdraw", withdrawn)).state, "changed");
  const before = await outbound();
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: withdrawn, reason: "Synthetic" }), { ok: false, reason: "changed" });
  assert.equal((await payment(withdrawn)).status, "withdrawn");
  const edited = await report(f.a.s, f.lease);
  assert.equal((await change("edit", edited)).state, "changed");
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: edited, reason: "Synthetic" }), { ok: false, reason: "changed" });
  assert.equal((await payment(edited)).status, "replaced");
  assert.deepEqual(await outbound(), before);
});

/** Leases for an empty future month (2091-02) on their own property: two supported, one part-month (unsupported). */
async function billLeases() {
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `R35 bills ${randomUUID()}`])).rows[0].id;
  const make = async (label: string, start: string, rent: number) => {
    const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'whole_unit') RETURNING id::text", [ORG_ID, p, label])).rows[0].id;
    const l = (await db.query<{ id: string }>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,due_day)
      VALUES($1,$2,$3,$3,'active','imported',$4,'TWD',$5,5) RETURNING id::text`, [ORG_ID, p, u, start, rent])).rows[0].id;
    const c = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,$2) RETURNING id::text", [ORG_ID, `Synthetic ${label}`])).rows[0].id;
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, l, c]);
    return l;
  };
  return { one: await make("2F", "2091-01-01", 3000000), two: await make("3F", "2091-01-01", 2800000), part: await make("5F", "2091-02-16", 2400000) };
}
const MONTH = "2091-02";
const invoicesFor = async (lease: string) => Number((await db.query<{ n: string }>(`SELECT count(*)::text n FROM invoices i JOIN invoice_lines il ON il.invoice_id=i.id
  WHERE i.lease_id=$1 AND il.charge_type='rent' AND il.service_period = daterange('2091-02-01','2091-03-01','[)')`, [lease])).rows[0].n);
const mine = (preview: BillPreview, ids: string[]) => {
  if (preview.state !== "ready") throw new Error(`preview ${preview.state}`);
  return { ...preview, rows: preview.rows.filter(r => ids.includes(r.leaseId)) };
};

test("MGT-169-AC6/AC8: billing_previews OFF is off for the page and writes nothing; P-ADM / P-ACC read the rent-only preview, P-MGR is forbidden", async () => {
  await flags({ previews: false, posting: false });
  const f = await billLeases(), ids = [f.one, f.two, f.part];
  assert.equal(await billPreviewEnabledForOrg(ORG_ID), false);
  assert.equal(await billPostingEnabledForOrg(ORG_ID), false);
  assert.deepEqual(await readBillPreview(staff.admin, MONTH), { state: "unavailable" }, "the preview authority is OFF");
  await flags({ previews: true, posting: false });
  assert.equal(await billPreviewEnabledForOrg(ORG_ID), true);
  assert.equal(await billPostingEnabledForOrg(ORG_ID), false, "posting needs monthly_rent_posting too");
  for (const role of ["admin", "accountant"] as const) {
    const p = mine(await readBillPreview(staff[role], MONTH), ids);
    assert.deepEqual(p.rows.map(r => [r.leaseId, r.state, r.amountMinor, r.reason]), [
      [f.one, "ready", "3000000", null], [f.two, "ready", "2800000", null], [f.part, "unsupported", null, "partial_or_moveout"]], role);
    assert.ok(p.rows.every(r => r.state !== "ready" || /^[0-9a-f]{64}$/.test(r.digest ?? "")));
  }
  for (const role of ["manager", "maintenance"] as const) assert.deepEqual(await readBillPreview(staff[role], MONTH), { state: "forbidden" }, role);
  // Posting OFF: the writer refuses every lease and nothing is written.
  const p = mine(await readBillPreview(staff.admin, MONTH), ids);
  const before = await outbound();
  const result = await generateBills(staff.admin, { month: MONTH, entries: billsView(p, false).entries });
  assert.deepEqual(result.outcomes.map(o => o.status), ["rejected_disabled", "rejected_disabled"]);
  for (const id of ids) assert.equal(await invoicesFor(id), 0);
  await assert.rejects(generateBills(staff.manager, { month: MONTH, entries: billsView(p, false).entries }), (e: unknown) => (e as { key?: string }).key === "errors.forbidden");
  assert.deepEqual(await outbound(), before);
});

test("MGT-169-AC7: generating creates one rent bill per lease equal to the preview; retry generates only the missing ones and never a duplicate; nothing is sent", async () => {
  await flags({ previews: true, posting: true });
  const f = await billLeases(), ids = [f.one, f.two, f.part];
  const before = await outbound();
  const preview = mine(await readBillPreview(staff.accountant, MONTH), ids);
  const first = billsView(preview, false);
  assert.equal(first.mode, "preview");
  assert.deepEqual(first.entries.map(e => e.split(":")[0]), [f.one, f.two], "only leases that can be generated are sent");
  // Only the first lease is sent: the result is 「已產生 1 份，2 份未產生」.
  const one = await generateBills(staff.accountant, { month: MONTH, entries: [first.entries[0], first.entries[0], "not-an-entry"] });
  assert.deepEqual(one.outcomes.map(o => [o.leaseId, o.status]), [[f.one, "created"]], "duplicates and malformed entries are dropped");
  const amount = (await db.query<{ total: string }>("SELECT total_minor::text total FROM invoices WHERE lease_id=$1", [f.one])).rows[0].total;
  assert.equal(amount, "3000000", "the generated bill equals the preview (MGT-12)");
  let view = billsView(mine(await readBillPreview(staff.accountant, MONTH), ids), true);
  assert.equal(view.mode, "part");
  assert.equal(view.generated.count, 1); assert.deepEqual(view.generated.amounts, [{ currency: "TWD", amountMinor: "3000000" }]);
  assert.equal(view.missing, 1, "k counts only the lease that can still be generated");
  assert.deepEqual(view.rows.map(r => r.state), ["generated", "ready", "unsupported"]);
  assert.deepEqual(view.entries.map(e => e.split(":")[0]), [f.two], "再試一次 sends only the missing lease that can be generated");
  // 再試一次, plus a stale resend of the first lease: the first is already_issued, never a second bill.
  const retry = await generateBills(staff.admin, { month: MONTH, entries: [...view.entries, first.entries[0]] });
  assert.deepEqual(retry.outcomes.map(o => [o.leaseId, o.status]), [[f.two, "created"], [f.one, "already_issued"]]);
  for (const [id, n] of [[f.one, 1], [f.two, 1], [f.part, 0]] as const) assert.equal(await invoicesFor(id), n);
  // Ron 2026-11-30: the part-month lease is refused in the pilot and left out of every count, so this is 「已產生：2 份租約」.
  view = billsView(mine(await readBillPreview(staff.admin, MONTH), ids), true);
  assert.equal(view.mode, "done"); assert.equal(view.missing, 0); assert.deepEqual(view.entries, []);
  assert.equal(view.generated.count, 2);
  assert.deepEqual(view.generated.amounts, [{ currency: "TWD", amountMinor: "5800000" }]);
  assert.deepEqual(view.rows.map(r => r.state), ["generated", "generated", "unsupported"]);
  assert.deepEqual(await outbound(), before, "generating sends nothing (MGT-169-AC6)");
  await flags();
});

// ---- Codex r1 fixes -----------------------------------------------------------------------------------------------

test("Codex r1 #1 (P56) + J3 bell: with notification_events_v2 and notification_center_v2 ON, a 3.0 rejection queues nothing outbound (only the payer's bell row); the legacy writer still does", async t => {
  await flags({ events: true, center: true, results: false });
  const f = await reportLease();
  const before = await outbound();
  const quiet = await report(f.a.s, f.lease);
  assert.equal(await quietRejectAvailable(ORG_ID), true);
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: quiet, reason: "Synthetic: not received" }), { ok: true });
  assert.deepEqual(await payment(quiet), { status: "rejected", reason: "Synthetic: not received" });
  // J3 bell (Ron 2026-11-30 「B」 and 「A 「繳款回報未通過」 (Recommended)」): exactly the payer's bell row (one occurrence,
  // one center event, one recipient) and nothing else; mgt169-bell.integration.test.ts proves it with every send flag ON.
  const BELL = ["app.b017_occurrences", "app.b028_center_events", "app.b028_center_recipients"];
  const now = await outbound();
  assert.deepEqual(Object.fromEntries(BELL.map(table => [table, now[table] - before[table]])), Object.fromEntries(BELL.map(table => [table, 1])));
  assert.deepEqual(Object.fromEntries(OUTBOUND.filter(table => !BELL.includes(table)).map(table => [table, now[table]])),
    Object.fromEntries(OUTBOUND.filter(table => !BELL.includes(table)).map(table => [table, before[table]])), "no notification, event, delivery, push or email row after the 3.0 rejection");
  // Control: the same flags are effective for the unchanged legacy path, which does produce its rows.
  const legacy = await report(f.a.s, f.lease);
  const mid = await outbound();
  await rejectPayment(staff.manager, legacy, "Synthetic: legacy");
  const after = await outbound();
  const grew = OUTBOUND.filter(table => after[table] > mid[table]);
  t.diagnostic(`legacy rejection with the same flags wrote: ${grew.join(", ")}`);
  assert.ok(grew.includes("app.b028_notification_events"), `the legacy writer reaches the producer with these flags: ${grew}`);
  await flags();
});

test("MGT-169 v2: quiet rejection stores its source and row, 不通過 is offered, and retry is idempotent", async () => {
  await flags({ results: true, events: true, center: true });
  const f = await reportLease();
  const id = await report(f.a.s, f.lease);
  assert.equal(await quietRejectAvailable(ORG_ID), true);
  const before = await outbound();
  assert.deepEqual(await rejectReport(staff.admin, { paymentId: id, reason: "Synthetic" }), { ok: true });
  assert.deepEqual(await payment(id), { status: "rejected", reason: "Synthetic" });
  assert.equal(await storedRow(id), await aprilInvoice(f.lease));
  assert.deepEqual((await db.query(`SELECT kind,source,actor_id::text,occurrence_key FROM app.b010_source_events WHERE org_id=$1 AND payment_id=$2`, [ORG_ID,id])).rows,
    [{ kind: "payment_rejected", source: "payment_result_in_app_only", actor_id: staff.admin.userId, occurrence_key: "payment_rejected" }]);
  const allowed = ["app.b010_source_events", "app.b017_occurrences", "app.b028_center_events", "app.b028_center_recipients"];
  const after = await outbound();
  for (const table of OUTBOUND) assert.equal(after[table] - before[table], allowed.includes(table) ? 1 : 0, table);
  assert.deepEqual(await rejectReport(staff.admin, { paymentId: id, reason: "Retry" }), { ok: true });
  assert.deepEqual(await payment(id), { status: "rejected", reason: "Synthetic" });
  assert.deepEqual(await outbound(), after);
  await flags();
});

test("Codex r1 #2: a bill committed between the list read and its preview keeps its own amount (never NT$0)", async () => {
  await flags({ previews: true, posting: true });
  const f = await billLeases();
  const interleave = async (s: Session, leaseId: string, month: string) => {
    if (leaseId === f.one) {
      const plan = await monthlyRentPreview(s, leaseId, month);
      if (!plan || plan.kind !== "supported") throw new Error("fixture");
      assert.equal((await writeMonthlyRent(s, { leaseId, month, requestId: randomUUID(), expectedDigest: plan.operation.digest })).status, "created");
    }
    return monthlyRentPreview(s, leaseId, month);
  };
  const p = mine(await readBillPreview(staff.admin, MONTH, { preview: interleave }), [f.one, f.two]);
  assert.deepEqual(p.rows.map(r => [r.leaseId, r.state, r.amountMinor]), [[f.one, "generated", "3000000"], [f.two, "ready", "2800000"]]);
  const view = billsView(p, true);
  assert.deepEqual(view.generated, { count: 1, amounts: [{ currency: "TWD", amountMinor: "3000000" }] });
  await flags();
});

test("Codex r1 #3 (MGT-169-AC3): 看紀錄 keeps the rejected report with its reason for P-ADM / P-MGR / P-ACC; a tenant and another organization cannot read it", async () => {
  await flags();
  const f = await reportLease();
  const id = await report(f.a.s, f.lease);
  const reason = "金額不符，請補繳差額後重新回報。";
  assert.deepEqual(await rejectReport(staff.accountant, { paymentId: id, reason }), { ok: true });
  for (const role of ["admin", "manager", "accountant"] as const) {
    const h = await rejectedReportHistory(staff[role], f.lease, "2090-04");
    assert.equal(h.state, "ready", role); if (h.state !== "ready") return;
    assert.deepEqual(h.lines.map(l => [l.id, l.reason, l.amountMinor, l.currency, l.tenant]), [[id, reason, "50000", "TWD", "Synthetic tenant"]], role);
    assert.match(h.lines[0].at, /^\d{4}-\d{2}-\d{2}T/);
  }
  assert.deepEqual(await rejectedReportHistory(staff.maintenance, f.lease, "2090-04"), { state: "forbidden" });
  assert.deepEqual(await rejectedReportHistory(f.a.s, f.lease, "2090-04"), { state: "forbidden" }, "the tenant reads the reason on 繳款, never the staff log");
  const sid = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, USERS.coastAdmin, randomUUID()]);
  const other: Session = { userId: USERS.coastAdmin, sessionId: sid, email: "", name: "coast", kind: "staff", role: "admin", orgId: ORG2_ID, liveOrgId: ORG2_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
  assert.deepEqual(await rejectedReportHistory(other, f.lease, "2090-04"), { state: "ready", lines: [] }, "another organization sees nothing");
  // A spoofed org on the session is refused by the org-scoped transaction.
  const spoof = await rejectedReportHistory({ ...other, orgId: ORG_ID, liveOrgId: ORG_ID }, f.lease, "2090-04");
  assert.ok(spoof.state !== "ready" || spoof.lines.length === 0, JSON.stringify(spoof));
});

// ---- Codex r2 -----------------------------------------------------------------------------------------------------

test("Codex r2 #2: through the legacy path a 501-character reason behaves exactly as on origin/main (accepted, stored)", async () => {
  await flags();
  const f = await reportLease();
  const id = await report(f.a.s, f.lease);
  const long = "x".repeat(501);
  await rejectPayment(staff.admin, id, long);
  assert.deepEqual(await payment(id), { status: "rejected", reason: long });
});

test("Codex r2 #1 + Design Session (MGT-169-AC3): the row's 看紀錄 keeps its own rejected report after a newer report and a payment; another bill's rejected report stays on that bill's row; the temporary line follows its own rule", async () => {
  await flags();
  const f = await reportLease();
  const first = await report(f.a.s, f.lease);
  const reason = "金額不符，請補繳差額後重新回報。";
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: first, reason }), { ok: true });
  const lines = (month: string) => moneyMonthChangeLines(staff.manager, { month, reportIds: [], rejected: true });
  let april = await lines("2090-04");
  assert.ok(april.rejected?.[f.lease]); assert.ok(april.rejectedLog?.includes(f.lease));
  assert.ok(!(await lines("2090-05")).rejectedLog?.includes(f.lease), "May's row has no rejected report of its own");
  // A newer tenant report: the temporary line goes, April's log stays.
  const newer = await report(f.a.s, f.lease);
  april = await lines("2090-04");
  assert.equal(april.rejected?.[f.lease], undefined);
  assert.ok(april.rejectedLog?.includes(f.lease));
  // Staff record a payment that settles April; April keeps its log.
  await recordPayment(staff.admin, { leaseId: f.lease, amountMajor: 1000, paidOn: "2026-04-05", last5: "11111", reference: "", reportsShown: [newer] });
  assert.ok((await lines("2090-04")).rejectedLog?.includes(f.lease));
  // The next report now belongs to May; rejecting it puts it on May's row only.
  const pending = (await db.query<{ id: string }>("SELECT id::text FROM payments WHERE lease_id=$1 AND status='submitted' ORDER BY created_at", [f.lease])).rows.map(r => r.id);
  for (const id of pending) await db.query("BEGIN").then(() => db.query("SELECT set_config('app.b117_change',$1,true)", [id]))
    .then(() => db.query("UPDATE payments SET status='withdrawn', tenant_changed_at=clock_timestamp() WHERE id=$1", [id])).then(() => db.query("COMMIT"));
  const second = await report(f.a.s, f.lease);
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: second, reason: "May: wrong account" }), { ok: true });
  const aprilLog = await rejectedReportHistory(staff.accountant, f.lease, "2090-04"), mayLog = await rejectedReportHistory(staff.accountant, f.lease, "2090-05");
  if (aprilLog.state !== "ready" || mayLog.state !== "ready") throw new Error("history");
  assert.deepEqual(aprilLog.lines.map(l => [l.id, l.reason]), [[first, reason]], "April's 看紀錄: only April's report");
  assert.deepEqual(mayLog.lines.map(l => [l.id, l.reason]), [[second, "May: wrong account"]], "May's 看紀錄: only May's report");
  assert.ok((await lines("2090-04")).rejectedLog?.includes(f.lease)); assert.ok((await lines("2090-05")).rejectedLog?.includes(f.lease));
  assert.equal((await moneyMonthChangeLines(staff.manager, { month: "2090-04", reportIds: [] })).rejectedLog, undefined, "OFF: not read");
});

test("Codex r2 #4: a stale preview is rejected_conflict, writes nothing, and its row carries 「狀態已變更，請重新整理。」", async () => {
  await flags({ previews: true, posting: true });
  const f = await billLeases();
  const pre = mine(await readBillPreview(staff.admin, MONTH), [f.one]);
  const stale = `${f.one}:${"0".repeat(64)}`;
  const result = await generateBills(staff.admin, { month: MONTH, entries: [stale] });
  assert.deepEqual(result.outcomes.map(o => o.status), ["rejected_conflict"]);
  const view = billsView(mine(await readBillPreview(staff.admin, MONTH), [f.one]), true, result.outcomes.filter(o => o.status === "rejected_conflict").map(o => o.leaseId));
  assert.deepEqual([view.mode, view.conflicts], ["part", [f.one]]);
  assert.equal(pre.rows[0].state, "ready");
  assert.equal(await invoicesFor(f.one), 0);
  await flags();
});

// ---- Codex r3 (Ron PR-103 「Fix + 4th round」) ---------------------------------------------------------------------

const storedRow = async (id: string) => (await db.query<{ invoice: string | null }>("SELECT rejected_row_invoice_id::text AS invoice FROM payments WHERE id=$1", [id])).rows[0].invoice;
const aprilInvoice = async (lease: string) => (await db.query<{ id: string }>("SELECT id::text FROM invoices WHERE lease_id=$1 AND period_start='2090-04-01'", [lease])).rows[0].id;

test("Codex r3 #1: the row is stored at rejection; B-124-stopping that bill later never moves the rejection to the next month", async () => {
  await flags();
  const f = await reportLease();
  const id = await report(f.a.s, f.lease);
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "Synthetic: wrong amount" }), { ok: true });
  const april = await aprilInvoice(f.lease);
  assert.equal(await storedRow(id), april, "stored in the rejecting transaction: the oldest unpaid bill (April)");
  const log = async (month: string) => (await moneyMonthChangeLines(staff.manager, { month, reportIds: [], rejected: true })).rejectedLog?.includes(f.lease) ?? false;
  const history = async (month: string) => { const h = await rejectedReportHistory(staff.admin, f.lease, month); if (h.state !== "ready") throw new Error(h.state); return h.lines.map(l => l.id); };
  assert.deepEqual([await log("2090-04"), await log("2090-05")], [true, false]);
  // Repro: the April bill is stopped (void) afterwards. The B-124 stop gateway also needs an ended lease, so this
  // fixture writes exactly the rows it writes, in one transaction (stop command, stop row with this txid, then the bill),
  // which the real b124_invoice_stop_guard admits. No guard is bypassed.
  await db.query("BEGIN");
  try {
    const request = randomUUID(), actor = staff.admin.userId;
    await db.query(`INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome)
      VALUES($1,$2,$3,$4,'2090-04-01','void',$5,ARRAY[$6::uuid],'stopped')`, [ORG_ID, actor, request, f.lease, "a".repeat(64), april]);
    await db.query(`INSERT INTO app.b124_invoice_stops(org_id,lease_id,invoice_id,bill_month,actor_id,request_id,kind,reason,amount_minor,currency,tx_id)
      VALUES($1,$2,$3,'2090-04-01',$4,$5,'void','Synthetic: billed in error',100000,'TWD',txid_current())`, [ORG_ID, f.lease, april, actor, request]);
    await db.query("UPDATE invoices SET status='void', voided_at=clock_timestamp(), void_reason='b124:stopped' WHERE id=$1", [april]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  assert.equal(await storedRow(id), april, "never recomputed");
  assert.deepEqual([await log("2090-04"), await log("2090-05")], [true, false], "the stopped bill keeps its own 看紀錄; May never shows it");
  assert.deepEqual(await history("2090-04"), [id]);
  assert.deepEqual(await history("2090-05"), [], "the newer month does not show the rejection");
  assert.equal((await moneyMonthChangeLines(staff.manager, { month: "2090-05", reportIds: [], rejected: true })).rejected?.[f.lease], undefined, "nor its temporary line");
});

test("Codex r3 #1: a legacy rejection stores no row and is shown in no row's 看紀錄 (rule: no stored bill, no entry)", async () => {
  await flags();
  const f = await reportLease();
  const id = await report(f.a.s, f.lease);
  await rejectPayment(staff.manager, id, "Synthetic: legacy");
  assert.equal(await storedRow(id), null);
  for (const month of ["2090-04", "2090-05"]) {
    assert.ok(!(await moneyMonthChangeLines(staff.manager, { month, reportIds: [], rejected: true })).rejectedLog?.includes(f.lease), month);
    assert.deepEqual(await rejectedReportHistory(staff.admin, f.lease, month), { state: "ready", lines: [] });
  }
  await assert.rejects(db.query("UPDATE payments SET rejected_row_invoice_id=$2 WHERE id=$1", [await report(f.a.s, f.lease), await aprilInvoice(f.lease)]),
    (e: unknown) => (e as { code?: string }).code === "23514", "only a rejected payment carries a row");
});

test("Codex r3 #2 (MGT-156-AC6): 看紀錄 keeps the rejected report's screenshot for P-ADM / P-MGR; P-ACC, maintenance, the tenant and another organization cannot fetch it", async () => {
  await flags();
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_payment_screenshots\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('tenant_payment_screenshots',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text,$2::text)))
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [ORG_ID, ORG2_ID]);
  const { createHash } = await import("node:crypto");
  const { openScreenshot, screenshotListed } = await import("./b086-screenshots");
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]), hash = createHash("sha256").update(png).digest("hex");
  // A tenant report with a screenshot through the real B-086 gateways (prepare, bytes, submit).
  const f = await reportLease();
  const gw = async (name: string, args: unknown[]) => {
    const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
    try {
      await c.query("BEGIN");
      // As the gateways' owner (the migration role), with the tenant's identity claims: no role switch.
      await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [f.a.s.userId, ORG_ID]);
      const all = [ORG_ID, ORG_ID, "live", f.a.s.sessionId, ...args];
      const r = (await c.query(`SELECT app.${name}(${all.map((_, n) => `$${n + 1}`).join(",")}) r`, all)).rows[0].r;
      await c.query("COMMIT"); return r as Record<string, unknown>;
    } finally { await c.end(); }
  };
  const intent = (await gw("b086_prepare", [randomUUID(), f.lease, null, "image/png", png.length])).intentId as string;
  await gw("b086_bytes", [intent, hash]);
  const id = (await gw("b086_submit", [f.lease, intent, 50000, "2090-04-03", "12345", ""])).paymentId as string;
  // J3 MGT-156-AC4/AC6 (hub #281): the tenant's own submitted report lists its screenshot through the 'own' view.
  assert.equal(await screenshotListed(f.a.s, id), true, "the tenant sees their own report's screenshot");
  const stranger = await tenant();
  assert.equal(await screenshotListed(stranger.s, id).catch(() => false), false, "another tenant in the same org does not");
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "Synthetic: unreadable transfer" }), { ok: true });
  const read = async () => png;
  for (const role of ["admin", "manager"] as const) {
    const h = await rejectedReportHistory(staff[role], f.lease, "2090-04");
    assert.equal(h.state, "ready"); if (h.state !== "ready") return;
    assert.deepEqual(h.lines.map(l => [l.id, l.screenshot]), [[id, true]], role);
    const file = await openScreenshot(staff[role], { paymentId: id, view: "history" }, { read });
    assert.ok(file && Buffer.from(file.bytes).equals(png), `${role} fetches the image`);
  }
  // P-ACC sees the entry without the image (MGT-136-AC4: never the screenshot).
  const acc = await rejectedReportHistory(staff.accountant, f.lease, "2090-04");
  assert.equal(acc.state === "ready" && acc.lines[0]?.screenshot, false);
  assert.equal(await screenshotListed(staff.accountant, id), false);
  assert.equal(await openScreenshot(staff.accountant, { paymentId: id, view: "history" }, { read }), null);
  assert.equal(await screenshotListed(staff.maintenance, id).catch(() => false), false);
  assert.equal(await openScreenshot(staff.maintenance, { paymentId: id, view: "history" }, { read }).catch(() => null), null, "maintenance");
  assert.equal(await openScreenshot(f.a.s, { paymentId: id, view: "history" }, { read }).catch(() => null), null, "the tenant has no history view");
  const sid = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, USERS.coastAdmin, randomUUID()]);
  const other: Session = { userId: USERS.coastAdmin, sessionId: sid, email: "", name: "coast", kind: "staff", role: "admin", orgId: ORG2_ID, liveOrgId: ORG2_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
  assert.equal(await openScreenshot(other, { paymentId: id, view: "history" }, { read }).catch(() => null), null, "another organization");
  assert.deepEqual(await rejectedReportHistory(other, f.lease, "2090-04"), { state: "ready", lines: [] });
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"tenant_payment_screenshots\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  const off = await rejectedReportHistory(staff.admin, f.lease, "2090-04");
  assert.equal(off.state === "ready" && off.lines[0]?.screenshot, undefined, "screenshots OFF: the entry without the image");
});

// ---- Codex r4 (Ron 「Fix + 5th round」): the stored row is the month page's own row ------------------------------------

type Bill = { period: string; due: string; status?: "open" | "written_off" | "void"; amount?: number };
/** A by-room TWD lease with one primary tenant and the given rent bills (each one rent line). */
async function rowLease(bills: Bill[]) {
  const a = await tenant();
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID, `R35 rows ${randomUUID()}`])).rows[0].id;
  const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room') RETURNING id::text", [ORG_ID, p])).rows[0].id;
  const room = (await db.query<{ id: string }>("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, u])).rows[0].id;
  const lease = (await db.query<{ id: string }>("INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id::text", [ORG_ID, p, u, room])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, a.contact]);
  const ids: string[] = [];
  for (const b of bills) {
    const id = (await db.query<{ id: string }>("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,voided_at,void_reason) VALUES($1,$2,$3,$4,'TWD',$5,$6,$7::invoice_status,CASE WHEN $7='void' THEN now() END,CASE WHEN $7='void' THEN 'Synthetic' END) RETURNING id::text",
      [ORG_ID, p, lease, randomUUID(), b.due, b.period, b.status ?? "open"])).rows[0].id;
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::numeric,$3::bigint)", [ORG_ID, id, b.amount ?? 100000]);
    ids.push(id);
  }
  return { a, lease, property: p, ids };
}
/** A confirmed staff payment allocated to `invoice` (no B-010 result flag is ON, so no result event is required). */
async function confirmedAllocation(lease: string, property: string, invoice: string, amount = 100000) {
  const pay = (await db.query<{ id: string }>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at)
    VALUES($1,$2,$3,'TWD',$4,'2090-04-02','bank_transfer','confirmed','manager_entry',$5,now()) RETURNING id::text`, [ORG_ID, property, lease, amount, USERS.admin])).rows[0].id;
  await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,$4)", [ORG_ID, pay, invoice, amount]);
}
const monthOf = async (invoice: string | null) => invoice === null ? null
  : (await db.query<{ m: string }>("SELECT to_char(period_start,'YYYY-MM') m FROM invoices WHERE id=$1", [invoice])).rows[0].m;
/** The row the month page shows a pending report on right now (moneyMonthReports' billRows for its own lease). */
async function pageRow(report: string, lease: string): Promise<string | null> {
  for (const month of ["2090-03", "2090-04", "2090-05", "2090-06"]) {
    const r = await moneyMonthReports(staff.manager, { month });
    if (r.state !== "ready") throw new Error(r.state);
    const hit = r.attached.find(x => x.id === report);
    if (hit) return hit.billRows.find(t => t.leaseId === lease)?.month ?? null;
  }
  return null;
}

test("Codex r4 #1: an allocation to another lease's bill never stores that bill; the database refuses a cross-lease row", async () => {
  await flags();
  const A = await rowLease([{ period: "2090-04-01", due: "2090-04-05" }, { period: "2090-05-01", due: "2090-05-05" }]);
  const B = await rowLease([{ period: "2090-04-01", due: "2090-04-05" }]);
  const id = await report(A.a.s, A.lease);
  // Same organization and currency: the allocation constraints allow it (the repro).
  await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,50000)", [ORG_ID, id, B.ids[0]]);
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "Synthetic: cross-lease" }), { ok: true });
  assert.equal(await storedRow(id), null, "never lease B's bill (on 09b9e7da this stored it)");
  await assert.rejects(db.query("UPDATE payments SET rejected_row_invoice_id=$2 WHERE id=$1", [id, B.ids[0]]),
    (e: unknown) => (e as { code?: string }).code === "23503", "the same-lease FK refuses it at the database");
  await db.query("UPDATE payments SET rejected_row_invoice_id=$2 WHERE id=$1", [id, A.ids[0]]);
});

test("Codex r4 #2: a stopped bill's allocation does not hide an unpaid month; the stored row is April, as on the month page", async () => {
  await flags();
  const L = await rowLease([
    { period: "2090-04-01", due: "2090-04-03", status: "written_off" }, { period: "2090-04-01", due: "2090-04-05" }, { period: "2090-05-01", due: "2090-05-05" }]);
  await confirmedAllocation(L.lease, L.property, L.ids[0]);
  const id = await report(L.a.s, L.lease);
  assert.equal(await pageRow(id, L.lease), "2090-04", "the month page shows the report on April");
  assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: "Synthetic: stopped bill" }), { ok: true });
  assert.equal(await storedRow(id), L.ids[1], "April's open bill (on 09b9e7da this stored May)");
});

test("Codex r4 property: for each fixture state the stored row equals the row the month page shows at reject time", async () => {
  await flags();
  const cases: { name: string; bills: Bill[]; setup?: (l: Awaited<ReturnType<typeof rowLease>>, report: string) => Promise<void> }[] = [
    { name: "two unpaid months → the older", bills: [{ period: "2090-04-01", due: "2090-04-05" }, { period: "2090-05-01", due: "2090-05-05" }] },
    { name: "April paid by a confirmed payment → May", bills: [{ period: "2090-04-01", due: "2090-04-05" }, { period: "2090-05-01", due: "2090-05-05" }],
      setup: async l => confirmedAllocation(l.lease, l.property, l.ids[0]) },
    { name: "stopped April bill with money, April still owes → April", bills: [{ period: "2090-04-01", due: "2090-04-03", status: "written_off" }, { period: "2090-04-01", due: "2090-04-05" }, { period: "2090-05-01", due: "2090-05-05" }],
      setup: async l => confirmedAllocation(l.lease, l.property, l.ids[0]) },
    { name: "only a void April bill → May", bills: [{ period: "2090-04-01", due: "2090-04-05", status: "void" }, { period: "2090-05-01", due: "2090-05-05" }] },
    { name: "the report allocated to May → May", bills: [{ period: "2090-04-01", due: "2090-04-05" }, { period: "2090-05-01", due: "2090-05-05" }],
      setup: async (l, r) => { await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,50000)", [ORG_ID, r, l.ids[1]]); } },
    { name: "two bills in the oldest month → its earliest-due bill", bills: [{ period: "2090-04-01", due: "2090-04-09" }, { period: "2090-04-01", due: "2090-04-02" }, { period: "2090-05-01", due: "2090-05-05" }] },
    { name: "nothing unpaid → no row", bills: [{ period: "2090-04-01", due: "2090-04-05" }], setup: async l => confirmedAllocation(l.lease, l.property, l.ids[0]) },
  ];
  for (const c of cases) {
    const l = await rowLease(c.bills);
    const id = await report(l.a.s, l.lease);
    await c.setup?.(l, id);
    const expected = await pageRow(id, l.lease);
    assert.deepEqual(await rejectReport(staff.manager, { paymentId: id, reason: `Synthetic: ${c.name}` }), { ok: true }, c.name);
    const stored = await storedRow(id);
    assert.equal(await monthOf(stored), expected, `${c.name}: stored row = the month page's row`);
    if (stored) {
      const same = (await db.query<{ ok: boolean }>(`SELECT i.lease_id = p.lease_id AND i.status NOT IN ('draft','void','written_off') AND i.due_date = (
          SELECT min(j.due_date) FROM invoices j WHERE j.lease_id = i.lease_id AND date_trunc('month', j.period_start) = date_trunc('month', i.period_start)
            AND j.status NOT IN ('draft','void','written_off')) AS ok FROM payments p JOIN invoices i ON i.id = p.rejected_row_invoice_id WHERE p.id=$1`, [id])).rows[0].ok;
      assert.equal(same, true, `${c.name}: an eligible bill of the report's own lease, the row's earliest due`);
    }
  }
});

async function fullBill(on: boolean) {
  if (on) return enableFullBillForTest(db, ORG_ID);
  await db.query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object('full_bill_v1', $2::boolean) WHERE id = $1", [ORG_ID, on]);
  await db.query(`INSERT INTO platform_settings(key, value) VALUES ('full_bill_v1', jsonb_build_object('enabled', $2::boolean, 'allowed_org_ids', jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [ORG_ID, on]);
}

test("J3.2 S2c (MGT-169-AC6 amended Q6/Q7): with full_bill_v1 ON the rent-only writer refuses every lease and writes nothing; OFF it issues as today", async () => {
  await flags({ previews: true, posting: true });
  const f = await billLeases(), ids = [f.one, f.two, f.part];
  const preview = mine(await readBillPreview(staff.admin, MONTH), ids);
  const entries = billsView(preview, false).entries;
  assert.equal(entries.length, 2);
  const before = await outbound();
  try {
    await fullBill(true);
    const refused = await generateBills(staff.admin, { month: MONTH, entries });
    assert.deepEqual(refused.outcomes.map(o => [o.leaseId, o.status]), [[f.one, "rejected_disabled"], [f.two, "rejected_disabled"]],
      "the complete monthly bill is the only monthly writer while full_bill_v1 is ON");
    for (const id of ids) assert.equal(await invoicesFor(id), 0);
    // The writer itself (also behind /api/monthly-rent-issue) refuses with the same state.
    const [leaseId, digest] = entries[0].split(":");
    assert.deepEqual(await writeMonthlyRent(staff.admin, { leaseId, month: MONTH, requestId: randomUUID(), expectedDigest: digest }), { status: "rejected_disabled" });
    assert.equal(await invoicesFor(f.one), 0);
    // A platform setting that names another org only is OFF for this org: the rent-only writer works.
    await db.query(`UPDATE platform_settings SET value = jsonb_build_object('enabled', true, 'allowed_org_ids', jsonb_build_array($1::text)) WHERE key = 'full_bill_v1'`, [ORG2_ID]);
    const issued = await generateBills(staff.admin, { month: MONTH, entries });
    assert.deepEqual(issued.outcomes.map(o => [o.leaseId, o.status]), [[f.one, "created"], [f.two, "created"]]);
    for (const [id, n] of [[f.one, 1], [f.two, 1], [f.part, 0]] as const) assert.equal(await invoicesFor(id), n);
  } finally {
    await fullBill(false);
  }
  assert.deepEqual(await outbound(), before, "generating sends nothing");
});
