// MGT-213-AC1/AC2 on a disposable clone: the preview's rows are the rows of the report that is then issued, and an
// already issued report keeps what it stored while its costs get their dates. Then the cases that change what a report
// counts: a late payment, a reversal with a correction, a Taipower bill, a move-out settlement, two owners, and another owner.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import test from "node:test";
import { dictionary, makeT } from "@/i18n";
import { receiptAction } from "./b011-receipts";
import { query, tx } from "./db";
import { addOrUpdateLine, finalizeSettlement, openSettlement } from "./deposit-settlement";
import { generateStatement, recordPayment, reversePayment } from "./domain";
import { formatDate } from "./format";
import { ORG_ID, USERS } from "./ids";
import { recordStatementVersion } from "./owner-net-ledger";
import { ownerStatementRentPayments } from "./owner-rent-payments";
import { statementPdfForSession } from "./pdf-download";
import { statementDetail, statementPdfSource } from "./queries";
import type * as grouping from "./statement-groups";
import { calculateStatement } from "./statement-calculation";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

/** The one place that puts a report's rows under headings; the code before MGT-213 has none. */
const headedRows = async () => {
  assert.ok(existsSync("src/server/statement-groups.ts"), "the report's rows have no headings");
  return import("./statement-groups");
};

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const ownerSession: Session = { ...staff, userId: randomUUID(), sessionId: randomUUID(), kind: "owner", role: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let owner: string;
const month = "2098-10";
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [ownerSession.userId, `${ownerSession.userId}@example.invalid`]);
  for (const session of [staff, ownerSession]) await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session.sessionId, session.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"billing_previews":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await query(`INSERT INTO platform_settings(key,value) VALUES('billing_previews',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,'Synthetic owner',true,$2)", [ORG_ID, ownerSession.userId]);
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic rule','management_fee','percent','TWD',1000)", [ORG_ID]);
  await query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, owner, rule]);
  // Two homes: the first with rent, deposit and electricity in one bill, the second with rent only.
  for (const [name, charges] of [["Synthetic A", [["rent", 1200000], ["deposit", 2400000], ["utility", 30000]]], ["Synthetic B", [["rent", 300000]]]] as const) {
    const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, name]);
    await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
    const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'101')", [ORG_ID, property]);
    const lease = await insert("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day) VALUES($1,$2,$3,$3,'active','2098-10-01','TWD',1200000,1)", [ORG_ID, property, unit]);
    const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2098-10-05','2098-10-01','open')`, [ORG_ID, property, lease, randomUUID()]);
    // As a move-in bill stores them: the description is the type.
    for (const [index, [type, minor]] of charges.entries()) await query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
      VALUES($1,$2,$3,$4::text::charge_type,$4::text,1,$5::numeric,$5::bigint)`, [ORG_ID, invoice, index + 1, type, minor]);
    const total = charges.reduce((sum, [, minor]) => sum + minor, 0);
    const payment = await insert(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at)
      VALUES($1,$2,$3,'TWD',$4,'2098-10-10','bank_transfer','confirmed','manager_entry',$5,$5,now())`, [ORG_ID, property, lease, total, USERS.admin]);
    await query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor,created_by) VALUES($1,$2,$3,$4,$5)", [ORG_ID, payment, invoice, total, USERS.admin]);
    if (name === "Synthetic A") for (const [description, category, day, minor] of [["Synthetic repair", "repair", "2098-10-20", 200000], [null, "cleaning", "2098-10-05", 50000]] as const) {
      await query(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status) VALUES($1,$2,$3,$4,'TWD',$5,$6,'manager_firm','owner','approved')`,
        [ORG_ID, property, category, description, minor, day]);
    }
  }
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

const expected = [
  ["租金", ["Synthetic A", null, "1200000"], ["Synthetic B", null, "300000"]],
  ["代收水電及其他費用", ["電費", null, "30000"]],
  ["管理費", ["已確認租金的 10%", null, "150000"]],
  ["代墊", ["清潔", "2098-10-05", "50000"], ["Synthetic repair", "2098-10-20", "200000"]],
];
type Groups = ReturnType<typeof grouping.statementGroups>;
const shown = (groups: Groups) => groups.map(group => [group.heading, ...group.rows.map(row => [row.label, row.date, row.amount])]);

test("MGT-213-AC1/AC2: preview, finished report for staff and owner, and PDF have the same groups; an older report is only shown differently", async () => {
  const preview = await statementPreview(staff, owner, month);
  assert.ok(preview);
  const { statementId: id } = await generateStatement(staff, { ownerContactId: owner, month, previewFingerprint: preview.fingerprint });
  assert.equal((await statementDetail(staff, id))?.lines.find(line => line.description === "Synthetic repair")?.date, "2098-10-20", "the finished report has no date for a cost");
  // Loaded here, so that this file also runs, and fails above, on code from before the change.
  const { statementGroups, statementLines } = await headedRows();
  assert.deepEqual(shown(statementGroups(statementLines(preview), { calculationPolicy: preview.calculationPolicy, feeKind: preview.rule?.kind, feePercentBp: preview.rule?.percent_bp?.toString() }, "zh-TW")), expected);
  const finished = async (session: Session) => {
    const detail = await statementDetail(session, id), pdf = await statementPdfSource(session, id);
    assert.ok(detail && pdf);
    const groups = shown(statementGroups(detail.lines, detail.statement, "zh-TW"));
    assert.deepEqual(shown(statementGroups(pdf.lines.map(line => ({ ...line, line_type: line.lineType })), pdf.statement, "zh-TW")), groups);
    // Each group adds up to its own line in the sum.
    const { rent, other, fee, expenses } = detail.statement;
    assert.deepEqual(statementGroups(detail.lines, detail.statement, "zh-TW").map(group => group.rows.reduce((sum, row) => sum + BigInt(row.amount), BigInt(0)).toString()), [rent, other, fee, expenses]);
    return groups;
  };
  assert.deepEqual(await finished(staff), expected);
  assert.deepEqual(await finished(ownerSession), expected);

  // A report from before this change stored no date for its costs: it comes from the cost, and nothing stored changes.
  const guarded = "app.owner_statement_details";
  const superuser = (sql: string) => query(`DO $$ BEGIN ALTER TABLE ${guarded} DISABLE TRIGGER USER; ${sql.replaceAll("$1", `'${id}'`)}; ALTER TABLE ${guarded} ENABLE TRIGGER USER; END $$`);
  const stored = async () => (await query("SELECT to_jsonb(s) AS statement, (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM owner_statement_lines l WHERE l.statement_id=s.id) AS lines FROM owner_statements s WHERE s.id=$1", [id])).rows[0];
  const before = await stored();
  await superuser(`UPDATE app.owner_statement_details SET detail=jsonb_set(detail,'{lines}',(SELECT jsonb_agg(l-'date') FROM jsonb_array_elements(detail->'lines') l)) WHERE statement_id=$1`);
  assert.equal((await query("SELECT count(*)::int AS n FROM app.owner_statement_details d, jsonb_array_elements(d.detail->'lines') l WHERE d.statement_id=$1 AND l ? 'date'", [id])).rows[0].n, 0);
  assert.deepEqual(await finished(staff), expected);
  // The oldest reports have only their plain lines and the fee setting kept with the report.
  await superuser("DELETE FROM app.owner_statement_details WHERE statement_id=$1");
  assert.deepEqual(await finished(ownerSession), expected);
  assert.deepEqual(await stored(), before);
});

// Real writers in months that have ended, whatever day the test runs on.
const flag = async (key: string) => {
  await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
  await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
};
const monthsBack = async (n: number) => (await query<{ v: string }>("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei')-make_interval(months=>$1),'YYYY-MM') AS v", [n])).rows[0].v;
/** An owner who can sign in, with a fee of 10%. */
async function ownerOf(property: string | null, name: string) {
  const session: Session = { ...ownerSession, userId: randomUUID(), sessionId: randomUUID() };
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [session.userId, `${session.userId}@example.invalid`]);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session.sessionId, session.userId, randomUUID()]);
  const id = await insert("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,$2,true,$3)", [ORG_ID, name, session.userId]);
  const rule = await insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp) VALUES($1,'Synthetic rule','management_fee','percent','TWD',1000)", [ORG_ID]);
  await query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, id, rule]);
  if (property) await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, id]);
  return { id, session };
}
/** One home with a tenant and a rent bill of NT$10,000 for the month. */
async function letHome(name: string, month: string) {
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, name]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'1F','by_room','by_reading')", [ORG_ID, property]);
  const room = await insert("INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,'A','by_reading')", [ORG_ID, unit]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2020-01-01','TWD',1000000,2000000)`, [ORG_ID, property, unit, room]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,'open')`, [ORG_ID, property, lease, randomUUID(), `${month}-01`]);
  await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','rent',1,1000000,1000000)", [ORG_ID, invoice]);
  return { property, unit, room, lease, owner: await ownerOf(property, `${name} owner`) };
}
const pay = async (lease: string, amountMajor: number, paidOn: string) => (await recordPayment(staff, { leaseId: lease, amountMajor, paidOn, last5: "12345", reference: "", requestId: randomUUID() })).paymentId;
const issue = async (contact: string, month: string) => (await generateStatement(staff, { ownerContactId: contact, month, previewFingerprint: (await statementPreview(staff, contact, month))?.fingerprint })).statementId;
/** The groups on screen: the same in the PDF, and each adds up to its own line in the sum. */
async function groupsOf(session: Session, id: string) {
  const { statementGroups } = await headedRows();
  const detail = await statementDetail(session, id), pdf = await statementPdfForSession(session, id);
  assert.ok(detail && pdf);
  const groups = statementGroups(detail.lines, detail.statement, "zh-TW"), sum: Record<string, string> = { rent: detail.statement.rent, other_income: detail.statement.other, management_fee: detail.statement.fee, expense: detail.statement.expenses };
  for (const [key, amount] of Object.entries(sum)) assert.equal(groups.find(group => group.key === key)?.rows.reduce((n, row) => n + BigInt(row.amount), BigInt(0)).toString() ?? "0", amount, key);
  assert.deepEqual(pdf.blocks.flatMap(block => block.kind === "rows" && block.heading ? [[block.heading, ...block.rows.map(row => row.label)]] : []),
    groups.map(group => [group.heading, ...group.rows.map(row => row.date ? `${row.label} · ${formatDate(row.date, "zh-TW", "gregorian", dictionary("zh-TW"))}` : row.label)]));
  return shown(groups);
}

test("MGT-213-AC1: a late payment stands in the later month's report, with its real date in the list behind the rent", async () => {
  const first = await monthsBack(3), next = await monthsBack(2), f = await letHome("Synthetic late", first);
  const early = await issue(f.owner.id, first), payment = await pay(f.lease, 10000, `${first}-20`), report = await issue(f.owner.id, next);
  assert.deepEqual(await groupsOf(f.owner.session, early), []);
  assert.deepEqual(await groupsOf(f.owner.session, report), [["租金", ["Synthetic late", null, "1000000"]], ["管理費", ["已確認租金的 10%", null, "100000"]]]);
  assert.deepEqual((await ownerStatementRentPayments(f.owner.session, report))?.map(p => [p.paymentId, p.date, p.amountMinor]), [[payment, `${first}-20`, "1000000"]]);
});

test("MGT-213-AC1: a reversal changes the report only with its correction", async () => {
  await flag("owner_net_ledger");
  const month = await monthsBack(3), f = await letHome("Synthetic reversed", month);
  await pay(f.lease, 6000, `${month}-05`);
  const wrong = await pay(f.lease, 4000, `${month}-06`), id = await issue(f.owner.id, month);
  const whole = [["租金", ["Synthetic reversed", null, "1000000"]], ["管理費", ["已確認租金的 10%", null, "100000"]]];
  assert.deepEqual(await groupsOf(f.owner.session, id), whole);
  await reversePayment(staff, wrong, "Synthetic reversal");
  assert.deepEqual(await groupsOf(f.owner.session, id), whole);
  assert.equal((await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "Synthetic correction" })).state, "recorded");
  for (const session of [staff, f.owner.session]) assert.deepEqual(await groupsOf(session, id), [["租金", ["Synthetic reversed", null, "600000"]], ["管理費", ["已確認租金的 10%", null, "60000"]]]);
  assert.equal((await statementDetail(f.owner.session, id))?.statement.versionNo, 2);
});

test("MGT-213-AC1: a Taipower bill the company pays is a cost with its date, and the tenant's electricity its own row", async () => {
  const month = await monthsBack(3), f = await letHome("Synthetic power", month), { confirmUtilityRun, prepareUtilityRun } = await import("./utility-posting");
  await pay(f.lease, 10000, `${month}-05`);
  const { runId } = await prepareUtilityRun(staff, { unitId: f.unit, periodStart: `${month}-01`, periodEnd: `${month}-28`, rateMajor: 5, totalKwh: null, billTotalMajor: 6000, overrideReason: "", readings: [{ spaceId: f.room, kwh: 900 }], taipowerPayer: "company" });
  await confirmUtilityRun(staff, runId);
  await pay(f.lease, 4500, `${month}-28`);
  const id = await issue(f.owner.id, month);
  assert.deepEqual(await groupsOf(f.owner.session, id), [["租金", ["Synthetic power", null, "1000000"]], ["代收水電及其他費用", ["電費", null, "450000"]],
    ["管理費", ["已確認租金的 10%", null, "100000"]], ["代墊", ["台電帳單", `${month}-28`, "600000"]]]);
});

test("MGT-213-AC1: a deduction for the company adds nothing to the report, before or after it is issued", async () => {
  await flag("deposit_settlement");
  const month = await monthsBack(3), f = await letHome("Synthetic leaving", month);
  await pay(f.lease, 10000, `${month}-05`);
  await query("UPDATE leases SET end_date=$2::date,moved_out_on=$2::date WHERE id=$1", [f.lease, `${month}-25`]);
  const settle = async () => {
    assert.equal((await receiptAction(staff, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: f.lease, amountMinor: "2000000", receivedOn: `${month}-01` } }))).status, "saved");
    const opened = await openSettlement(staff, { requestId: randomUUID(), leaseId: f.lease });
    assert.ok(opened.ok, JSON.stringify(opened));
    const target = { leaseId: f.lease, settlementId: opened.settlementId };
    const line = await addOrUpdateLine(staff, { ...target, requestId: randomUUID(), expectedRevision: opened.revision, op: "save_line", category: "Synthetic cleaning", amountMinor: "300000", ownerPart: "company" });
    assert.ok(line.ok, JSON.stringify(line));
    // Spec-Change: MGT-236-AC3, AC11: before sending, staff say who holds the deposit and what a typed deduction is for.
    const kept = await addOrUpdateLine(staff, { ...target, requestId: randomUUID(), expectedRevision: line.revision, op: "set_keeper", keeper: "company" });
    assert.ok(kept.ok, JSON.stringify(kept));
    const sent = await finalizeSettlement(staff, { ...target, requestId: randomUUID(), expectedReceiptSourceRevision: "1", expectedRevision: kept.revision, expectedDepositMinor: "2000000", expectedTotalDeductionMinor: "300000", expectedLineCount: 1 });
    assert.ok(sent.ok, JSON.stringify(sent));
  };
  await settle();
  const id = await issue(f.owner.id, month);
  assert.deepEqual(await groupsOf(f.owner.session, id), [["租金", ["Synthetic leaving", null, "1000000"]], ["管理費", ["已確認租金的 10%", null, "100000"]]]);
});

test("MGT-213-AC1: both owners of a home read the same rows; another owner reads nothing", async () => {
  const month = await monthsBack(3), f = await letHome("Synthetic shared", month), second = await ownerOf(f.property, "Synthetic second owner");
  const other = await letHome("Synthetic other", month);
  await pay(f.lease, 10000, `${month}-05`);
  await query(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status) VALUES($1,$2,'repair','Synthetic repair','TWD',200000,$3,'manager_firm','owner','approved')`, [ORG_ID, f.property, `${month}-12`]);
  const reports = [[f.owner, await issue(f.owner.id, month)], [second, await issue(second.id, month)]] as const;
  for (const [who, id] of reports) {
    assert.deepEqual(await groupsOf(who.session, id), [["租金", ["Synthetic shared", null, "1000000"]], ["管理費", ["已確認租金的 10%", null, "100000"]], ["代墊", ["Synthetic repair", `${month}-12`, "200000"]]]);
    for (const outsider of [other.owner, who === second ? f.owner : second]) assert.deepEqual(
      [await statementDetail(outsider.session, id), await statementPdfSource(outsider.session, id), await statementPdfForSession(outsider.session, id), await ownerStatementRentPayments(outsider.session, id)], [null, null, null, null]);
  }
});

