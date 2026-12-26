// MGT-201 on an active MGT-158 paper lease. Only the disposable clone owned by scheduleHarness (test-database-clone.ts).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { nextMonth, replacedBill, type BillKept, type ImportedTerms } from "@/lib/imported-lease-terms";
import { stopHistory } from "./b124-lease-end";
import { incomeExpenseLines } from "./b3-income-report";
import { buildStoredConsent } from "./consent";
import { depositSettlementView, openSettlement } from "./deposit-settlement";
import { createLease, generateStatement, recordPayment } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { correctImportedLease, type CorrectImportedTerms } from "./imported-lease-terms";
import { generateFullBills } from "./j32-full-bill-generate";
import { fullBillRequest, fullBillView, readFullBillPreview } from "./j32-full-bill-preview";
import { readMgt180Lease } from "./mgt180-lease-page";
import { monthBounds } from "./money";
import { lockLeaseReports } from "./one-transfer";
import { saveOwnerFee } from "./owner-fee";
import { paperContractView3, recordPaperContract3, stagePaperFile3, voidPaperContract3 } from "./paper-contract-v3";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import { readReminderBill } from "./reminder-bill";
import { statementPreview } from "./statement-preview";
import type { Session } from "./types";

// One full month at the mistyped rent of NT$22,000.
const oldRent = 2_200_000;
// Two months at NT$22,000 give a deposit of NT$44,000.
const oldDeposit = 4_400_000;
// NT$22,000 rent + NT$44,000 deposit = NT$66,000.
const oldTotal = 6_600_000;
// The paper says NT$20,000 for one full month, including the next month.
const rent = 2_000_000;
// The paper says NT$40,000 for the two-month deposit.
const deposit = 4_000_000;
// NT$20,000 rent + NT$40,000 deposit = NT$60,000.
const total = 6_000_000;
const pdf = Buffer.from("%PDF-1.4\nSynthetic lease\n%%EOF\n");
let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;

