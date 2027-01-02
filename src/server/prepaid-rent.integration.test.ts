// MGT-245: several months of rent at once, against the real writers. A cloned disposable database, synthetic data only.
// Whole NT$ in the form and in the checks. The writers use the company's own day, so every month here counts from today.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { recordPayment, reversePayment } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { generateFullBills } from "./j32-full-bill-generate";
import { readFullBillPreview } from "./j32-full-bill-preview";
import { tx } from "./db";
import { FlowError, sqlStateForLog } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { requireOrgScope } from "./org-guard";
import { planMonths } from "./prepaid-rent-plan";
import { checkPrepaid, prepaidLeases, readPrepaid, samePrepaid, savePrepaid } from "./prepaid-rent";
import { addMonths } from "./prepaid-rent-rules";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const org = ORG_ID, RENT = 10_000, nt = (amount: number) => String(amount * 100);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, admin: Session, accountant: Session, manager: Session, today: string, now: string;
const q = async <T extends object = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[];
const insert = async (sql: string, args: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, args))[0].id;
const month = (count: number) => addMonths(now, count);
const fetch = globalThis.fetch;
let sent = 0;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url }); await db.connect();
  globalThis.fetch = async () => { sent++; throw Error("Unexpected outbound request"); };
  await q("DELETE FROM month_closes WHERE org_id=$1", [org]);
  await setOwnerPaymentFlags(db, true, ["mgt176_payee_s1", "payment_results_v2", "brand_v2", "brand_v3"]);
  await q("UPDATE platform_settings SET value=value||jsonb_build_object('expires_at',to_char((now() AT TIME ZONE 'UTC')+interval '1 day','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')) WHERE key='mgt176_payee_s1'");
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, org]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [org, key]);
  }
  await enableFullBillForTest(db, org);
  admin = await decisionSession(db, USERS.admin, "staff", "admin"); accountant = await decisionSession(db, USERS.accountant, "staff", "accountant"); manager = await decisionSession(db, USERS.manager, "staff", "manager");
  today = (await q<{ d: string }>("SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text AS d FROM organizations WHERE id=$1", [org]))[0].d; now = today.slice(0, 7);
});
test.after(async () => { globalThis.fetch = fetch; try { await db?.end(); } finally { await clone?.cleanup(); } assert.equal(sent, 0); });

