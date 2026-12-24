// MGT-228 on a disposable clone, with the real writers: what a report can't deduct reads the same on the preview, the issued report, the list,
// 支出 and 月結, and the owner reads nothing of it. Synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeStatus, monthCloseReadiness } from "./b3-month-close";
import { query } from "./db";
import { closeMonth, confirmPayment, generateStatement, recordPayment } from "./domain";
import { createExpense } from "./expenses";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { recordStatementVersion } from "./owner-net-ledger";
import { recordedValue } from "./one-transfer";
import { loadOwnerReport } from "./owner-report-v3";
import { statementPdfForSession } from "./pdf-download";
import { statementDetail } from "./queries";
import { correctReportedExpense, ownerReportMarks, previewExpenseCorrection } from "./statement-corrections";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let reads: typeof import("./report-left-over"), rules: typeof import("./report-left-over-rules");
let m1: string, m2: string;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
const month = (value: string) => `${Number(value.slice(5))} 月`, day = (value: string) => `${Number(value.slice(5, 7))}/${Number(value.slice(8))}`;

test.before(async () => {
  const missing = () => assert.fail("nobody reads what a report couldn't deduct");
  reads = await import("./report-left-over").catch(missing); rules = await import("./report-left-over-rules").catch(missing);
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"billing_previews":true,"owner_net_ledger":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["billing_previews", "owner_net_ledger"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  const back = async (n: number) => (await query<{ v: string }>("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei')-make_interval(months=>$1),'YYYY-MM') AS v", [n])).rows[0].v;
  [m1, m2] = [await back(3), await back(2)];
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

type Fee = { percent: number } | { fixed: number } | null;
/** One home with a rent bill of NT$12,000, and `power` for electricity, in each of the two months. */
async function home(name: string, fee: Fee = null, { power = 0, collector = "management", by = staff, since = "2020-01-01" } = {}) {
  const session: Session = { ...by, userId: randomUUID(), sessionId: randomUUID(), kind: "owner", role: null };
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [session.userId, `${session.userId}@example.invalid`]);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session.sessionId, session.userId, randomUUID()]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,$2,true,$3)", [by.orgId, `Synthetic ${name}`, session.userId]);
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp,fixed_amount_minor) VALUES($1,'Synthetic rule','management_fee',$2,'TWD',$3,$4)",
    [by.orgId, fee && "fixed" in fee ? "fixed" : "percent", fee && "fixed" in fee ? null : fee?.percent ?? 0, fee && "fixed" in fee ? fee.fixed * 100 : null]);
  await insert("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,$4)", [by.orgId, owner, rule, since]);
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [by.orgId, `Home ${name} `.trim()]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4)", [by.orgId, property, owner, since]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'1F')", [by.orgId, property]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported',$4,'TWD',1200000)`, [by.orgId, property, unit, since]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [by.orgId]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [by.orgId, lease, tenant]);
  await query("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,$3,$4) ON CONFLICT (org_id,lease_id) DO UPDATE SET collector=excluded.collector, owner_contact_id=excluded.owner_contact_id",
    [by.orgId, lease, collector, collector === "owner" ? owner : null]);
  for (const at of [m1, m2]) {
    const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,'open')`, [by.orgId, property, lease, randomUUID(), `${at}-01`]);
    await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','rent',1,1200000,1200000)", [by.orgId, invoice]);
    if (power) await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,2,'utility','utility',1,$3::bigint,$3::bigint)", [by.orgId, invoice, power * 100]);
  }
  return { by, name, owner, session, property, unit, lease };
}
type Home = Awaited<ReturnType<typeof home>>;
const pay = async (f: Home, amountMajor: number, paidOn: string) => (await recordPayment(f.by, { leaseId: f.lease, amountMajor, paidOn, last5: "12345", reference: "", requestId: randomUUID() })).paymentId;
const spend = async (f: Home, amount: number, on: string, description = `Repair ${f.name}`, category = "repair") =>
  (await createExpense(f.by, { propertyId: f.property, unitId: f.unit, category, amountText: String(amount), incurredOn: on, description, requestId: randomUUID() })).expenseId;
const taipower = (f: Home, amount: number, on: string) => insert(`INSERT INTO expenses(org_id,property_id,unit_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status,period_start,period_end)
  VALUES($1,$2,$3,'utility','台電帳單','TWD',$4,$5::date,'manager_firm','owner','posted',$5::date-29,$5::date)`, [f.by.orgId, f.property, f.unit, amount * 100, on]);

type Note = ReturnType<typeof import("./report-left-over-rules").leftNote>;
const words = (note: Note) => note && [note.sum, ...note.lines.map(rules.plainText), note.why, ...note.unpaid ? [note.unpaid] : []];
async function preview(f: Home, at = m1) {
  const found = await statementPreview(f.by, f.owner, at);
  assert.ok(found?.left);
  return { note: rules.leftNote(found.left.lines, found.currency, at, "zh-TW", found.left.rent), fingerprint: found.fingerprint, sum: rules.leftSum(found.left.lines) };
}
const listed = async (at: string, id: string, by = staff) => { const left = await reads.readMonthLeft(by, at); assert.ok(left !== "unreadable"); return left.find(row => row.statementId === id)?.left; };
async function issued(id: string, at = m1, by = staff) {
  const report = await reads.readReportLeft(by, id);
  assert.ok(report && report !== "unreadable");
  const lines = rules.reportLines(report);
  assert.ok(lines);
  return words(rules.leftNote(lines, report.currency, at, "zh-TW"));
}
/** Everything the owner reads of a report, and what is stored of it. */
async function owners(f: Home, id: string, at = m1) {
  const detail = await statementDetail(f.session, id), page = await loadOwnerReport(f.session, at), pdf = await statementPdfForSession(f.session, id);
  return JSON.stringify([detail, page, pdf], (_, value) => typeof value === "bigint" ? value.toString() : value);
}
/** The preview, then the report: the same words apart from the unpaid rent, the same sum on the list as in Dev's own calculation, and nothing for the owner. */
async function issue(f: Home, at = m1) {
  const before = await preview(f, at), { statementId: id } = await generateStatement(f.by, { ownerContactId: f.owner, month: at, previewFingerprint: before.fingerprint });
  assert.deepEqual(await issued(id, at, f.by), words(before.note && { ...before.note, unpaid: null }), "the issued report says what the preview said");
  assert.equal(await listed(at, id, f.by), String(before.sum));
  assert.equal((await ownerReportMarks(f.by, at)).open[id] ?? "0", String(before.sum));
  const read = await owners(f, id, at);
  assert.doesNotMatch(read, /未扣|still open|left_over|leftOver|assessed|open_minor/);
  return { id, said: words(before.note) };
}
const line9 = async (expense: string) => {
  const found = await reads.readExpensesLeft(staff, [expense]);
  assert.ok(found && found !== "unreadable");
  return found.get(expense)!.map(item => rules.plainText(rules.expenseLeftText(item, `${m1}-10`, "zh-TW")));
};
const one = "公司當月收到的房租不足以扣完。此筆不會自動扣在下個月，請與屋主另行處理。";
const unpaid = (amount: string, at = m1) => `尚有 NT$${amount} 房租未繳。如果在 ${month(at)}內收到，請先記錄或確認款項，再產生報表，才能用來扣除。`;
const cost = (f: Home, what: string, on: string, total: string, deducted: string, left: string) => `Home ${f.name}1F：${what}（${day(on)}）NT$${total}，這份報表扣了 NT$${deducted}，尚有 NT$${left} 未扣。`;

test("no rent at all: the whole cost is left, and the next month starts without it", async () => {
  const f = await home("empty"), at = `${m1}-10`, expense = await spend(f, 3000, at);
  assert.deepEqual(await line9(expense), [], "not issued yet");
  const { said } = await issue(f);
  assert.deepEqual(said, ["尚有 NT$3,000 未扣", cost(f, "Repair empty", at, "3,000", "0", "3,000"), one, unpaid("12,000")]);
  assert.deepEqual(await line9(expense), [`${month(m1)}的報表扣了 NT$0，尚有 NT$3,000 未扣`]);
  await pay(f, 12000, `${m2}-05`);
  assert.equal((await preview(f, m2)).note, null, "the next month's report has nothing left");
  await issue(f, m2);
  assert.deepEqual(await line9(expense), [`${month(m1)}的報表扣了 NT$0，尚有 NT$3,000 未扣`], "it stays, as a record");
});

test("rent below, equal to and above the cost, with a fee of 10%", async () => {
  for (const [rent, spent, deducted, left] of [[2000, 3000, 1800, 1200], [2000, 1800, 1800, 0], [2000, 1000, 1000, 0]]) {
    const f = await home(`rent${spent}`, { percent: 1000 }), at = `${m1}-10`;
    await pay(f, rent, `${m1}-05`);
    const expense = await spend(f, spent, at), { said } = await issue(f);
    assert.equal(deducted + left, spent);
    if (left) assert.deepEqual([said?.slice(0, 3), await line9(expense)], [["尚有 NT$1,200 未扣", cost(f, `Repair rent${spent}`, at, "3,000", "1,800", "1,200"), one], [`${month(m1)}的報表扣了 NT$1,800，尚有 NT$1,200 未扣`]]);
    else assert.deepEqual([said, await line9(expense)], [null, []]);
  }
});

test("AC3: a fixed fee, a Taipower bill and a repair in an empty month: three lines in the order of the deductions", async () => {
  const f = await home("three", { fixed: 1000 });
  await spend(f, 3000, `${m1}-02`);
  await taipower(f, 1500, `${m1}-05`);
  const { said } = await issue(f);
  assert.deepEqual(said?.slice(0, 5), ["尚有 NT$5,500 未扣", "管理費 NT$1,000，這份報表扣了 NT$0，尚有 NT$1,000 未扣。",
    `Home three1F：台電帳單（${day(`${m1}-05`)}）NT$1,500，這份報表扣了 NT$0，尚有 NT$1,500 未扣。`, cost(f, "Repair three", `${m1}-02`, "3,000", "0", "3,000"),
    "公司當月收到的房租和水電費不足以扣完。未扣的金額不會自動扣在下個月，請與屋主另行處理。"]);
});

test("two repairs of one day and money for one of them: the same one is covered everywhere", async () => {
  const f = await home("same"), at = `${m1}-10`;
  await pay(f, 3000, `${m1}-05`);
  const ids = [await spend(f, 3000, at, "First"), await spend(f, 3000, at, "Second")], { said } = await issue(f);
  const open = (await Promise.all(ids.map(line9))).map(lines => lines.length);
  assert.deepEqual([...open].sort(), [0, 1]);
  const name = open[0] ? "First" : "Second";
  assert.deepEqual(said?.slice(0, 2), ["尚有 NT$3,000 未扣", cost(f, name, at, "3,000", "0", "3,000")]);
});

test("AC2: a repair is left while the report pays the owner utilities the tenant paid: only the rent is named", async () => {
  const f = await home("power", null, { power: 1000 }), at = `${m1}-10`;
  await pay(f, 13000, `${m1}-05`);
  await spend(f, 12200, at);
  const { said } = await issue(f);
  assert.deepEqual(said, ["尚有 NT$200 未扣", cost(f, "Repair power", at, "12,200", "12,000", "200"), one]);
});

test("AC4: a late cost that the later month can't cover either has its own date in the note", async () => {
  const f = await home("late");
  await issue(f);
  const expense = await spend(f, 2500, `${m1}-26`);
  await query("UPDATE expenses SET report_month=$2::date WHERE id=$1", [expense, `${m2}-01`]);
  await pay(f, 1800, `${m2}-05`);
  const { said } = await issue(f, m2);
  // The payment of the second month goes to the oldest bill, and what is unpaid counts for both.
  assert.deepEqual(said, ["尚有 NT$700 未扣", cost(f, "Repair late", `${m1}-26`, "2,500", "1,800", "700"), one, unpaid("22,200", m2)]);
});

test("AC8: the unpaid rent is named only when the company collects it, it is due by then, and something is left", async () => {
  const f = await home("unpaid", { percent: 1000 }), at = `${m1}-10`, second = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status)
    VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,'open')`, [ORG_ID, f.property, f.lease, randomUUID(), `${m1}-20`]);
  await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','rent',1,1200000,1200000)", [ORG_ID, second]);
  const paid = await pay(f, 12000, `${m1}-05`);
  await spend(f, 15000, at);
  const left = ["尚有 NT$4,200 未扣", cost(f, "Repair unpaid", at, "15,000", "10,800", "4,200"), one, unpaid("12,000")];
  assert.deepEqual(words((await preview(f)).note), left);
  // The tenant reported it, nobody confirmed it: still unpaid.
  const reported = await insert("INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source) VALUES($1,$2,$3,'TWD',1200000,$4::date,'bank_transfer','submitted','tenant_portal')", [ORG_ID, f.property, f.lease, `${m1}-25`]);
  assert.deepEqual(words((await preview(f)).note), left);
  // MGT-226 asks about a second equal payment; staff say it is another one.
  await confirmPayment(staff, reported, { recordedShown: recordedValue(reported, [{ id: paid }]) });
  assert.equal((await preview(f)).note, null, "confirmed with a date in the month: the cost is covered");

  const direct = await home("direct", null, { collector: "owner" });
  await spend(direct, 3000, at);
  assert.deepEqual(words((await preview(direct)).note)?.slice(-1), [one], "rent straight to the owner can't cover a cost");
});