function staff(who: "admin" | "manager" | "accountant" | "coastAdmin"): Session {
  const orgId = who === "coastAdmin" ? ORG2_ID : ORG_ID;
  return { userId: USERS[who], sessionId: h.sessions[who], kind: "staff", role: who === "coastAdmin" ? "admin" : who,
    orgId, liveOrgId: orgId, environment: "live", email: "staff@example.test", name: "Synthetic",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
}

test.before(async () => {
  h = await scheduleHarness();
  admin = staff("admin");
  await h.db.query(`UPDATE organizations SET feature_flags=feature_flags ||
    '{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"esign":true}'::jsonb WHERE id IN ($1,$2)`, [ORG_ID, ORG2_ID]);
  for (const key of ["billing_previews", "monthly_rent_posting", "lease_end_invoices", "id_sign_gate_v2", "notification_center_v2"]) {
    await h.db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1`, [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => { await h?.cleanup(); });

async function bills(leaseId: string) {
  return (await h.db.query(`SELECT i.status::text, i.source::text, i.total_minor::int AS total, i.paid_minor::int AS paid,
      i.period_start::text AS start, i.period_end::text AS "end", i.due_date::text AS due,
      (SELECT jsonb_agg(jsonb_build_array(il.charge_type,il.amount_minor,lower(il.service_period),upper(il.service_period)-1)
         ORDER BY il.line_no) FROM invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id) AS lines
    FROM invoices i WHERE i.org_id=$1 AND i.lease_id=$2 ORDER BY i.period_start, (i.status='void') DESC`, [ORG_ID, leaseId])).rows;
}

async function paperLease(mode?: "receipt" | "half" | "zero") {
  // Start next month, even on the last day of this one. No historical deposit hold or late-issue due date.
  const { property, today, endDate } = (await h.db.query<{ property: string; today: string; endDate: string }>(
    `INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')
     RETURNING id AS property, (statement_timestamp() AT TIME ZONE timezone)::date::text AS today,
       (date_trunc('month',statement_timestamp() AT TIME ZONE timezone) + interval '13 months' - interval '1 day')::date::text AS "endDate"`,
    [ORG_ID, "Paper " + randomUUID()])).rows[0];
  const month = nextMonth(today.slice(0, 7)), { start: firstDay, end } = monthBounds(month);
  // Last 15 days, inclusive. NT$22,000 x 15/30 = NT$11,000.
  const start = mode === "half" ? `${month}-${Number(end.slice(-2)) - 14}` : firstDay;
  const unit = (await h.db.query<{ id: string }>(`INSERT INTO units(org_id,property_id,label,rental_mode)
    VALUES($1,$2,'1F','whole_unit') RETURNING id`, [ORG_ID, property])).rows[0].id;
  await h.db.query(`INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id)
    VALUES($1,$2,'company',$3,$4)`, [ORG_ID, property, USERS.admin, randomUUID()]);
  const tenant = (await h.db.query<{ id: string }>("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG_ID, USERS.tenant])).rows[0].id;
  const monthly = mode === "zero" ? 0 : oldRent, agreed = mode === "zero" ? 0 : oldDeposit;
  const { leaseId } = await createLease(admin, { roomId: unit, tenantContactId: tenant, tenantName: "", tenantPhone: "", tenantEmail: "", lineUserId: "",
    startDate: start, endDate, rentMajor: monthly / 100, depositMonths: agreed ? 2 : 0, depositReason: "", dueDay: 5, firstPeriodProrate: true,
    splitMethod: "even", periodStart: start, periodEnd: end, billTotalMajor: null, usageKwh: null, rateMajor: null,
    rateSource: "bill_average", overrideReason: "", subUsages: [], idempotencyKey: randomUUID() });
  if (mode === "receipt") {
    const c = await h.begin();
    try {
      const receipt = await h.call(c, "b011_receipt_write", [randomUUID(), leaseId, null, null, today, "1000000", "bank_transfer", null, false, null, null, null]);
      assert.equal(receipt.status, "saved");
      await c.query("COMMIT");
    } finally { await h.close(c); }
  }
  const staged = await stagePaperFile3(admin, { requestId: randomUUID(), leaseId, fileName: "lease.pdf", bytes: new Uint8Array(pdf) });
  assert.ok(staged.ok, JSON.stringify(staged));
  const recorded = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId, signedOn: today, stagedIds: [staged.stagedId] });
  assert.ok(recorded.ok && recorded.activated && recorded.invoiceId, JSON.stringify(recorded));
  const original = await bills(leaseId);
  assert.equal(original.length, 1);
  const { due, ...first } = original[0];
  assert.match(due, /^\d{4}-\d{2}-\d{2}$/);
  // NT$44,000 less NT$10,000 already received leaves NT$34,000 to bill.
  const firstRent = mode === "half" ? 1_100_000 : monthly, firstDeposit = mode === "receipt" ? 3_400_000 : agreed;
  assert.deepEqual(first, { status: "open", source: "move_in", total: firstRent + firstDeposit, paid: 0, start, end,
    lines: [["rent", firstRent, start, end], ...(firstDeposit ? [["deposit", firstDeposit, null, null]] : [])] });
  assert.deepEqual(await terms(leaseId), { status: "active", esign: "fully_signed", rent: monthly, deposit: agreed, due: 5, start, endDate, basis: monthly });
  return { leaseId, property, month, today, start, end, endDate, invoiceId: recorded.invoiceId, contractId: recorded.contractId };
}
type Paper = Awaited<ReturnType<typeof paperLease>>;

async function terms(id: string) {
  return (await h.db.query(`SELECT status::text, esign_status::text AS esign, rent_amount_minor::int AS rent, deposit_amount_minor::int AS deposit,
    due_day::int AS due, start_date::text AS start, end_date::text AS "endDate", (first_period_basis->>'monthlyRentMinor')::int AS basis
    FROM leases WHERE org_id=$1 AND id=$2`, [ORG_ID, id])).rows[0];
}

async function facts(leaseId: string) {
  const page = await readMgt180Lease(admin, leaseId);
  assert.equal(page.state, "ready");
  assert.ok(page.lease.correction);
  return page.lease.correction.facts;
}

async function change(x: Pick<Paper, "leaseId">, over: Partial<ImportedTerms> = {}): Promise<CorrectImportedTerms> {
  const f = await facts(x.leaseId);
  const next = { rentMinor: rent, depositMinor: deposit, dueDay: 12, startDate: f.startDate, endDate: f.endDate, ...over };
  return { leaseId: x.leaseId, version: f.version, idempotencyKey: randomUUID(), reason: "依紙本更正", depositReason: "",
    ...next, bill: replacedBill(f, next) };
}

async function correct(x: Paper) {
  const result = await correctImportedLease(admin, await change(x));
  assert.equal(result.state, "saved", "MGT-201 must let an admin correct rent and deposit on an active lease recorded on paper");
}

async function ledger(leaseId: string) {
  return (await h.db.query(`SELECT account, sum(amount_minor)::int AS net, count(*)::int AS entries
    FROM ledger_entries WHERE org_id=$1 AND lease_id=$2 GROUP BY account ORDER BY account::text`, [ORG_ID, leaseId])).rows;
}

test("MGT-201-AC5/6/9/10: one save replaces the first bill and posting, retains the paper and tells the tenant", async () => {
  const x = await paperLease(), [original] = await bills(x.leaseId), paper = await paperContractView3(admin, x.leaseId);
  assert.ok(paper?.contract);
  const input = await change(x), due = new Date(Date.parse(x.today) + 7 * 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(input.bill, { invoiceId: x.invoiceId, month: x.month, oldMinor: oldTotal, newMinor: total, dueOn: due });
  assert.equal((await correctImportedLease(admin, input)).state, "saved");
  assert.deepEqual(await terms(x.leaseId), { status: "active", esign: "fully_signed", rent, deposit, due: 12, start: x.start, endDate: x.endDate, basis: rent });
  assert.deepEqual(await bills(x.leaseId), [{ ...original, status: "void" },
    { status: "open", source: "move_in", total, paid: 0, start: x.start, end: x.end, due,
      lines: [["rent", rent, x.start, x.end], ["deposit", deposit, null, null]] }]);
  // +66,000 - 66,000 + 60,000 receivable, against 20,000 rent and 40,000 held.
  assert.deepEqual(await ledger(x.leaseId), [
    { account: "deposits_held", net: -deposit, entries: 3 }, { account: "rental_income", net: -rent, entries: 3 },
    { account: "tenant_receivable", net: total, entries: 3 },
  ]);
  assert.deepEqual(await readReminderBill(h.db, ORG_ID, x.leaseId, x.invoiceId), { state: "due", month: x.month, balanceMinor: total, dueOn: due });
  assert.deepEqual((await h.db.query(`SELECT table_name FROM audit_log WHERE org_id=$1 AND request_id LIKE $2 AND reason=$3`,
    [ORG_ID, `mgt201:${input.idempotencyKey}:%`, input.reason])).rows, [{ table_name: "leases" }]);
  // 看紀錄 on the money page: the administrator's own reason and the old total.
  const history = await stopHistory(admin, x.leaseId, x.month, { enabled: async () => true });
  assert.equal(history.state, "ready");
  assert.deepEqual(history.lines.map(l => [l.kind, l.reason, l.amountMinor, l.month, l.charge]), [["void", input.reason, String(oldTotal), x.month, "bill"]]);
  assert.deepEqual(await paperContractView3(admin, x.leaseId), paper);
  const page = await readMgt180Lease(admin, x.leaseId);
  assert.equal(page.state, "ready");
  assert.ok(page.lease.correction, "Recorded paper must expose the existing correction form");
  assert.equal(page.lease.correction.facts.billed, true);
  const notices = await h.db.query(`SELECT r.persona, r.principal_user_id AS recipient, c.changes, c.applies, c.month FROM app.mgt201_corrections c
    JOIN app.b028_center_events e ON e.org_id=c.org_id AND e.mgt201_correction_id=c.id
    JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
    WHERE c.org_id=$1 AND c.lease_id=$2 AND e.kind='lease_terms_corrected'`, [ORG_ID, x.leaseId]);
  assert.deepEqual(notices.rows, [{ persona: "tenant", recipient: USERS.tenant, applies: "from", month: x.month, changes: [
    { field: "rent", from: oldRent, to: rent }, { field: "deposit", from: oldDeposit, to: deposit }, { field: "dueDay", from: 5, to: 12 },
    { field: "bill", month: x.month, totalMinor: total, dueOn: due, dueDayFrom: nextMonth(x.month) },
  ] }]);
});

async function voidPaper(x: Paper) {
  const result = await voidPaperContract3(admin, { leaseId: x.leaseId, contractId: x.contractId, requestId: randomUUID(), reason: "重新核對" });
  assert.ok(result.ok, JSON.stringify(result));
}

test("MGT-201-AC1: the same form and save work after the paper was voided", async () => {
  const x = await paperLease();
  await voidPaper(x);
  const page = await readMgt180Lease(admin, x.leaseId);
  assert.equal(page.state, "ready");
  assert.ok(page.lease.correction, "A voided paper contract still qualifies the active lease for MGT-201");
  assert.equal(page.lease.correction.facts.billed, true);
  const input = { ...await change(x), version: page.lease.correction.facts.version };
  assert.equal((await correctImportedLease(admin, input)).state, "saved");
  assert.equal((await terms(x.leaseId)).esign, "not_sent");
  assert.equal((await paperContractView3(admin, x.leaseId))?.voidedCount, 1);
});

async function checkNextMonth(x: Paper) {
  const leaseId = x.leaseId, month = nextMonth(x.month), { start, end } = monthBounds(month);
  const preview = await readFullBillPreview(admin, month);
  assert.equal(preview.state, "ready");
  const row = preview.rows.find(r => r.leaseId === leaseId);
  assert.ok(row && row.state === "ready" && row.digest, `Expected a bill in 帳單預覽 for ${month}, got ${row?.reason ?? row?.state}`);
  assert.equal(row.firstBill, false);
  assert.equal(Number(row.totalMinor), rent);
  assert.deepEqual(row.parts.filter(p => p.state === "ready").map(p => [p.kind, Number(p.amountMinor)]), [["rent", rent]]);
  const request = { month, rows: [{ leaseId, digest: row.digest }] };
  assert.deepEqual((await generateFullBills(admin, request)).outcomes, [{ leaseId, status: "issued" }]);
  assert.deepEqual((await generateFullBills(admin, request)).outcomes, [{ leaseId, status: "replayed" }]);
  assert.deepEqual((await bills(leaseId)).filter(b => b.start === start), [
    { status: "open", source: "recurring", total: rent, paid: 0, start, end, due: `${month}-12`, lines: [["rent", rent, start, end]] },
  ]);
}

test("MGT-201-AC10 / MGT-169-AC6: 帳單預覽 identifies the reissue, skips it and bills the next month once", async () => {
  const x = await paperLease();
  await correct(x);
  const made = await bills(x.leaseId);
  assert.deepEqual(made.map(b => b.status), ["void", "open"]);
  const preview = await readFullBillPreview(admin, x.month);
  assert.equal(preview.state, "ready");
  const row = preview.rows.find(r => r.leaseId === x.leaseId);
  assert.ok(row && row.state === "unsupported" && row.reason === "voided_month" && row.reissued);
  const request = fullBillRequest(fullBillView({ ...preview, rows: [row] }));
  assert.deepEqual(request.rows, []);
  assert.deepEqual((await generateFullBills(admin, request)).outcomes, []);
  assert.deepEqual(await bills(x.leaseId), made);
  await checkNextMonth(x);
});

async function kept(x: Paper, why: BillKept | "several") {
  const before = await bills(x.leaseId);
  assert.deepEqual((await facts(x.leaseId)).paperLease?.bill, why === "several" ? { state: "several" } : { state: "kept", month: x.month, why });
  await correct(x);
  const lease = await terms(x.leaseId);
  assert.deepEqual([lease.rent, lease.deposit, lease.basis, lease.due], [rent, deposit, rent, 12]);
  assert.deepEqual(await bills(x.leaseId), before);
}

async function report(x: Paper) {
  const tenant: Session = { ...admin, kind: "tenant", role: null, userId: USERS.tenant, sessionId: h.sessions.tenant, leaseId: x.leaseId };
  const result = await recordPayment(tenant, { leaseId: x.leaseId, amountMajor: 66_000, paidOn: x.today, last5: "12345", reference: "" });
  assert.equal(result.status, "submitted");
}

test("MGT-201-AC4: with the original bill still open, the next month uses the corrected rent and due day without a second deposit", async () => {
  const x = await paperLease();
  await report(x);
  await kept(x, "reported");
  await checkNextMonth(x);
});

async function ownerFor(x: Paper) {
  const owner = (await h.db.query<{ id: string }>("INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'Paper owner') RETURNING id", [ORG_ID])).rows[0].id;
  await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4)", [ORG_ID, x.property, owner, `${x.today.slice(0, 7)}-01`]);
  assert.ok((await saveOwnerFee(admin, { ownerId: owner, kind: "none" })).ok);
  return owner;
}

test("MGT-201-AC4/10: payment takes precedence and an issued owner's report keeps the original rent", async () => {
  const x = await paperLease(), month = x.today.slice(0, 7), owner = await ownerFor(x);
  await recordPayment(admin, { leaseId: x.leaseId, amountMajor: 66_000, paidOn: x.today, last5: "12345", reference: "", requestId: randomUUID() });
  const preview = await statementPreview(admin, owner, month);
  assert.ok(preview);
  const { statementId } = await generateStatement(admin, { ownerContactId: owner, month, previewFingerprint: preview.fingerprint });
  const issued = async () => (await h.db.query(`SELECT to_jsonb(s) AS statement, s.rent_received_minor::int AS rent, d.detail
    FROM owner_statements s JOIN app.owner_statement_details d ON d.org_id=s.org_id AND d.statement_id=s.id AND d.version_id IS NULL
    WHERE s.org_id=$1 AND s.id=$2 AND s.status='issued'`, [ORG_ID, statementId])).rows;
  const before = await issued();
  assert.equal(before.length, 1);
  assert.equal(before[0].rent, oldRent);
  await kept(x, "paid");
  assert.deepEqual(await issued(), before);
});

test("MGT-201-AC3: move-out settlement reads the corrected agreement without inventing a receipt", async () => {
  const x = await paperLease();
  await correct(x);
  const { leaseId } = x;
  const opened = await openSettlement(admin, { leaseId, requestId: randomUUID() });
  assert.ok(opened.ok, JSON.stringify(opened));
  const read = await depositSettlementView(admin, leaseId);
  assert.equal(read.state, "ready");
  assert.equal(Number(read.view.agreedDepositMinor), deposit);
  // Nothing was paid on this lease, so the settlement holds NT$0.
  assert.equal((await h.db.query("SELECT deposit_held_minor::int AS held FROM app.deposit_settlement_records WHERE id=$1", [opened.settlementId])).rows[0].held, 0);
});

test("MGT-201-AC1/5/7: manager, accountant, another company's admin and a blank reason are refused", async () => {
  const x = await paperLease(), before = await terms(x.leaseId), input = await change(x);
  for (const who of ["manager", "accountant"] as const) {
    await assert.rejects(correctImportedLease(staff(who), input), { key: "errors.forbidden" });
  }
  await assert.rejects(correctImportedLease(staff("coastAdmin"), input), { key: "errors.notFound" });
  await assert.rejects(correctImportedLease(admin, { ...input, reason: "  " }), { key: "errors.required" });
  assert.deepEqual(await terms(x.leaseId), before);
});

test("MGT-201-AC2: the first bill locks the start date and a refused save changes no term", async () => {
  const x = await paperLease(), before = await terms(x.leaseId);
  assert.deepEqual(await correctImportedLease(admin, { ...await change(x), startDate: `${x.month}-02` }),
    { state: "fields", problems: [{ field: "startDate", why: "billed" }] });
  assert.deepEqual(await terms(x.leaseId), before);
});

for (const status of ["sent", "fully_signed"] as const) test(`MGT-201-AC7: online signing (${status}) blocks correction even with a paper history`, async () => {
  const x = await paperLease();
  await voidPaper(x);
  // MGT-201's synthetic signing evidence, confined to these two inserts. All reads and the actual save run with triggers on.
  const caseId = randomUUID(), digest = createHash("sha256").update(pdf).digest("hex");
  await h.db.query("BEGIN");
  try {
    await h.db.query("ALTER TABLE esign_cases DISABLE TRIGGER USER; ALTER TABLE esign_versions DISABLE TRIGGER USER");
    await h.db.query("INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,'infinity')", [caseId, ORG_ID, x.leaseId, USERS.admin]);
    await h.db.query(`INSERT INTO esign_versions(id,case_id,status,body,pdf_bytes,content_digest,state,retention_until,sign_by,final_pdf_bytes,final_digest,completed_at)
      VALUES($1,$2,$3,'fixture',$4,$5,'{}','infinity',now()+interval '1 day',CASE WHEN $6 THEN $4::bytea END,CASE WHEN $6 THEN $5::text END,CASE WHEN $6 THEN now() END)`,
    [randomUUID(), caseId, status, pdf, digest, status === "fully_signed"]);
    await h.db.query("ALTER TABLE esign_cases ENABLE TRIGGER USER; ALTER TABLE esign_versions ENABLE TRIGGER USER");
    await h.db.query("COMMIT");
  } catch (error) { await h.db.query("ROLLBACK"); throw error; }
  const before = await terms(x.leaseId);
  assert.deepEqual(await correctImportedLease(admin, await change(x)), { state: status === "sent" ? "signing" : "signed" });
  assert.deepEqual(await terms(x.leaseId), before);
});

test("MGT-201-AC10: the replacement takes the same recorded deposit off once", async () => {
  const x = await paperLease("receipt");
  await correct(x);
  // NT$20,000 + (40,000 - 10,000) = 50,000.
  const rows = await bills(x.leaseId);
  assert.deepEqual(rows.map(b => [b.status, b.total]), [["void", 5_600_000], ["open", 5_000_000]]);
  assert.deepEqual(rows[1].lines, [["rent", rent, x.start, x.end], ["deposit", 3_000_000, null, null]]);
  assert.deepEqual((await h.db.query(`SELECT r.amount_minor::int AS taken FROM app.mgt224_bill_receipts r
    JOIN invoices i ON i.org_id=r.org_id AND i.id=r.invoice_id WHERE r.org_id=$1 AND r.lease_id=$2 AND i.status='open'`,
    [ORG_ID, x.leaseId])).rows, [{ taken: 1_000_000 }]);
});

/** NT$500 of electricity for the bill's month, registered and waiting for the next bill. */
async function electricity(x: Paper) {
  const unit = (await h.db.query<{ id: string }>("SELECT unit_id AS id FROM leases WHERE org_id=$1 AND id=$2", [ORG_ID, x.leaseId])).rows[0].id;
  await h.db.query("UPDATE units SET electricity_method='by_reading' WHERE org_id=$1 AND id=$2", [ORG_ID, unit]);
  const meter = (await h.db.query<{ id: string }>(`INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit)
    VALUES($1,$2,$3,'electricity','tenant','none','fixed_rate',500) RETURNING id`, [ORG_ID, x.property, unit])).rows[0].id;
  const bill = (await h.db.query<{ id: string }>(`INSERT INTO utility_bills(org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor)
    VALUES($1,$2,$3,$4,'TWD',100,50000) RETURNING id`, [ORG_ID, meter, x.start, x.end])).rows[0].id;
  const run = (await h.db.query<{ id: string }>(`INSERT INTO utility_allocation_runs(org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,
      split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
    VALUES($1,$2,$3,$4,$5,$6,'none','fixed_rate','TWD',100,500,50000,'approved',$7,now()) RETURNING id`,
  [ORG_ID, meter, unit, bill, x.start, x.end, USERS.admin])).rows[0].id;
  const line = (await h.db.query<{ id: string }>(`INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,share_ratio,allocated_usage,amount_minor,bearer)
    VALUES($1,$2,$3,1,100,50000,'tenant') RETURNING id`, [ORG_ID, run, x.leaseId])).rows[0].id;
  await h.db.query(`INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,amount_minor,currency,calculation,registered_by)
    VALUES($1,$2,$3,$4,$5,$6,50000,'TWD','{"kwh":"100","method":"by_reading"}',$7)`, [ORG_ID, x.leaseId, run, line, x.start, x.end, USERS.admin]);
  return { run, line };
}

test("MGT-201-AC10: electricity waiting for a bill doesn't stop the replacement and goes on the next month's bill once", async () => {
  const x = await paperLease(), { run, line } = await electricity(x);
  await correct(x);
  const [old, made] = await bills(x.leaseId);
  assert.deepEqual([old.status, made.status, made.total, made.lines], ["void", "open", total, [["rent", rent, x.start, x.end], ["deposit", deposit, null, null]]]);
  assert.deepEqual((await h.db.query(`SELECT r.status::text, (SELECT count(*)::int FROM invoice_lines il WHERE il.org_id=r.org_id AND il.allocation_line_id=$3) AS billed
    FROM utility_allocation_runs r WHERE r.org_id=$1 AND r.id=$2`, [ORG_ID, run, line])).rows, [{ status: "approved", billed: 0 }]);
  const month = nextMonth(x.month), preview = await readFullBillPreview(admin, month);
  assert.equal(preview.state, "ready");
  const row = preview.rows.find(r => r.leaseId === x.leaseId);
  assert.ok(row && row.state === "ready" && row.digest, row?.reason ?? row?.state);
  // NT$20,000 rent + NT$500 electricity.
  assert.equal(Number(row.totalMinor), 2_050_000);
  assert.deepEqual((await generateFullBills(admin, { month, rows: [{ leaseId: x.leaseId, digest: row.digest }] })).outcomes, [{ leaseId: x.leaseId, status: "issued" }]);
  assert.deepEqual((await bills(x.leaseId)).map(b => [b.status, b.total]), [["void", oldTotal], ["open", total], ["open", 2_050_000]]);
});

test("MGT-201-AC10: prorate the rent again for the same 15 days", async () => {
  const x = await paperLease("half");
  await correct(x);
  // NT$20,000 x 15/30 + 40,000 = 50,000.
  const rows = await bills(x.leaseId);
  assert.deepEqual(rows.map(b => [b.status, b.total]), [["void", 5_500_000], ["open", 5_000_000]]);
  assert.deepEqual(rows[1].lines, [["rent", 1_000_000, x.start, x.end], ["deposit", deposit, null, null]]);
});

test("MGT-201-AC10: even a second draft counts", async () => {
  const x = await paperLease();
  await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status)
    VALUES($1,$2,$3,$4,'TWD',$5,$6,$6,'draft')`, [ORG_ID, x.property, x.leaseId, randomUUID(), x.today, x.start]);
  await kept(x, "several");
});

