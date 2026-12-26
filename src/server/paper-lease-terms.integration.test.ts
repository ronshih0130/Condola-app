// MGT-201 on an active MGT-158 paper lease. Only the disposable clone owned by scheduleHarness (test-database-clone.ts).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { nextMonth } from "@/lib/imported-lease-terms";
import { stopLeaseEndBill } from "./b124-lease-end";
import { buildStoredConsent } from "./consent";
import { depositSettlementView, openSettlement } from "./deposit-settlement";
import { createLease, generateStatement, recordPayment } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG2_ID } from "./ids";
import { correctImportedLease, type CorrectImportedTerms } from "./imported-lease-terms";
import { generateFullBills } from "./j32-full-bill-generate";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { readMgt180Lease } from "./mgt180-lease-page";
import { monthBounds } from "./money";
import { saveOwnerFee } from "./owner-fee";
import { paperContractView3, recordPaperContract3, stagePaperFile3, voidPaperContract3 } from "./paper-contract-v3";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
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

async function paperLease() {
  // Start next month, even on the last day of this one. No historical deposit hold or late-issue due date.
  const { property, today, endDate } = (await h.db.query<{ property: string; today: string; endDate: string }>(
    `INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')
     RETURNING id AS property, (statement_timestamp() AT TIME ZONE timezone)::date::text AS today,
       (date_trunc('month',statement_timestamp() AT TIME ZONE timezone) + interval '13 months' - interval '1 day')::date::text AS "endDate"`,
    [ORG_ID, "Paper " + randomUUID()])).rows[0];
  const month = nextMonth(today.slice(0, 7)), { start, end } = monthBounds(month);
  const unit = (await h.db.query<{ id: string }>(`INSERT INTO units(org_id,property_id,label,rental_mode)
    VALUES($1,$2,'1F','whole_unit') RETURNING id`, [ORG_ID, property])).rows[0].id;
  await h.db.query(`INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id)
    VALUES($1,$2,'company',$3,$4)`, [ORG_ID, property, USERS.admin, randomUUID()]);
  const tenant = (await h.db.query<{ id: string }>("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG_ID, USERS.tenant])).rows[0].id;
  const { leaseId } = await createLease(admin, { roomId: unit, tenantContactId: tenant, tenantName: "", tenantPhone: "", tenantEmail: "", lineUserId: "",
    startDate: start, endDate, rentMajor: 22_000, depositMonths: 2, depositReason: "", dueDay: 5, firstPeriodProrate: true,
    splitMethod: "even", periodStart: start, periodEnd: end, billTotalMajor: null, usageKwh: null, rateMajor: null,
    rateSource: "bill_average", overrideReason: "", subUsages: [], idempotencyKey: randomUUID() });
  const staged = await stagePaperFile3(admin, { requestId: randomUUID(), leaseId, fileName: "lease.pdf", bytes: new Uint8Array(pdf) });
  assert.ok(staged.ok, JSON.stringify(staged));
  const recorded = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId, signedOn: today, stagedIds: [staged.stagedId] });
  assert.ok(recorded.ok && recorded.activated && recorded.invoiceId, JSON.stringify(recorded));
  const original = await bills(leaseId);
  assert.equal(original.length, 1);
  const { due, ...first } = original[0];
  assert.match(due, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(first, { status: "open", source: "move_in", total: oldTotal, paid: 0, start, end,
    lines: [["rent", oldRent, start, end], ["deposit", oldDeposit, null, null]] });
  assert.deepEqual(await terms(leaseId), { status: "active", esign: "fully_signed", rent: oldRent, deposit: oldDeposit, due: 5, start, endDate, basis: oldRent });
  return { leaseId, property, month, today, start, end, endDate, invoiceId: recorded.invoiceId, contractId: recorded.contractId };
}
type Paper = Awaited<ReturnType<typeof paperLease>>;

async function terms(id: string) {
  return (await h.db.query(`SELECT status::text, esign_status::text AS esign, rent_amount_minor::int AS rent, deposit_amount_minor::int AS deposit,
    due_day::int AS due, start_date::text AS start, end_date::text AS "endDate", (first_period_basis->>'monthlyRentMinor')::int AS basis
    FROM leases WHERE org_id=$1 AND id=$2`, [ORG_ID, id])).rows[0];
}

// The page currently omits the form. Use its exact FACTS_SQL version so the red assertion exercises the locked save, even today.
async function change(x: Paper): Promise<CorrectImportedTerms> {
  const { version } = (await h.db.query<{ version: string }>(`SELECT l.updated_at::text || '|' ||
    md5(coalesce((SELECT string_agg(i.id::text || (i.status::text IN ('void','written_off','draft'))::text, ',' ORDER BY i.id)
      FROM invoices i WHERE i.org_id=l.org_id AND i.lease_id=l.id), '')) AS version
    FROM leases l WHERE l.org_id=$1 AND l.id=$2`, [ORG_ID, x.leaseId])).rows[0];
  return { leaseId: x.leaseId, version, idempotencyKey: randomUUID(), reason: "依紙本更正", depositReason: "",
    rentMinor: rent, depositMinor: deposit, dueDay: 12, startDate: x.start, endDate: x.endDate };
}

async function correct(x: Paper) {
  const result = await correctImportedLease(admin, await change(x));
  assert.equal(result.state, "saved", "MGT-201 must let an admin correct rent and deposit on an active lease recorded on paper");
}

test("MGT-201-AC2/5/6: correct the active paper lease in one save, leaving the signed paper and first bill alone", async () => {
  const x = await paperLease(), before = await bills(x.leaseId), paper = await paperContractView3(admin, x.leaseId);
  assert.ok(paper?.contract);
  await correct(x);
  assert.deepEqual(await terms(x.leaseId), { status: "active", esign: "fully_signed", rent, deposit, due: 12, start: x.start, endDate: x.endDate, basis: rent });
  assert.deepEqual(await bills(x.leaseId), before);
  assert.deepEqual(await paperContractView3(admin, x.leaseId), paper);
  const page = await readMgt180Lease(admin, x.leaseId);
  assert.equal(page.state, "ready");
  assert.ok(page.lease.correction, "Recorded paper must expose the existing correction form");
  assert.equal(page.lease.correction.facts.billed, true);
  const notices = await h.db.query(`SELECT r.persona, r.principal_user_id AS recipient, c.changes FROM app.mgt201_corrections c
    JOIN app.b028_center_events e ON e.org_id=c.org_id AND e.mgt201_correction_id=c.id
    JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
    WHERE c.org_id=$1 AND c.lease_id=$2 AND e.kind='lease_terms_corrected'`, [ORG_ID, x.leaseId]);
  assert.deepEqual(notices.rows, [{ persona: "tenant", recipient: USERS.tenant, changes: [
    { field: "rent", from: oldRent, to: rent }, { field: "deposit", from: oldDeposit, to: deposit }, { field: "dueDay", from: 5, to: 12 },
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

async function issue(leaseId: string, month: string, firstBill: boolean) {
  const preview = await readFullBillPreview(admin, month);
  assert.equal(preview.state, "ready");
  const row = preview.rows.find(r => r.leaseId === leaseId);
  assert.ok(row && row.state === "ready" && row.digest, `Expected a bill in 帳單預覽 for ${month}, got ${row?.reason ?? row?.state}`);
  assert.equal(row.firstBill, firstBill);
  assert.equal(Number(row.totalMinor), firstBill ? total : rent);
  assert.deepEqual(row.parts.filter(p => p.state === "ready").map(p => [p.kind, Number(p.amountMinor)]),
    firstBill ? [["rent", rent], ["deposit", deposit]] : [["rent", rent]]);
  const request = { month, rows: [{ leaseId, digest: row.digest }] };
  assert.deepEqual((await generateFullBills(admin, request)).outcomes, [{ leaseId, status: "issued" }]);
  return request;
}

test("MGT-201-AC4 / MGT-169-AC6: void the unpaid move-in bill and issue the corrected first month exactly once from 帳單預覽", async () => {
  const x = await paperLease(), [original] = await bills(x.leaseId);
  await correct(x);
  const stopped = await stopLeaseEndBill(admin, { leaseId: x.leaseId, month: x.month, kind: "void", reason: "首張帳單金額錯誤",
    invoiceIds: [x.invoiceId], requestId: randomUUID() });
  assert.ok(stopped.ok, `Missing active-lease void of the unpaid paper bill: ${JSON.stringify(stopped)}`);
  const request = await issue(x.leaseId, x.month, true);
  const made = await bills(x.leaseId);
  assert.equal(made.length, 2);
  assert.deepEqual(made[0], { ...original, status: "void" });
  assert.deepEqual(made[1], { status: "open", source: "recurring", total, paid: 0, start: x.start, end: x.end, due: `${x.month}-12`,
    lines: [["rent", rent, x.start, x.end], ["deposit", deposit, null, null]] });
  assert.deepEqual((await generateFullBills(admin, request)).outcomes, [{ leaseId: x.leaseId, status: "replayed" }]);
  assert.deepEqual(await bills(x.leaseId), made);
  const again = await readFullBillPreview(admin, x.month);
  assert.equal(again.state, "ready");
  assert.equal(again.rows.find(r => r.leaseId === x.leaseId)?.state, "generated");
  await checkNextMonth(x, made.length);
});

async function checkNextMonth(x: Paper, priorCount: number) {
  const month = nextMonth(x.month), { start, end } = monthBounds(month);
  await issue(x.leaseId, month, false);
  const rows = await bills(x.leaseId);
  assert.equal(rows.length, priorCount + 1);
  assert.deepEqual(rows[priorCount], { status: "open", source: "recurring", total: rent, paid: 0, start, end, due: `${month}-12`,
    lines: [["rent", rent, start, end]] });
}

test("MGT-201-AC4: with the original bill still open, the next month uses the corrected rent and due day without a second deposit", async () => {
  const x = await paperLease();
  await correct(x);
  await checkNextMonth(x, 1);
});

test("MGT-201-AC4: an issued owner's report keeps the rent received under the original bill", async () => {
  const x = await paperLease(), month = x.today.slice(0, 7);
  const owner = (await h.db.query<{ id: string }>("INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'Paper owner') RETURNING id", [ORG_ID])).rows[0].id;
  await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4)", [ORG_ID, x.property, owner, `${month}-01`]);
  assert.ok((await saveOwnerFee(admin, { ownerId: owner, kind: "none" })).ok);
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
  await correct(x);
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
    await h.db.query("SET LOCAL session_replication_role = replica");
    await h.db.query("INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,'infinity')", [caseId, ORG_ID, x.leaseId, USERS.admin]);
    await h.db.query(`INSERT INTO esign_versions(id,case_id,status,body,pdf_bytes,content_digest,state,retention_until,sign_by,final_pdf_bytes,final_digest,completed_at)
      VALUES($1,$2,$3,'fixture',$4,$5,'{}','infinity',now()+interval '1 day',CASE WHEN $6 THEN $4::bytea END,CASE WHEN $6 THEN $5::text END,CASE WHEN $6 THEN now() END)`,
    [randomUUID(), caseId, status, pdf, digest, status === "fully_signed"]);
    await h.db.query("COMMIT");
  } catch (error) { await h.db.query("ROLLBACK"); throw error; }
  const before = await terms(x.leaseId);
  assert.deepEqual(await correctImportedLease(admin, await change(x)), { state: status === "sent" ? "signing" : "signed" });
  assert.deepEqual(await terms(x.leaseId), before);
});