test("AC8: rent that arrives with a date in the next month doesn't change this one", async () => {
  const f = await home("next");
  await spend(f, 3000, `${m1}-10`);
  await pay(f, 12000, `${m2}-03`);
  assert.deepEqual(words((await preview(f)).note)?.slice(0, 1), ["尚有 NT$3,000 未扣"]);
});

/** 更正 to this amount. */
async function fix(expense: string, amount: number) {
  const input = { expenseId: expense, amountMinor: amount * 100, billTo: "owner" as const }, seen = await previewExpenseCorrection(staff, input);
  assert.ok(seen.state === "ready", seen.state);
  assert.equal((await correctReportedExpense(staff, { ...input, reason: "Synthetic", requestId: randomUUID(), token: seen.token })).state, "recorded");
}
test("AC6, AC9: after a correction of the cost what is left follows it, and a corrected report shows its own sum", async () => {
  const f = await home("fixed"), at = `${m1}-10`;
  await pay(f, 1800, `${m1}-05`);
  const expense = await spend(f, 3000, at), { id } = await issue(f);
  await fix(expense, 2000);
  assert.deepEqual([await line9(expense), await issued(id)], [[`${month(m1)}的報表扣了 NT$1,800，尚有 NT$200 未扣`], ["尚有 NT$200 未扣", cost(f, "Repair fixed", at, "2,000", "1,800", "200"), one]]);
  await fix(expense, 1500);
  assert.deepEqual([await line9(expense), await issued(id), await listed(m1, id)], [[], null, "0"]);

  const again = await home("version"), spent = await spend(again, 3000, at), { id: report } = await issue(again);
  await pay(again, 1000, `${m1}-20`).catch(() => null);
  const counted = await query<{ v: string | null }>("SELECT report_month::text AS v FROM payments WHERE lease_id=$1", [again.lease]);
  await query("UPDATE payments SET report_month=NULL WHERE lease_id=$1", [again.lease]);
  assert.equal(counted.rows.length, 1);
  assert.equal((await recordStatementVersion(staff, { statementId: report, requestId: randomUUID(), reason: "Synthetic" })).state, "recorded");
  assert.deepEqual([await listed(m1, report), await line9(spent)], ["200000", [`${month(m1)}的報表扣了 NT$1,000，尚有 NT$2,000 未扣`]]);
});