test("MGT-201-AC10: a draft deposit settlement names the bill", async () => {
  const x = await paperLease(), opened = await openSettlement(admin, { leaseId: x.leaseId, requestId: randomUUID() });
  assert.ok(opened.ok);
  await h.db.query(`INSERT INTO app.deposit_settlement_lines(org_id,lease_id,settlement_id,version_no,seq,item_key,amount_minor,currency,reason,source_invoice_id,created_by)
    VALUES($1,$2,$3,1,1,'rent',100,'TWD','Synthetic',$4,$5)`, [ORG_ID, x.leaseId, opened.settlementId, x.invoiceId, USERS.admin]);
  await kept(x, "deducted");
});

test("MGT-201-AC10: an issued statement holds the invoice even without an allocation", async () => {
  const x = await paperLease(), owner = await ownerFor(x);
  // Isolate the report check. A paid bill would give 'paid' first.
  const { id } = (await h.db.query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_by,issued_at)
    VALUES($1,$2,'TWD',$3,$4,'issued',$5,now()) RETURNING id`, [ORG_ID, owner, x.start, x.end, USERS.admin])).rows[0];
  await h.db.query("UPDATE invoices SET owner_statement_id=$1 WHERE id=$2", [id, x.invoiceId]);
  await kept(x, "statement");
});

test("MGT-201-AC10: closing a later month closes this bill's month too", async () => {
  const x = await paperLease();
  const { id } = (await h.db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3) RETURNING id",
    [ORG_ID, nextMonth(x.month) + "-01", USERS.admin])).rows[0];
  try { await kept(x, "closed"); }
  finally { await h.db.query("DELETE FROM month_closes WHERE id=$1", [id]); }
});

test("MGT-201-AC10: an extra charge stays on its bill", async () => {
  const x = await paperLease();
  await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,3,'add_on','Synthetic',100,100)`, [ORG_ID, x.invoiceId]);
  await kept(x, "charges");
});