type Home = { property: string; unit: string; lease: string; tenant: string };
type Over = { deposit?: number; keeper?: boolean; end?: string | null; method?: string; start?: string };
// Payment day 28: the bill of this month is due before the next one's on every day of the year.
async function home(over: Over = {}): Promise<Home> {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [org, `Synthetic ${randomUUID().slice(0, 8)}`]);
  if (over.keeper !== false) await q("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [org, property, USERS.admin, randomUUID()]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'5F','whole_unit',$3)", [org, property, over.method ?? "by_reading"]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','imported',$4,$5,'TWD',$6,$7,28)`, [org, property, unit, over.deposit ? today : over.start ?? "2024-01-01", over.end ?? null, nt(RENT), nt(over.deposit ?? 0)]);
  // A lease entered after its first day has its deposit 待確認 (MGT-185). This one was entered in time and has run since 2024, so the stamp from its entry stays.
  if (over.deposit) await q("ALTER TABLE leases DISABLE TRIGGER zz_mgt185a_stamp; UPDATE leases SET start_date='2024-01-01' WHERE org_id='" + org + "' AND id='" + lease + "'; ALTER TABLE leases ENABLE TRIGGER zz_mgt185a_stamp");
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [org]);
  await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, tenant]);
  return { property, unit, lease, tenant };
}
async function bill(x: Home, of: string, status: "open" | "void" = "open") {
  const id = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,period_end,status,source,void_reason)
    VALUES($1,$2,$3,$4,$5,'TWD',$6::date+27,$6::date,($6::date+interval '1 month')::date-1,$7,'recurring',$8)`, [org, x.property, x.lease, x.tenant, `PRE-${randomUUID()}`, `${of}-01`, status, status === "void" ? "synthetic" : null]);
  await q(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,service_period)
    VALUES($1,$2,1,'rent','Synthetic',$3::bigint,$3::bigint,daterange($4::date,($4::date+interval '1 month')::date))`, [org, id, nt(RENT), `${of}-01`]);
  return id;
}
async function electricity(x: Home, amount: number, of: string) {
  const args = [org, x.property, x.unit], days = [`${of}-01`, (await q<{ d: string }>("SELECT (($1::date+interval '1 month')::date-1)::text AS d", [`${of}-01`]))[0].d];
  const meter = await insert("INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit) VALUES($1,$2,$3,'electricity','tenant','none','fixed_rate',$4)", [...args, amount]);
  const paper = await insert("INSERT INTO utility_bills(org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor) VALUES($1,$2,$3,$4,'TWD',100,$5)", [org, meter, ...days, nt(amount)]);
  const run = await insert(`INSERT INTO utility_allocation_runs(org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
    VALUES($1,$2,$3,$4,$5,$6,'none','fixed_rate','TWD',100,$7,$8,'approved',$9,now())`, [org, meter, x.unit, paper, ...days, amount, nt(amount), USERS.admin]);
  const line = await insert("INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,share_ratio,allocated_usage,amount_minor,bearer) VALUES($1,$2,$3,1,100,$4,'tenant')", [org, run, x.lease, nt(amount)]);
  await q(`INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,amount_minor,currency,calculation,registered_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,'TWD','{"kwh":"100","method":"by_reading"}'::jsonb,$8)`, [org, x.lease, run, line, ...days, nt(amount), USERS.admin]);
}
async function charge(x: Home, frequency: "monthly" | "one_time", amount: number, from: string) {
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,fixed_amount_minor) VALUES($1,'Synthetic charge','add_on','fixed','TWD',$2)", [org, nt(amount)]);
  await q("INSERT INTO lease_charges(org_id,lease_id,charge_type,fee_rule_id,frequency,start_date) VALUES($1,$2,'add_on',$3,$4,$5)", [org, x.lease, rule, frequency, from]);
}
const page = async (x: Home, session = admin) => { const read = await readPrepaid(session, x.lease); assert.ok(read.state === "ready", JSON.stringify(read)); return read; };
const why = async (x: Home) => { const read = await readPrepaid(admin, x.lease); assert.equal(read.state, "no", JSON.stringify(read)); return read.state === "no" ? read : assert.fail(); };
async function form(x: Home, months: number, amountMajor: number, session = admin) {
  const read = await page(x, session), last = read.months[months - 1];
  return { leaseId: x.lease, until: last.month, amountMajor, paidOn: today, last5: "12345", reference: "Synthetic", method: "bank_transfer" as const, requestId: randomUUID(), shown: last.shown };
}
type Form = Awaited<ReturnType<typeof form>> & { recordedShown?: string };
const check = (body: Form, session = admin) => checkPrepaid(session, body, "zh-TW"), save = (body: Form, session = admin) => savePrepaid(session, body, "zh-TW");
const bills = (x: Home) => q<{ month: string; total: number; paid: number; status: string }>("SELECT to_char(period_start,'YYYY-MM') AS month,(total_minor/100)::int AS total,(paid_minor/100)::int AS paid,status::text FROM invoices WHERE lease_id=$1 AND status<>'void' ORDER BY period_start", [x.lease]);
/** Everything the two writers leave behind for this lease, and the number the next bill would get. */
const traces = async (x: Home) => (await q(`SELECT (SELECT count(*) FROM invoices WHERE lease_id=$1)::int AS bills,(SELECT count(*) FROM payments WHERE lease_id=$1)::int AS payments,(SELECT count(*) FROM ledger_transactions WHERE lease_id=$1)::int AS ledger,
  (SELECT count(*) FROM app.j32_full_bill_occurrences WHERE lease_id=$1)::int AS occurrences,(SELECT count(*) FROM app.b010_payment_commands WHERE org_id=$2)::int AS commands,
  (SELECT count(*) FROM utility_allocation_lines WHERE lease_id=$1 AND posted_invoice_id IS NOT NULL)::int AS electricity,(SELECT max(invoice_number) FROM invoices WHERE org_id=$2) AS number`, [x.lease, org]))[0];
const untouched = async (x: Home, act: () => Promise<unknown>) => { const before = await traces(x); await act(); assert.deepEqual(await traces(x), before, "nothing stays"); };

test("case A: six months in one go; 「下一步」 leaves nothing; the same press again answers the same", async () => {
  const x = await home(), read = await page(x), body = await form(x, 6, 60_000);
  assert.deepEqual([read.months.length, read.months[0].month, read.months[5].dueMinor, read.latest, read.blocked, read.voided, read.electricity], [12, now, nt(60_000), null, null, [], true]);
  await untouched(x, async () => assert.deepEqual(await check(body), { ok: true, step: "check", bills: 6, rests: [] }));
  const saved = await save(body);
  assert.ok(saved.ok && saved.step === "saved", JSON.stringify(saved));
  assert.equal(saved.bills, 6);
  assert.deepEqual(await bills(x), [0, 1, 2, 3, 4, 5].map(i => ({ month: month(i), total: RENT, paid: RENT, status: "paid" })));
  assert.deepEqual(await q("SELECT (amount_minor/100)::int AS amount,paid_on::text AS day,status::text FROM payments WHERE lease_id=$1", [x.lease]), [{ amount: 60_000, day: today, status: "confirmed" }]);
  await untouched(x, async () => assert.deepEqual(await save(body), saved));
  await untouched(x, async () => assert.deepEqual(await save({ ...body, until: month(4) }), { ok: false, error: "failed" }, "the same request for another month is no replay"));
  assert.equal((await page(x)).months[0].month, month(6), "it goes on after the last one");
});