test("AC11: a report from before its deductions were kept says so on the list, on itself and on 支出", async () => {
  const f = await home("older"), expense = await spend(f, 3000, `${m1}-10`), { id } = await issue(f);
  await query(`BEGIN; ALTER TABLE app.owner_statement_offsets DISABLE TRIGGER USER; DELETE FROM app.owner_statement_offsets WHERE statement_id='${id}';
    ALTER TABLE app.owner_statement_offsets ENABLE TRIGGER USER; COMMIT`);
  assert.equal(await listed(m1, id), "older");
  assert.deepEqual(await line9(expense), ["這份報表是舊版，未保存扣款明細，因此無法顯示未扣的金額。"]);
  const report = await reads.readReportLeft(staff, id);
  assert.ok(report && report !== "unreadable" && report.older);
});

test("AC9: two corrections and a next report with money for one of them: the amount stays with the cost whose correction it was", async () => {
  const f = await home("twice");
  await pay(f, 12000, `${m1}-05`);
  const first = await spend(f, 1000, `${m1}-01`, "First"), second = await spend(f, 1000, `${m1}-02`, "Second"), { id } = await issue(f);
  await fix(first, 1500);
  await fix(second, 1500);
  await pay(f, 500, `${m2}-05`);
  await issue(f, m2);
  assert.deepEqual([await line9(first), await line9(second), await listed(m1, id)], [[], [`${month(m1)}的報表扣了 NT$1,000，尚有 NT$500 未扣`], "50000"]);
  assert.deepEqual(await issued(id), ["尚有 NT$500 未扣", cost(f, "Second", `${m1}-02`, "1,500", "1,000", "500"), one]);
});