test("MGT-201-AC10: a recurring bill stays with 帳單預覽", async () => {
  const x = await paperLease();
  await h.db.query("UPDATE invoices SET source='recurring' WHERE id=$1", [x.invoiceId]);
  await kept(x, "preview");
});

test("MGT-201-AC10: a zero bill has no posting to reverse or positive amount to stop", async () => {
  const x = await paperLease("zero");
  await kept(x, "charges");
  assert.deepEqual(await ledger(x.leaseId), []);
});

test("MGT-201-AC9: an imported lease never offers or announces a replacement", async () => {
  const leaseId = await h.fixture("Asia/Taipei"), f = await facts(leaseId);
  await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status,source,total_minor)
    SELECT org_id,property_id,id,$2,currency,$3,$3,start_date,'open','recurring',rent_amount_minor FROM leases WHERE id=$1`,
    [leaseId, randomUUID(), f.today]);
  const before = await bills(leaseId);
  assert.equal("paperLease" in await facts(leaseId), false);
  const input = await change({ leaseId }, { depositMinor: f.depositMinor });
  assert.equal(input.bill, null);
  assert.equal((await correctImportedLease(admin, input)).state, "saved");
  assert.equal((await terms(leaseId)).rent, rent);
  assert.deepEqual(await bills(leaseId), before);
  assert.equal((await h.db.query(`SELECT 1 FROM app.mgt201_corrections WHERE lease_id=$1 AND changes @> '[{"field":"bill"}]'`, [leaseId])).rowCount, 0);
});

test("MGT-201-AC10: a payment report after the dialog makes the save stale", async () => {
  const x = await paperLease(), input = await change(x), before = await terms(x.leaseId), original = await bills(x.leaseId);
  assert.ok(input.bill);
  await report(x);
  assert.deepEqual(await correctImportedLease(admin, input), { state: "stale" });
  assert.deepEqual(await terms(x.leaseId), before);
  assert.deepEqual(await bills(x.leaseId), original);
});

test("MGT-201-AC10: a missing or different announcement saves nothing", async () => {
  const x = await paperLease(), input = await change(x), before = await terms(x.leaseId);
  const b = input.bill;
  assert.ok(b);
  for (const bill of [null, { ...b, invoiceId: randomUUID() }, { ...b, month: nextMonth(x.month) },
    { ...b, oldMinor: total }, { ...b, newMinor: oldTotal }, { ...b, dueOn: x.today }]) {
    assert.deepEqual(await correctImportedLease(admin, { ...input, bill }), { state: "stale" });
  }
  assert.deepEqual(await terms(x.leaseId), before);
  assert.deepEqual((await bills(x.leaseId)).map(row => row.total), [oldTotal]);
});

test("MGT-201-AC10: the correction waits for b087 before the lease, then sees the report", async () => {
  const x = await paperLease(), input = await change(x), other = await h.begin("tenant");
  try {
    await lockLeaseReports(other, ORG_ID, x.leaseId);
    const { pid } = (await other.query("SELECT pg_backend_pid() AS pid")).rows[0];
    const saving = correctImportedLease(admin, input).catch((error: unknown) => error);
    for (let n = 0; n < 200; n++) {
      if ((await h.db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [pid])).rowCount) break;
      if (n === 199) assert.fail("the correction did not wait for the reporting connection");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await other.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
      SELECT $1,$2,$3,contact_id,'TWD',$4,$5,'bank_transfer','submitted','tenant_portal',$6,'12345' FROM lease_parties
      WHERE org_id=$1 AND lease_id=$3 AND role='primary'`, [ORG_ID, x.property, x.leaseId, oldTotal, x.today, USERS.tenant]);
    await other.query("COMMIT");
    assert.deepEqual(await saving, { state: "stale" });
    assert.equal((await terms(x.leaseId)).rent, oldRent);
    assert.deepEqual((await bills(x.leaseId)).map(b => b.total), [oldTotal]);
  } finally { await h.close(other); }
});