// Today's behaviour until the take-back function, not the wish: 沖銷 takes the money back and leaves the bills of the coming months open.
test("until the take-back function: 沖銷 of rent paid ahead takes the money out of the owner's preview, its bills stay open, and it can be recorded again", async () => {
  const x = await home(), { contact: owner } = await syntheticOwner(db);
  await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [org, x.property, owner]);
  const fee = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic fee','management_fee','percent','TWD',1000)", [org]);
  await q("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [org, owner, fee]);
  // Rent, management fee and what the owner gets, in the reports of this month and the two that are paid ahead.
  const previews = () => Promise.all([0, 1, 2].map(async i => {
    const report = await statementPreview(accountant, owner, month(i)); assert.ok(report);
    return [report.rent, report.fee, BigInt(report.closing) - BigInt(report.opening)].map(minor => Number(minor) / 100);
  }));
  const three = (paid: number, status: string) => [0, 1, 2].map(i => ({ month: month(i), total: RENT, paid, status }));
  const payments = () => q<{ id: string; amount: number; status: string }>("SELECT id::text,(amount_minor/100)::int AS amount,status::text FROM payments WHERE lease_id=$1 ORDER BY created_at", [x.lease]);
  const NONE = [0, 0, 0], ALL = [30_000, 3_000, 27_000];

  const saved = await save(await form(x, 3, 30_000, accountant), accountant); assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual([await bills(x), await previews()], [three(RENT, "paid"), [ALL, NONE, NONE]]);

  const [paid] = await payments();
  await assert.rejects(reversePayment(manager, paid.id, "Synthetic"), (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden");
  assert.deepEqual(await bills(x), three(RENT, "paid"), "refused, so nothing changed");
  await reversePayment(accountant, paid.id, "Synthetic");
  assert.deepEqual([await bills(x), await previews()], [three(0, "open"), [NONE, NONE, NONE]]);
  assert.deepEqual(await payments(), [{ ...paid, status: "reversed" }]);
  await untouched(x, async () => assert.rejects(reversePayment(accountant, paid.id, "Synthetic"), (error: unknown) => error instanceof FlowError && error.key === "errors.paymentState"));

  // The same money once more: on the three bills that are there, none is made twice.
  await recordPayment(accountant, { leaseId: x.lease, amountMajor: 30_000, paidOn: today, last5: "12345", reference: "", requestId: randomUUID() });
  assert.deepEqual([await bills(x), await previews()], [three(RENT, "paid"), [ALL, NONE, NONE]]);
  assert.deepEqual((await payments()).map(p => [p.amount, p.status]), [[30_000, "reversed"], [30_000, "confirmed"]]);
  assert.equal((await page(x)).months[0].month, month(3));
});

test("an accountant does the same; a manager can't, neither read nor save", async () => {
  const x = await home(), body = await form(x, 2, 20_000, accountant);
  assert.deepEqual(await readPrepaid(manager, x.lease), { state: "forbidden" }); assert.deepEqual(await prepaidLeases(manager), { state: "forbidden" });
  await untouched(x, async () => assert.deepEqual(await save(body, manager), { ok: false, error: "flow", key: "errors.forbidden" }));
  const saved = await save(body, accountant); assert.ok(saved.ok, JSON.stringify(saved)); assert.equal((await bills(x)).length, 2);
});

test("the plan: only this company's lease, only with both the right and the switches, and afterwards the role is the person's again", async () => {
  const mine = await home(), [theirs] = await q<{ id: string }>("SELECT id::text FROM leases WHERE org_id=$1 AND status='active' LIMIT 1", [ORG2_ID]); assert.ok(theirs);
  const ask = (session: Session, lease: string) => tx(session.userId, async client => {
    const [plan] = await planMonths(client, session, lease, [now], today);
    return { plan, role: (await client.query<{ role: string }>("SELECT current_user::text AS role")).rows[0].role };
  }, requireOrgScope(session));
  const own = await ask(admin, mine.lease); assert.equal(own.plan.ready?.totalMinor, nt(RENT)); assert.equal(own.role, "authenticated");
  assert.deepEqual(await ask(admin, theirs.id), { plan: { month: now, ready: null, reason: "unsupported" }, role: "authenticated" });
  // By our own rule, or by the database's (42501).
  const refused = (error: unknown) => (error instanceof FlowError && error.key === "errors.forbidden") || sqlStateForLog(error) === "42501";
  await assert.rejects(ask(manager, mine.lease), refused); await assert.rejects(ask({ ...admin, orgId: ORG2_ID, liveOrgId: ORG2_ID }, theirs.id), refused);
  await assert.rejects(ask({ ...admin, sessionId: randomUUID() }, mine.lease), refused);
  await q("UPDATE organizations SET feature_flags=feature_flags||'{\"monthly_rent_posting\":false}' WHERE id=$1", [org]);
  try { await assert.rejects(ask(admin, mine.lease), refused); } finally { await q("UPDATE organizations SET feature_flags=feature_flags||'{\"monthly_rent_posting\":true}' WHERE id=$1", [org]); }
});

test("cases D and E: a rest is named; too little and too much are refused before anything is written", async () => {
  const x = await home();
  await untouched(x, async () => {
    assert.deepEqual(await check(await form(x, 6, 59_000)), { ok: true, step: "check", bills: 6, rests: [{ month: month(5), restMinor: nt(1_000) }] });
    assert.deepEqual(await save(await form(x, 6, 50_000)), { ok: false, error: "low" });
    assert.deepEqual(await save(await form(x, 6, 60_001)), { ok: false, error: "high" });
    assert.deepEqual(await save({ ...await form(x, 6, 60_000), last5: "" }), { ok: false, error: "flow", key: "errors.last5" });
    assert.deepEqual(await save({ ...await form(x, 6, 60_000), paidOn: "2099-01-01" }), { ok: false, error: "flow", key: "errors.paidFuture" });
  });
});

test("cases F and H: electricity, the deposit and a one-time charge stand once, a monthly charge on every bill, and the plan of each later bill agrees", async () => {
  const x = await home({ deposit: 20_000 });
  await electricity(x, 800, month(-1)); await charge(x, "one_time", 1_200, `${month(3)}-01`); await charge(x, "monthly", 300, "2024-01-01");
  assert.deepEqual((await page(x)).months.slice(0, 6).map(m => Number(m.totalMinor) / 100), [31_100, 10_300, 10_300, 11_500, 10_300, 10_300]);
  const saved = await save(await form(x, 6, 83_800)); assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual((await bills(x)).map(b => [b.total, b.status]), [31_100, 10_300, 10_300, 11_500, 10_300, 10_300].map(total => [total, "paid"]));
  assert.deepEqual(await q("SELECT count(*)::int AS lines FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id WHERE i.lease_id=$1 AND il.charge_type IN ('utility','deposit')", [x.lease]), [{ lines: 2 }]);
});

test("case J: a deposit without a keeper is refused, no bill and no payment", async () => {
  const x = await home({ deposit: 20_000, keeper: false });
  await untouched(x, async () => { for (const act of [check, save]) { assert.deepEqual(await act(await form(x, 2, 40_000)), { ok: false, error: "flow", key: "errors.firstBillCustodianMissing" }); } });
  // Also when the bill keeps a rest, where the payment's own writer doesn't ask yet.
  await untouched(x, async () => { for (const act of [check, save]) assert.deepEqual(await act(await form(x, 1, 25_000)), { ok: false, error: "flow", key: "errors.firstBillCustodianMissing" }); });
  const y = await home({ deposit: 20_000 }); assert.deepEqual(await check(await form(y, 1, 25_000)), { ok: true, step: "check", bills: 1, rests: [{ month: now, restMinor: nt(5_000) }] });
});

test("what the page may not say: a credit, a first month that isn't whole, a lease that has ended, cents, and a last day changed meanwhile", async () => {
  const credit = await home(), below = await bill(credit, month(-1));
  await q("UPDATE invoice_lines SET charge_type='credit',unit_amount_minor=-80000,amount_minor=-80000 WHERE invoice_id=$1", [below]);
  assert.deepEqual(await q("SELECT status::text,balance_minor::text AS balance FROM invoices WHERE id=$1", [below]), [{ status: "open", balance: "-80000" }]);
  assert.deepEqual(await why(credit), { state: "no", leaseId: credit.lease, why: "credit", amountMinor: "80000", currency: "TWD" });
  const old = await home(), cent = await bill(old, month(-1)); await q("UPDATE invoice_lines SET unit_amount_minor=1,amount_minor=1 WHERE invoice_id=$1", [cent]);
  assert.deepEqual(await check(await form(old, 1, 10_000)), { ok: false, error: "flow", key: "errors.amount" }, "NT$0.01 would be left, and read as nothing");
  assert.deepEqual(await check(await form(old, 1, 10_000.01)), { ok: true, step: "check", bills: 1, rests: [] });
  // Two old bills of NT$0.50 that are due after the new one: 10,000 leaves both. A whole amount was typed, so that isn't the reason given.
  const halves = await home();
  for (const of of [month(-2), month(-1)]) {
    const id = await bill(halves, of); await q("UPDATE invoice_lines SET unit_amount_minor=50,amount_minor=50 WHERE invoice_id=$1", [id]);
    await q("UPDATE invoices SET due_date=due_date+365 WHERE id=$1", [id]);
  }
  assert.deepEqual(await check(await form(halves, 1, 10_000)), { ok: false, error: "flow", key: "errors.amount" });
  const part = await home({ start: `${now}-16` }); assert.deepEqual(await why(part), { state: "no", leaseId: part.lease, why: "between", month: now });
  // The same lease until the last day of its only month: no whole month at all.
  const [{ last }] = await q<{ last: string }>("SELECT (($1::date+interval '1 month')::date-1)::text AS last", [`${now}-01`]), only = await home({ start: `${now}-16`, end: last });
  assert.deepEqual(await why(only), { state: "no", leaseId: only.lease, why: "noMonth", endDate: last });
  const left = await home(); await q("UPDATE leases SET status='terminated',terminated_on=$2 WHERE id=$1", [left.lease, today]); assert.equal((await why(left)).why, "moveOut");
  const x = await home({ end: `${month(5)}-28` });
  await untouched(x, async () => { for (const act of [check, save]) assert.deepEqual(await act(await form(x, 2, 19_999.99)), { ok: false, error: "whole" }); });
  const body = await form(x, 2, 20_000); await q("UPDATE leases SET end_date=$2 WHERE id=$1", [x.lease, `${month(9)}-28`]);
  await untouched(x, async () => assert.deepEqual(await save(body), { ok: false, error: "changed" }, "what the confirmation says about electricity depends on the last day"));
});

test("AC4: an open bill is paid first, and the page counts what is left on it", async () => {
  const x = await home(); await bill(x, month(-1));
  await recordPayment(admin, { leaseId: x.lease, amountMajor: 4_000, paidOn: today, last5: "12345", reference: "", requestId: randomUUID() });
  const read = await page(x); assert.deepEqual([read.open, read.months[1].dueMinor], [[{ month: month(-1), balanceMinor: nt(6_000) }], nt(26_000)]);
  const body = await form(x, 2, 26_000), asked = await check(body);
  assert.ok(!asked.ok && asked.error === "question", "a payment of the same day that may be this one"); if (asked.ok || asked.error !== "question") return;
  await untouched(x, async () => assert.deepEqual(await samePrepaid(admin, { ...body, recordedShown: asked.question.shown }, "zh-TW"), { ok: true, step: "same" }));
  await untouched(x, async () => { const again = await save(body); assert.ok(!again.ok && again.error === "question", "saving asks as well"); });
  const saved = await save({ ...body, recordedShown: asked.question.shown }); assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual((await bills(x)).map(b => b.status), ["paid", "paid", "paid"]);
});

test("cases G, L and M: the lease's last whole month, a tenant who stays, and a voided month", async () => {
  const third = month(2), g = await home({ end: `${third}-20` }), read = await page(g);
  assert.deepEqual([read.months.map(m => m.month), read.latest], [[now, month(1)], month(1)]);
  const over = await home({ end: "2025-06-30" }); assert.deepEqual([(await page(over)).months.length, (await page(over)).latest], [12, null]);
  const m = await home(); await bill(m, month(-3)); await bill(m, month(-2), "void"); await bill(m, month(-1));
  assert.deepEqual([(await page(m)).voided, (await page(m)).months[0].month], [[month(-2)], now]);
  const last = await home(); await bill(last, month(-2)); await bill(last, month(-1), "void");
  assert.deepEqual([(await page(last)).voided, (await page(last)).months[0].month], [[month(-1)], now]);
  const saved = await save(await form(last, 1, 20_000)); assert.ok(saved.ok, JSON.stringify(saved));
});

test("AC7: why nothing is made: a gap, a voided current month, a move-out day, a waiting report, the owner's account, no whole month, no lease", async () => {
  const gap = await home(); await bill(gap, month(-3)); await bill(gap, month(-1)); assert.deepEqual(await why(gap), { state: "no", leaseId: gap.lease, why: "between", month: month(-2) });
  const dead = await home(); await bill(dead, now, "void"); assert.deepEqual(await why(dead), { state: "no", leaseId: dead.lease, why: "month", month: now, reason: "voided_month" });
  const leaves = await home(), body = await form(leaves, 1, RENT); await q("UPDATE leases SET moved_out_on=$2 WHERE id=$1", [leaves.lease, today]);
  assert.equal((await why(leaves)).why, "moveOut"); await untouched(leaves, async () => assert.deepEqual(await save(body), { ok: false, error: "no", no: { why: "moveOut" } }));
  const waits = await home(); await bill(waits, month(-1));
  const report = await insert(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'TWD',$5,$6,'bank_transfer','12345','submitted','tenant_portal',$7)`, [org, waits.property, waits.lease, waits.tenant, nt(RENT), today, USERS.tenant]);
  assert.deepEqual(await why(waits), { state: "no", leaseId: waits.lease, why: "report", paymentId: report });
  const direct = await home(), before = await form(direct, 1, RENT), owner = await syntheticOwner(db);
  await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [org, direct.property, owner.contact]);
  const list = async () => { const all = await prepaidLeases(admin); assert.ok(all.state === "ready"); return all.leases.some(l => l.leaseId === direct.lease); };
  assert.equal(await list(), true); await selectOwnerAccount(db, org, direct.property, direct.lease, owner.contact); assert.equal(await list(), false);
  assert.equal((await why(direct)).why, "owner"); await untouched(direct, async () => assert.deepEqual(await save(before), { ok: false, error: "no", no: { why: "owner" } }));
  const lastDay = (await q<{ d: string }>("SELECT ((date_trunc('month',$1::date)+interval '1 month')::date-2)::text AS d", [today]))[0].d;
  if (lastDay >= today) { const short = await home({ end: lastDay }); assert.deepEqual(await why(short), { state: "no", leaseId: short.lease, why: "noMonth", endDate: lastDay }); }
  assert.equal((await readPrepaid(admin, randomUUID())).state, "no");
});

test("AC6: what changed since the page was read is refused, and nothing stays", async () => {
  const x = await home(), body = await form(x, 3, 30_000); await charge(x, "monthly", 500, "2024-01-01");
  await untouched(x, async () => assert.deepEqual(await save(body), { ok: false, error: "changed" }));
  const y = await home(), older = await form(y, 2, 20_000); await generate(y);
  await untouched(y, async () => assert.deepEqual(await save(older), { ok: false, error: "changed" }));
});

/** 「產生」 in 帳單預覽 for this one lease and the current month. */
async function digest(x: Home) {
  const preview = await readFullBillPreview(admin, now); assert.ok(preview.state === "ready");
  return preview.rows.find(row => row.leaseId === x.lease)?.digest ?? "0".repeat(64);
}
const press = async (x: Home, shown: string, session = admin) => (await generateFullBills(session, { month: now, rows: [{ leaseId: x.lease, digest: shown }] })).outcomes[0].status;
const generate = async (x: Home) => press(x, await digest(x));
/** Two connections: `holder` keeps what the other writer holds until the save waits for it; then `meanwhile`, and it commits. */
async function whileHeld(sql: string, args: unknown[], save: () => Promise<unknown>, meanwhile?: (waiting: number) => Promise<unknown>) {
  const holder = new Client({ connectionString: clone.url }); await holder.connect();
  try {
    await holder.query("BEGIN"); await holder.query("SELECT set_config('request.jwt.claim.role','service_role',true)"); await holder.query(sql, args);
    const { pid } = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]; let done = false;
    const pending = save().finally(() => { done = true; });
    for (let i = 0; ; i++) {
      const [waiting] = await q<{ pid: number }>("SELECT a.pid FROM pg_stat_activity a WHERE $1=ANY(pg_blocking_pids(a.pid))", [pid]);
      if (waiting) { await meanwhile?.(waiting.pid); break; }
      assert.ok(!done && i < 160, "the save waits for the other writer"); await new Promise(resolve => setTimeout(resolve, 25));
    }
    await holder.query("COMMIT"); return await pending;
  } finally { await holder.end(); }
}

test("locks: a month being closed, 帳單預覽's own bill and a tenant's report are waited for, and all three can meet saving without a deadlock", async () => {
  const x = await home(), body = await form(x, 2, 20_000);
  const closed = await whileHeld("SELECT app.lock_owner_months($1::uuid)", [org], () => save(body)) as { ok: boolean }; assert.ok(closed.ok, JSON.stringify(closed));
  const y = await home(), other = await form(y, 2, 20_000);
  assert.ok((await whileHeld("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [org, `monthly-rent:${y.lease}`], () => save(other)) as { ok: boolean }).ok);
  const z = await home(), late = await form(z, 2, 20_000);
  // The tenant's report is sent while the save waits for its lock: the save sees it and makes nothing.
  assert.deepEqual(await whileHeld(`WITH held AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended('b087:'||$1::uuid::text||':'||$3::uuid::text,0)))
    INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source,submitted_by)
    SELECT $1::uuid,$2::uuid,$3::uuid,$4::uuid,'TWD',1000000,$5::date,'bank_transfer','12345','submitted','tenant_portal',$6::uuid FROM held`, [org, z.property, z.lease, z.tenant, today, USERS.tenant], () => save(late))
    .then(answer => (answer as { ok: boolean; no?: { why: string } }).no?.why), "report");
  assert.equal((await bills(z)).length, 0);
  // Electricity of the lease, also what only a later bill takes: waited for before the row of bill numbers is held, as every other bill does it.
  const e = await home(), metered = await form(e, 2, 20_000); await electricity(e, 800, now);
  const [{ run }] = await q<{ run: string }>("SELECT run_id::text AS run FROM utility_allocation_lines WHERE lease_id=$1", [e.lease]), shown = await form(e, 2, 20_800); assert.notEqual(shown.shown, metered.shown);
  assert.ok((await whileHeld("SELECT pg_advisory_xact_lock(hashtext('utility-post:'||$1::text))", [run], () => save(shown), async () =>
    assert.deepEqual(await q("SELECT pg_try_advisory_xact_lock(hashtext('invoice-seq'),hashtext($1::text)) AS free", [org]), [{ free: true }])) as { ok: boolean }).ok);
  // And the home before its electricity: a neighbour's bill has the home and waits for the meter, so we may not have the meter and wait for the home.
  const n = await home(); await electricity(n, 800, now); const [{ run: meter }] = await q<{ run: string }>("SELECT run_id::text AS run FROM utility_allocation_lines WHERE lease_id=$1", [n.lease]), near = await form(n, 2, 20_800);
  assert.ok((await whileHeld("SELECT pg_advisory_xact_lock(hashtextextended('mgt185a:'||$1::text,0))", [n.unit], () => save(near), async () =>
    assert.deepEqual(await q("SELECT pg_try_advisory_xact_lock(hashtext('utility-post:'||$1::text)) AS free", [meter]), [{ free: true }])) as { ok: boolean }).ok);
  // The move-out settlement and a deposit's receipt take the lease's deposit and then its row, so we may not have the row and wait for the deposit.
  const d = await home({ deposit: 20_000 }), whole = await form(d, 2, 40_000);
  assert.ok((await whileHeld("SELECT pg_advisory_xact_lock(hashtextextended('b011/lease/'||$1::uuid||'/'||$2::uuid,0))", [org, d.lease], () => save(whole), async () =>
    assert.equal((await q("SELECT 1 FROM leases WHERE id=$1 FOR SHARE NOWAIT", [d.lease])).length, 1)) as { ok: boolean }).ok);
  // Both at the same moment, ten times: one of the two makes this month's bill, never both, and nobody is refused for a deadlock.
  for (let i = 0; i < 10; i++) {
    const both = await home(), form2 = await form(both, 2, 20_000), [saved, made] = await Promise.all([save(form2), generate(both)]);
    const rows = await bills(both); assert.equal(rows.filter(row => row.month === now).length, 1);
    if (saved.ok) { assert.equal(rows.length, 2); assert.equal(made, "already_issued"); } else { assert.deepEqual([saved.error, made, rows.length], ["changed", "issued", 1]); }
  }
});

/** Every table of the database: how many rows, and a sum over all of their contents. */
async function everything() {
  const tables = await q<{ name: string }>(`SELECT format('%I.%I',n.nspname,c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1`), state: Record<string, string> = {};
  for (const { name } of tables) state[name] = (await q<{ s: string }>(`SELECT count(*)||':'||coalesce(sum(hashtextextended(t::text,0)::numeric),0) AS s FROM ${name} t`))[0].s;
  assert.ok(tables.length > 100 && "public.audit_log" in state && "public.invoices" in state, String(tables.length));
  return state;
}
/** What would run outside of the transaction: the Worker's work after the answer, requests, and lines in the log. */
async function outside<T>(act: () => Promise<T>) {
  const seen = { after: 0, log: [] as unknown[][] }, env = { ...process.env }, console_ = { ...console };
  const worker = Symbol.for("__cloudflare-context__"), globals = globalThis as Record<symbol, unknown>, before = globals[worker];
  // Refuses the work after counting it, so that nothing is really sent.
  globals[worker] = { ctx: { waitUntil: () => { seen.after++; throw Error("counted"); } } };
  Object.assign(process.env, { LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true" });
  for (const name of ["log", "info", "warn", "error", "debug"] as const) console[name] = (...line: unknown[]) => { seen.log.push(line); };
  try { return { answer: await act(), ...seen }; } finally {
    Object.assign(console, console_); globals[worker] = before;
    for (const key of ["LINE_PLATFORM_ENABLED", "B137_LINE_PUSH_ENABLED", "LINE_LIVE_TRANSPORT"]) if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
}

test("「下一步」 leaves no trace in any table and starts nothing outside: not when it goes well, not with a question, not when refused", async () => {
  const x = await home({ deposit: 20_000 }); await electricity(x, 800, month(-1)); await charge(x, "one_time", 1_200, `${now}-01`);
  const good = await form(x, 6, 82_000), asks = await home(); await bill(asks, month(-1));
  await recordPayment(admin, { leaseId: asks.lease, amountMajor: 4_000, paidOn: today, last5: "12345", reference: "", requestId: randomUUID() });
  const question = await form(asks, 2, 26_000), low = await form(x, 6, 40_000);
  for (const [body, expected] of [[good, "check"], [question, "question"], [low, "low"]] as const) {
    const before = await everything(), sentBefore = sent, { answer, after, log } = await outside(() => check(body));
    assert.equal(answer.ok ? answer.step : answer.error, expected, JSON.stringify(answer));
    assert.deepEqual(await everything(), before, expected); assert.deepEqual([after, log, sent], [0, [], sentBefore], expected);
  }
  const saved = await outside(() => save(good)); assert.ok(saved.answer.ok, JSON.stringify(saved.answer));
  assert.equal(saved.after, 1, "the same work is started once after the real save, so the count above isn't blind");
});

test("bill numbers have no gap after 「下一步」", async () => {
  const x = await home(), y = await home(), body = await form(x, 3, 30_000);
  const last = async () => Number((await q<{ n: string }>("SELECT max((regexp_match(invoice_number,'^INV-[0-9]{6}-([0-9]+)$'))[1]::bigint)::text AS n FROM invoices WHERE org_id=$1 AND invoice_number LIKE 'INV-'||to_char(clock_timestamp() AT TIME ZONE 'Asia/Taipei','YYYYMM')||'-%'", [org]))[0].n ?? 0);
  const before = await last(); for (let i = 0; i < 3; i++) assert.ok((await check(body)).ok);
  assert.equal(await generate(y), "issued"); assert.equal(await last(), before + 1);
});

test("the connection breaks in the middle, after the bills were made: nothing is saved, and the next press works", async () => {
  for (const act of [check, save]) {
    const x = await home(), body = await form(x, 3, 30_000), before = await everything();
    // Reading payments goes on, writing one waits: that comes after the three bills.
    const answer = await whileHeld("LOCK TABLE payments IN SHARE MODE", [],
      () => act(body), async waiting => {
        const [{ made }] = await q<{ made: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='relation' AND relation='app.j32_full_bill_occurrences'::regclass AND mode='RowExclusiveLock') AS made", [waiting]);
        assert.equal(made, true, "the bills were already made in that transaction"); await q("SELECT pg_terminate_backend($1)", [waiting]);
      }) as { ok: boolean; error?: string };
    // While saving nobody can know it, so the page says that and sends the same request again.
    assert.deepEqual([answer.ok, answer.error], [false, act === check ? "failed" : "unknown"]); assert.deepEqual(await everything(), before); assert.ok((await save(body)).ok);
  }
});

test("two people on one lease: one save; the other reads that something changed, never an error", async () => {
  for (let i = 0; i < 10; i++) {
    const x = await home(), mine = await form(x, 2, 20_000), theirs = await form(x, 2, 20_000, accountant);
    const [saved, asked] = await Promise.all([save(mine), check(theirs, accountant)]);
    assert.ok(saved.ok, JSON.stringify(saved)); assert.ok(asked.ok ? asked.step === "check" : ["changed", "question"].includes(asked.error), JSON.stringify(asked));
    const y = await home(), one = await form(y, 2, 20_000), two = await form(y, 2, 20_000, accountant), answers = await Promise.all([save(one), save(two, accountant)]);
    assert.equal(answers.filter(answer => answer.ok).length, 1, JSON.stringify(answers));
    const other = answers.find(answer => !answer.ok); assert.ok(other && !other.ok && ["changed", "question"].includes(other.error), JSON.stringify(other));
    assert.deepEqual([(await bills(y)).length, (await q("SELECT 1 FROM payments WHERE lease_id=$1", [y.lease])).length], [2, 1]);
  }
});

/** What the database did for `act`: the statements it was sent, and the rows read by them, also inside its own functions. Seconds depend on the machine. */
async function work(act: () => Promise<unknown>) {
  const send = Client.prototype.query as (this: Client, ...args: unknown[]) => Promise<{ rows: { n: string }[] }>, begun = new Map<Client, number>(), done = { statements: 0, rows: 0, ms: 0 };
  const read = async (client: Client) => Number((await send.call(client, "SELECT coalesce(sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0)),0)::text AS n FROM pg_stat_xact_all_tables WHERE schemaname IN ('public','app')")).rows[0].n);
  Client.prototype.query = async function (this: Client, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text, from = begun.get(this);
    // Before the end: a transaction taken back has read its rows too.
    if (from !== undefined && /^(COMMIT|ROLLBACK)\s*;?$/i.test(text)) { done.rows += await read(this) - from; begun.delete(this); }
    const answer = await send.apply(this, args); done.statements++;
    if (/^BEGIN\b/i.test(text)) begun.set(this, await read(this));
    return answer;
  } as unknown as typeof Client.prototype.query;
  const start = performance.now();
  try { const answer = await act() as { ok: boolean }; assert.ok(answer.ok, JSON.stringify(answer)); } finally { Client.prototype.query = send as unknown as typeof Client.prototype.query; }
  assert.equal(begun.size, 0); assert.ok(done.rows > 0);
  return { ...done, ms: Math.round(performance.now() - start) };
}

// Spec-Change: this was a limit of two seconds, and a slow machine broke it. Now it is the work itself.
test("the work for twelve bills: a fixed number of statements for each bill, and the same with sixty leases more in the company", async t => {
  type Work = Awaited<ReturnType<typeof work>>;
  const measured: Record<"read" | "next" | "save", Work[]> = { read: [], next: [], save: [] };
  for (const [more, months] of [[0, 1], [0, 12], [60, 12]]) {
    for (let i = 0; i < more; i++) await home();
    const x = await home(), body = await form(x, months, months * RENT);
    await q("ANALYZE"); // Without statistics PostgreSQL chooses anew from run to run.
    measured.read.push(await work(async () => ({ ok: (await readPrepaid(admin, x.lease)).state === "ready" })));
    measured.next.push(await work(() => check(body))); measured.save.push(await work(() => save(body)));
    assert.equal((await bills(x)).filter(row => row.status === "paid").length, months);
  }
  t.diagnostic(`one bill, twelve, twelve with sixty leases more: ${JSON.stringify(measured)}`);
  // Measured: 43 to read; 99 and 102 with one bill, and 11 for each one more. A single statement more for each bill is over the limit for twelve.
  const limits = { read: [45, 45], next: [102, 225], save: [105, 228] };
  for (const name of ["read", "next", "save"] as const) {
    const [one, twelve, more] = measured[name].map(m => m.statements);
    assert.ok(one <= limits[name][0], `${name}, one bill: ${one}`); assert.ok(twelve <= limits[name][1], `${name}, twelve bills: ${twelve}`);
    assert.equal(more, twelve, `${name}: the other leases of the company cost no statement`);
  }
});

// The next bill number stands in one row of the company, and it is taken until the twelve bills are finished or taken back.
test("somebody makes a bill for another lease meanwhile: it waits for the twelve, and is then made", async () => {
  for (const act of [check, save]) {
    const x = await home(), other = await home(), body = await form(x, 12, 120_000), shown = await digest(other);
    let theirs: Promise<string> | undefined;
    // Writing the payment is held here, and that comes after the twelve bills.
    const answer = await whileHeld("LOCK TABLE payments IN SHARE MODE", [], () => act(body), async waiting => {
      let made = false; theirs = press(other, shown, accountant).finally(() => { made = true; });
      for (let i = 0; !(await q("SELECT 1 FROM pg_stat_activity a WHERE $1=ANY(pg_blocking_pids(a.pid))", [waiting])).length; i++) {
        assert.ok(!made && i < 160, "the other bill waits for the twelve"); await new Promise(resolve => setTimeout(resolve, 25));
      }
    }) as { ok: boolean };
    assert.ok(answer.ok, JSON.stringify(answer)); assert.equal(await theirs, "issued"); assert.equal((await bills(other)).length, 1);
  }
});