test("MGT-213-AC1: a company without Brand 3.0 keeps its PDF", async () => {
  const month = await monthsBack(3), f = await letHome("Synthetic plain", month);
  await pay(f.lease, 10000, `${month}-05`);
  const id = await issue(f.owner.id, month), headings = async () => (await statementPdfForSession(f.owner.session, id))?.blocks.flatMap(block => block.kind === "rows" && block.heading ? [[block.heading, ...block.rows.map(row => row.label)]] : []);
  assert.deepEqual(await headings(), [["租金", "Synthetic plain"], ["管理費", "已確認租金的 10%"]]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v3":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  try { assert.deepEqual(await headings(), [[makeT("zh-TW")("pdf_lines"), "Synthetic rule", "Synthetic plain"]]); }
  finally { await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]); }
});

test("the staff's list of recorded charges: the preview knows each home and what was received, and the report that is issued is the calculation's alone", async () => {
  const month = await monthsBack(1), home = await letHome("Synthetic partly", month);
  await pay(home.lease, 6000, `${month}-10`); await pay(home.lease, 1500, `${month}-20`);
  const preview = await statementPreview(staff, home.owner.id, month);
  assert.ok(preview);
  // Loaded here, so that this file also runs on code from before the change.
  const { reportChargeRows } = await import("./report-charge-rows");
  const rows = reportChargeRows(preview.payments, preview.homes, "zh-TW");
  // The calculation returns a month's payments by id, so their order is a different one each time.
  assert.deepEqual(rows.map(row => [row.name, row.received, row.bill]).sort((a, b) => Number(b[1]) - Number(a[1])), [600000, 150000].map(received => [`Synthetic partly 1F A・${Number(month.slice(5))} 月租金`, BigInt(received), BigInt(1000000)]));
  assert.equal(rows.reduce((sum, row) => sum + row.received, BigInt(0)), preview.rent);
  // Nothing of it is in the calculation: same fingerprint, so the owner's report and its PDF store and show what they did.
  const calculation = await tx(staff.userId, client => calculateStatement(client, ORG_ID, home.owner.id, month), { orgId: ORG_ID, environment: "live" });
  assert.equal(preview.fingerprint, calculation.fingerprint);
  assert.ok(!("homes" in calculation));
  const id = await issue(home.owner.id, month);
  const detail = JSON.stringify((await query("SELECT detail FROM app.owner_statement_details WHERE statement_id=$1", [id])).rows);
  assert.doesNotMatch(detail, /Synthetic partly 1F A|"homes"/);
});