test("MGT-201-AC10: two admins saving the same version issue one replacement", async () => {
  const x = await paperLease(), input = await change(x);
  const second = { ...admin, userId: randomUUID(), sessionId: randomUUID() };
  await h.db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [second.userId, second.userId + "@example.test"]);
  await h.db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [second.sessionId, second.userId, randomUUID()]);
  await h.db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [ORG_ID, second.userId]);
  const answers = await Promise.all([correctImportedLease(admin, input), correctImportedLease(second, { ...input, idempotencyKey: randomUUID() })]);
  assert.deepEqual(answers.map(a => a.state).sort(), ["saved", "stale"]);
  assert.deepEqual((await bills(x.leaseId)).map(b => [b.status, b.total]), [["void", oldTotal], ["open", total]]);
});

test("MGT-201-AC10: replay returns saved without a second stop or replacement", async () => {
  const x = await paperLease(), input = await change(x);
  for (let n = 0; n < 2; n++) assert.equal((await correctImportedLease(admin, input)).state, "saved");
  assert.deepEqual((await bills(x.leaseId)).map(b => [b.status, b.total]), [["void", oldTotal], ["open", total]]);
  assert.equal((await h.db.query("SELECT 1 FROM app.b124_invoice_stops WHERE invoice_id=$1", [x.invoiceId])).rowCount, 1);
});

