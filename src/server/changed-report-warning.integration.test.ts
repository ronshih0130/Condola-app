// MGT-182-AC11 and MGT-200: an issued report can still count money that now belongs to the next month.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { monthCloseReadiness } from "./b3-month-close";
import { buildStoredConsent } from "./consent";
import { closeMonth, generateStatement, recordPayment, reversePayment } from "./domain";
import { createExpense } from "./expenses";
import { recordStatementVersion } from "./owner-net-ledger";
import { previewEarlierReport } from "./owner-report-check";
import { recordOwnerTransfer } from "./owner-transfers";
import { correctReportedExpense, previewExpenseCorrection } from "./statement-corrections";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const jan = "2026-01", feb = "2026-02", mar = "2026-03";
const insert = async (sql: string, args: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id::text`, args)).rows[0].id;
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

async function member(orgId: string, role: "accountant" | "manager"): Promise<Session> {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [orgId, userId, role]);
  return { userId, sessionId, email: "", name: "Synthetic", kind: "staff", role, orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
}

async function company() {
  const org = await insert("INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags) VALUES('Synthetic reports','TW','TWD','Asia/Taipei',$1::jsonb)",
    [JSON.stringify({ brand_v2: true, brand_v3: true, statement_money_check: true, owner_net_ledger: true, billing_previews: true, owner_transfers: true })]);
  for (const flag of ["statement_money_check", "owner_net_ledger", "billing_previews", "owner_transfers"]) {
    await db.query(`INSERT INTO platform_settings(key,value) VALUES($2,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [org, flag]);
  }
  const accountant = await member(org, "accountant");
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,fixed_amount_minor) VALUES($1,'Synthetic fee','management_fee','fixed','TWD',300000)", [org]);
  const owner = async () => {
    const id = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true)", [org, `Synthetic owner ${randomUUID().slice(0, 8)}`]);
    await db.query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2026-01-01')", [org, id, rule]);
    const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [org, `Synthetic ${randomUUID().slice(0, 8)}`]);
    await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2026-01-01')", [org, property, id]);
    const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A')", [org, property]);
    const tenant = await insert("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic tenant')", [org]);
    const leaseId = await insert("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0)", [org, property, unit]);
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, leaseId, tenant]);
    for (const month of [jan, feb]) {
      const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,period_start,period_end)
        VALUES($1,$2,$3,$4,'TWD',$5::date,'open',$5::date,($5::date+interval '1 month - 1 day')::date)`, [org, property, leaseId, randomUUID(), `${month}-01`]);
      await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',2500000,2500000)", [org, invoice]);
    }
    const pay = (amountMajor: number, paidOn: string) => recordPayment(accountant, { leaseId, amountMajor, paidOn, last5: "12345", reference: "", requestId: randomUUID() });
    const amounts = async (month: string) => {
      const preview = await statementPreview(accountant, id, month);
      assert.ok(preview);
      return preview;
    };
    const issue = async (month: string) => (await generateStatement(accountant, { ownerContactId: id, month, previewFingerprint: (await amounts(month)).fingerprint })).statementId;
    const note = (month: string, as = accountant) => previewEarlierReport(as, id, month);
    return { id, property, pay, amounts, issue, note };
  };
  return { org, accountant, owner };
}

for (const closed of [false, true]) test(`January stays ${closed ? "closed" : "open"} while February warns at 54,000, then shows 44,000 after correction`, async () => {
  const c = await company(), o = await c.owner();
  await o.pay(15000, `${jan}-05`);
  const paid = await o.pay(10000, `${jan}-06`), first = await o.amounts(jan);
  assert.deepEqual([String(first.rent), String(first.fee), first.closing], ["2500000", "300000", "2200000"]);
  const report = await o.issue(jan);
  if (closed) await closeMonth(c.accountant, jan, "");
  const closedAt = (await monthCloseReadiness(c.accountant, jan))?.closedAt;
  if (closed) assert.ok(closedAt);
  else assert.equal(closedAt, null);
  await reversePayment(c.accountant, paid.paymentId, "Synthetic reversal");
  const again = await o.pay(10000, `${jan}-06`);
  assert.equal(again.status === "confirmed" && again.reportMonth, feb);
  await o.pay(25000, `${feb}-05`);

  const close = async () => {
    const checks = await monthCloseReadiness(c.accountant, feb);
    return [checks?.statements, checks?.reportProblems?.map(p => [p.ownerId, p.kind, p.by, p.month, p.statementId])];
  };
  const before = await close();
  assert.deepEqual(before, [1, [[o.id, "payment", "me", jan, report]]]);
  assert.equal((await o.amounts(feb)).closing, "5400000");
  assert.deepEqual(await o.note(feb), { month: jan, currency: "TWD", correctionId: report });
  assert.deepEqual(await o.note(feb, await member(c.org, "manager")), { month: jan, currency: "TWD", correctionId: null });
  assert.deepEqual(await close(), before);
  assert.equal((await recordStatementVersion(c.accountant, { statementId: report, requestId: randomUUID(), reason: "Synthetic correction" })).state, "recorded");
  assert.equal((await monthCloseReadiness(c.accountant, jan))?.closedAt, closedAt);
  assert.equal(await o.note(feb), null);
  assert.equal((await o.amounts(feb)).closing, "4400000");
  assert.deepEqual(await close(), [1, []]);
});

test("a transfer changes January, then correcting January leaves February's opening out of date", async () => {
  const c = await company(), o = await c.owner();
  await o.pay(25000, `${jan}-05`);
  const first = await o.issue(jan);
  await o.pay(25000, `${feb}-05`);
  const second = await o.issue(feb);
  const scope = { userId: c.accountant.userId, orgId: c.org, liveOrgId: c.org, environment: "live" as const };
  assert.equal((await recordOwnerTransfer(c.accountant, { requestId: randomUUID(), propertyId: o.property, ownerId: o.id,
    effectiveDate: `${jan}-20`, amount: "3000", reference: "", expectedCurrency: "TWD", expectedMinorUnit: 2 }, scope)).state, "recorded");
  const problems = async () => (await monthCloseReadiness(c.accountant, mar))?.reportProblems?.map(p => [p.kind, p.statementId]);
  assert.deepEqual(await problems(), [["transfer", first]]);
  assert.deepEqual(await o.note(mar), { month: jan, currency: "TWD", correctionId: first });
  assert.equal((await recordStatementVersion(c.accountant, { statementId: first, requestId: randomUUID(), reason: "Synthetic transfer" })).state, "recorded");
  assert.deepEqual(await problems(), [["opening", second]]);
  assert.deepEqual(await o.note(mar), { month: feb, currency: "TWD", correctionId: second });
});

test("changing a reported cost alone triggers neither 月結 nor the preview warning", async () => {
  const c = await company(), o = await c.owner();
  await o.pay(25000, `${jan}-05`);
  const { expenseId } = await createExpense(c.accountant, { propertyId: o.property, category: "repair", amountText: "1000",
    description: "Synthetic repair", incurredOn: `${jan}-10`, requestId: randomUUID() });
  await o.issue(jan);
  const change = { expenseId, billTo: "owner" as const, amountMinor: 50000 };
  const seen = await previewExpenseCorrection(c.accountant, change);
  assert.ok(seen.state === "ready");
  assert.equal(seen.reports.length, 1);
  assert.equal((await correctReportedExpense(c.accountant, { ...change, token: seen.token, reason: "Synthetic correction", requestId: randomUUID() })).state, "recorded");
  assert.deepEqual((await monthCloseReadiness(c.accountant, feb))?.reportProblems, []);
  assert.equal(await o.note(feb), null);
});

test("a warning permits issue, two changed months name January, and another owner's preview stays clear", async () => {
  const c = await company(), o = await c.owner(), other = await c.owner();
  await other.pay(25000, `${jan}-04`);
  await other.issue(jan);
  const a = await o.pay(25000, `${jan}-05`), first = await o.issue(jan);
  const b = await o.pay(25000, `${feb}-05`);
  await reversePayment(c.accountant, a.paymentId, "Synthetic reversal");
  assert.equal(await o.note(jan), null);
  assert.equal(await other.note(feb), null);
  const warning = { month: jan, currency: "TWD", correctionId: first };
  assert.deepEqual(await o.note(feb), warning);
  assert.deepEqual(await o.note(mar), { month: feb, unreadable: null });
  await o.issue(feb);
  await reversePayment(c.accountant, b.paymentId, "Synthetic reversal");
  assert.deepEqual(await o.note(mar), warning);
  assert.equal(await other.note(mar), null);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"owner_net_ledger\":false}'::jsonb WHERE id=$1", [c.org]);
  assert.deepEqual(await o.note(mar), { ...warning, correctionId: null, why: "off" });
  assert.deepEqual((await monthCloseReadiness(c.accountant, mar))?.reportProblems?.map(p => [p.month, p.by, p.why]),
    [[jan, "nobody", "off"], [feb, "nobody", "off"]]);
});

test("January can no longer be calculated, but February is still TWD only", async () => {
  const c = await company(), o = await c.owner();
  const paid = await o.pay(25000, `${jan}-05`);
  await o.issue(jan);
  const usd = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic USD','TW','USD','Asia/Taipei')", [c.org]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,'2026-01-01','2026-01-31')", [c.org, usd, o.id]);
  await reversePayment(c.accountant, paid.paymentId, "Synthetic reversal");
  assert.equal((await o.amounts(feb)).currency, "TWD");
  assert.deepEqual((await monthCloseReadiness(c.accountant, feb))?.reportProblems?.map(p => [p.month, p.by, p.why]), [[jan, "nobody", "amounts"]]);
  assert.deepEqual(await o.note(feb), { month: jan, currency: "TWD", correctionId: null, why: "amounts" });
  // As in 月結, which puts it first: a later report that can be corrected is named instead.
  const later = await o.pay(25000, `${feb}-05`), second = await o.issue(feb);
  await reversePayment(c.accountant, later.paymentId, "Synthetic reversal");
  assert.deepEqual((await monthCloseReadiness(c.accountant, mar))?.reportProblems?.map(p => [p.month, p.by]), [[feb, "me"], [jan, "nobody"]]);
  assert.deepEqual(await o.note(mar), { month: feb, currency: "TWD", correctionId: second });
});