test("the staff's list is by the day of the payment; the calculation keeps its payments by id, so the fingerprint and the issued report are the same", async () => {
  const month = await monthsBack(1), home = await letHome("Synthetic order", month), days = ["05", "08", "11", "14", "17", "20"];
  // The latest first. By id, as the calculation has them, they are in another order.
  for (const day of [...days].reverse()) await pay(home.lease, 1000 + Number(day), `${month}-${day}`);
  const calculate = () => tx(staff.userId, client => calculateStatement(client, ORG_ID, home.owner.id, month), { orgId: ORG_ID, environment: "live" });
  const before = await calculate(), preview = await statementPreview(staff, home.owner.id, month);
  assert.ok(preview);
  const { reportChargeRows } = await import("./report-charge-rows");
  assert.deepEqual(reportChargeRows(preview.payments, preview.homes, "zh-TW").map(row => row.received), days.map(day => BigInt((1000 + Number(day)) * 100)));
  const byId = (await query<{ id: string }>("SELECT id::text FROM payments WHERE org_id=$1 AND lease_id=$2 ORDER BY id", [ORG_ID, home.lease])).rows.map(row => row.id);
  assert.deepEqual([before, preview, await calculate()].map(calc => [calc.fingerprint, calc.payments.map(payment => payment.id)]), Array(3).fill([before.fingerprint, byId]));
  const { statementLines } = await import("./statement-groups");
  const id = (await generateStatement(staff, { ownerContactId: home.owner.id, month, previewFingerprint: before.fingerprint })).statementId;
  assert.deepEqual((await statementDetail(home.owner.session, id))!.lines.map(line => [line.line_type, line.amount]).sort(), statementLines(before).map(line => [line.line_type, line.amount]).sort());
});