test("MGT-201-AC10: failed replacement rolls back the terms, stop and reversal", async () => {
  const x = await paperLease(), input = await change(x);
  const before = await terms(x.leaseId), original = await bills(x.leaseId), entries = await ledger(x.leaseId);
  await h.db.query(`CREATE FUNCTION app.mgt201_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic replacement refusal' USING ERRCODE='P2010'; END $$;
    CREATE TRIGGER mgt201_test_refuse BEFORE INSERT ON invoices FOR EACH ROW
      WHEN (NEW.source='move_in') EXECUTE FUNCTION app.mgt201_test_refuse()`);
  try { await assert.rejects(correctImportedLease(admin, input), { cause: { code: "P2010" } }); }
  finally { await h.db.query("DROP TRIGGER mgt201_test_refuse ON invoices; DROP FUNCTION app.mgt201_test_refuse()"); }
  assert.deepEqual(await terms(x.leaseId), before);
  assert.deepEqual(await bills(x.leaseId), original);
  assert.deepEqual(await ledger(x.leaseId), entries);
  assert.equal((await h.db.query("SELECT 1 FROM app.b124_invoice_stops WHERE invoice_id=$1", [x.invoiceId])).rowCount, 0);
});

test("MGT-201-AC9: only the end date changes, including in the calculation", async () => {
  const x = await paperLease(), before = await bills(x.leaseId), endDate = x.endDate.slice(0, 8) + "15";
  const input = await change(x, { rentMinor: oldRent, depositMinor: oldDeposit, dueDay: 5, endDate });
  assert.equal(input.bill, null);
  assert.equal((await correctImportedLease(admin, input)).state, "saved");
  assert.equal((await terms(x.leaseId)).endDate, endDate);
  const bill = (await facts(x.leaseId)).paperLease?.bill;
  assert.ok(bill?.state === "own" && bill.basis?.endDate === endDate);
  assert.deepEqual(await bills(x.leaseId), before);
});