test("AC10, AC11: under 3.0 a month closes with something left, also when it can't be read, and stays readable after", async () => {
  const org = await insert("INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags) VALUES('Synthetic close','TW','TWD','Asia/Taipei',$1::jsonb)",
    [JSON.stringify({ brand_v2: true, brand_v3: true, billing_previews: true, owner_net_ledger: true, statement_money_check: true })]);
  for (const key of ["billing_previews", "owner_net_ledger", "statement_money_check"]) await query(`INSERT INTO platform_settings(key,value) VALUES($2,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb)||jsonb_build_array($1::text))`, [org, key]);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, staff.userId]);
  const by: Session = { ...staff, orgId: org, liveOrgId: org }, f = await home("close", null, { by, since: `${m1}-01` });
  await spend(f, 3000, `${m1}-10`);
  assert.equal(closeStatus((await monthCloseReadiness(by, m1))!).enabled, false, "the report isn't made yet");
  await issue(f);
  const ready = await monthCloseReadiness(by, m1);
  assert.ok(ready && closeStatus(ready).enabled, JSON.stringify(ready));
  await query("ALTER FUNCTION app.owner_report_left_over(uuid,date,uuid,uuid[]) RENAME TO owner_report_left_over_away");
  try {
    assert.equal(await reads.readMonthLeft(by, m1), "unreadable");
    assert.equal(await reads.readReportLeft(by, randomUUID()), "unreadable");
    assert.equal(await reads.readExpensesLeft(by, [randomUUID()]), "unreadable");
    assert.equal(await closeMonth(by, m1, "Synthetic"), true, "the check of 3.0 ran");
  } finally {
    await query("ALTER FUNCTION app.owner_report_left_over_away(uuid,date,uuid,uuid[]) RENAME TO owner_report_left_over");
  }
  assert.ok((await monthCloseReadiness(by, m1))?.closedAt);
  const left = await reads.readMonthLeft(by, m1);
  assert.ok(left !== "unreadable");
  assert.equal((await import("./report-left-over-close")).closeLeftText(left, "zh-TW"), "1 位屋主尚有 NT$3,000 未扣，請與屋主另行處理。不影響月結。");
});