test("MGT-201-AC10: correcting the split without changing the total keeps the first bill", async () => {
  const x = await paperLease(), before = await bills(x.leaseId);
  // NT$26,000 + 40,000 = 66,000, the same total as 22,000 + 44,000.
  const input = await change(x, { rentMinor: 2_600_000, dueDay: 5 });
  assert.equal(input.bill, null);
  assert.equal((await correctImportedLease(admin, input)).state, "saved");
  assert.equal((await terms(x.leaseId)).basis, 2_600_000);
  assert.deepEqual(await bills(x.leaseId), before);
});

test("MGT-201-AC10: income and owner preview each count NT$20,000 rent once", async () => {
  const x = await paperLease(), owner = await ownerFor(x);
  await correct(x);
  // NT$60,000 received today. Income recognizes early rent in the service month, the owner sees the receipt this month.
  await recordPayment(admin, { leaseId: x.leaseId, amountMajor: 60_000, paidOn: x.today, last5: "12345", reference: "", requestId: randomUUID() });
  const income = await incomeExpenseLines(admin, { month: x.month, property: x.property });
  assert.equal(income.state, "ready");
  assert.deepEqual(income.rows.filter(r => r.itemType === "rent").map(r => Number(r.amountMinor)), [rent]);
  assert.equal((await statementPreview(admin, owner, x.today.slice(0, 7)))?.rent, BigInt(rent));
});

test("MGT-201-AC9/10: undo removes just the two functions and the migration applies again", async () => {
  const file = "20261231235900_paper_lease_correction.sql";
  const functions = async () => (await h.db.query(`SELECT pronamespace::regnamespace::text||'.'||proname||'('||oidvectortypes(proargtypes)||')' AS signature FROM pg_proc
    WHERE pronamespace IN ('app'::regnamespace,'public'::regnamespace) ORDER BY signature`)).rows.map(r => r.signature as string);
  const applied = await functions(), added = applied.filter(s => /^app\.mgt201_(paper_bill|correct_paper)\(/.test(s));
  assert.equal(added.length, 2);
  await h.db.query(readFileSync(`scripts/rollback/${file}`, "utf8"));
  assert.deepEqual(await functions(), applied.filter(s => !added.includes(s)));
  await h.db.query(readFileSync(`supabase/migrations/${file}`, "utf8"));
  assert.deepEqual(await functions(), applied);
  const grants = await h.db.query(`SELECT proname, provolatile, prosecdef, has_function_privilege('anon',oid,'EXECUTE') AS anon,
    has_function_privilege('authenticated',oid,'EXECUTE') AS staff, has_function_privilege('service_role',oid,'EXECUTE') AS service
    FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname IN ('mgt201_paper_bill','mgt201_correct_paper') ORDER BY proname`);
  const roles = { prosecdef: true, anon: false, staff: false, service: true };
  assert.deepEqual(grants.rows, [{ proname: "mgt201_correct_paper", provolatile: "v", ...roles }, { proname: "mgt201_paper_bill", provolatile: "s", ...roles }]);
});