test("only staff of this company who may read owner reports; nobody else can call the functions", async () => {
  const f = await home("private");
  await assert.rejects(reads.readMonthLeft(f.session, m2), /forbidden/i);
  const maintenance = { ...staff, role: "maintenance" as const };
  assert.equal(await reads.readExpensesLeft(maintenance, [randomUUID()]), null);
  for (const name of ["app.owner_report_left_over(uuid,date,uuid,uuid[])", "app.owner_report_unpaid_bills(uuid,uuid[],text,date)"]) {
    const { rows } = await query<{ definer: boolean; path: string[]; anon: boolean; service: boolean; staff: boolean; everyone: boolean }>(`SELECT p.prosecdef AS definer, p.proconfig AS path, has_function_privilege('anon',p.oid,'EXECUTE') AS anon,
      has_function_privilege('service_role',p.oid,'EXECUTE') AS service, has_function_privilege('authenticated',p.oid,'EXECUTE') AS staff,
      EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0) AS everyone FROM pg_proc p WHERE p.oid=$1::regprocedure`, [name]);
    assert.deepEqual(rows[0], { definer: true, path: ["search_path=pg_catalog, pg_temp"], anon: false, service: false, staff: true, everyone: false }, name);
  }
  const { tx } = await import("./db"), worker = { userId: randomUUID() };
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [worker.userId, `${worker.userId}@example.invalid`]);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active')", [ORG_ID, worker.userId]);
  for (const [who, org] of [[f.session, ORG_ID], [worker, ORG_ID], [staff, ORG2_ID]] as const) for (const sql of ["SELECT app.owner_report_left_over($1,current_date,NULL,NULL)", "SELECT * FROM app.owner_report_unpaid_bills($1,'{}','TWD',current_date)"])
    await assert.rejects(tx(who.userId, client => client.query(sql, [org]), { orgId: ORG_ID, environment: "live" }), { cause: { code: "42501" } }, `${sql} in ${org}`);
});
