// MGT-213-AC5 on a disposable clone: when less than the full management fee was deducted, down to 0, one sentence stands
// under the fee's row, in the preview, the finished report, its PDF and the owner's report. It comes from what the report
// stored, and nobody who reads the report learns there how much is left.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFileSync } from "node:fs";
import { makeT } from "@/i18n";
import { ownerFeeCopy } from "@/i18n/lanes/brand-v3-owner-fee";
import { query, withClient } from "./db";
import { generateStatement, recordPayment, reversePayment } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { saveOwnerFee } from "./owner-fee";
import { recordStatementVersion } from "./owner-net-ledger";
import { loadOwnerReport } from "./owner-report-v3";
import { statementPdfForSession } from "./pdf-download";
import { statementDetail } from "./queries";
import * as grouping from "./statement-groups";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const LIMITED = "管理費以這份報表中公司收到的租金為上限，因此扣除的金額較少。";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
const monthsBack = async (n: number) => (await query<{ v: string }>("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei')-make_interval(months=>$1),'YYYY-MM') AS v", [n])).rows[0].v;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url;
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"billing_previews":true,"owner_net_ledger":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["billing_previews", "owner_net_ledger"]) await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
});
test.after(async () => { try { await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

type Fee = { percent: number } | { fixed: number };
const feeRule = (fee: Fee) => insert("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp,fixed_amount_minor) VALUES($1,'Synthetic rule','management_fee',$2,'TWD',$3,$4)",
  [ORG_ID, "percent" in fee ? "percent" : "fixed", "percent" in fee ? fee.percent : null, "fixed" in fee ? fee.fixed : null]);
/** One home with a tenant, a monthly rent bill, and an owner who can sign in. */
async function home(month: string, fee: Fee, rentMinor = 1000000) {
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  const session: Session = { ...staff, userId: randomUUID(), sessionId: randomUUID(), kind: "owner", role: null };
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [session.userId, `${session.userId}@example.invalid`]);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [session.sessionId, session.userId, randomUUID()]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner,user_id) VALUES($1,'Synthetic owner',true,$2)", [ORG_ID, session.userId]);
  const agreement = await insert("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, owner, await feeRule(fee)]);
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic home','TW','TWD','Asia/Taipei')", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'1F')", [ORG_ID, property]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2020-01-01','TWD',$4)`, [ORG_ID, property, unit, rentMinor]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,'open')`, [ORG_ID, property, lease, randomUUID(), `${month}-01`]);
  await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','rent',1,$3::numeric,$3::bigint)", [ORG_ID, invoice, rentMinor]);
  return { month, owner, session, agreement, lease };
}
type Home = Awaited<ReturnType<typeof home>>;
const pay = async (lease: string, amountMajor: number, paidOn: string) => (await recordPayment(staff, { leaseId: lease, amountMajor, paidOn, last5: "12345", reference: "", requestId: randomUUID() })).paymentId;

type Groups = ReturnType<typeof grouping.statementGroups>;
const feeRow = (groups: Groups) => groups.find(group => group.key === "management_fee")?.rows.map(row => [row.label, row.amount, row.under ?? null]) ?? [];
/** The fee's row wherever the report is read: the same for staff, the owner, the owner's page and both PDFs. */
async function shown(f: Home, id: string) {
  const answers: unknown[] = [];
  for (const session of [staff, f.session]) {
    const detail = await statementDetail(session, id), pdf = await statementPdfForSession(session, id);
    assert.ok(detail && pdf);
    const groups = grouping.statementGroups(detail.lines, detail.statement, "zh-TW");
    assert.equal(groups.find(group => group.key === "management_fee")?.rows.reduce((sum, row) => sum + BigInt(row.amount), BigInt(0)).toString() ?? "0", detail.statement.fee, "the row adds up to its line in the sum");
    answers.push(feeRow(groups));
    const heading = makeT("zh-TW")("i_fee"), block = pdf.blocks.find(item => item.kind === "rows" && item.heading === heading);
    assert.deepEqual(block?.kind === "rows" ? block.rows.map(row => [row.label, row.note ?? null]) : [], feeRow(groups).map(([label, , under]) => [label, under]), "the PDF says the same");
  }
  const page = await loadOwnerReport(f.session, detailMonth(await statementDetail(f.session, id)));
  const report = page.reports.find(item => item.id === id);
  assert.ok(report && !("unavailable" in report));
  answers.push(feeRow(grouping.statementGroups(report.lines, report.row, "zh-TW")));
  for (const answer of answers.slice(1)) assert.deepEqual(answer, answers[0]);
  return answers[0];
}
const detailMonth = (detail: Awaited<ReturnType<typeof statementDetail>>) => detail!.statement.period_start.slice(0, 7);
async function issue(f: Home, month = f.month) {
  const preview = await statementPreview(staff, f.owner, month);
  assert.ok(preview);
  const row = feeRow(grouping.statementGroups(grouping.statementLines(preview), grouping.calculatedTerms?.(preview) ?? { feeKind: preview.rule?.kind, feePercentBp: preview.rule?.percent_bp?.toString() }, "zh-TW"));
  const { statementId: id } = await generateStatement(staff, { ownerContactId: f.owner, month, previewFingerprint: preview.fingerprint });
  assert.deepEqual(await shown(f, id), row, "the preview shows what the owner will read");
  return { id, row };
}

test("a fixed fee above the rent received: the sentence, also after the fee setting changed; how much is left is in no answer", async () => {
  const f = await home(await monthsBack(3), { fixed: 98700 });
  await pay(f.lease, 600, `${f.month}-05`);
  const { id, row } = await issue(f);
  assert.deepEqual(row, [["固定金額", "60000", LIMITED]], "FEE_SHORTENED_WITHOUT_A_REASON");
  // The report keeps what it stored: today's setting would have fitted the rent.
  await query("UPDATE management_agreements SET fee_rule_id=$2 WHERE id=$1", [f.agreement, await feeRule({ percent: 1000 })]);
  assert.deepEqual(await shown(f, id), row);
  const detail = await statementDetail(f.session, id), pdf = await statementPdfForSession(f.session, id);
  for (const answer of [detail, pdf]) for (const amount of ["98700", "38700", "987", "387"]) assert.doesNotMatch(JSON.stringify(answer), new RegExp(`(?<![0-9a-f-])${amount}(?![0-9a-f-])`), "neither the full fee nor what is left");
});

test("the full fee, fixed or a percentage, and no fee due: nothing is added", async () => {
  const month = await monthsBack(3), fixed = await home(month, { fixed: 100000 }), percent = await home(month, { percent: 1000 }), empty = await home(month, { percent: 1000 });
  for (const f of [fixed, percent]) await pay(f.lease, 10000, `${month}-05`);
  assert.deepEqual((await issue(fixed)).row, [["固定金額", "100000", null]]);
  assert.deepEqual((await issue(percent)).row, [["已確認租金的 10%", "100000", null]]);
  assert.deepEqual((await issue(empty)).row, [], "10% of nothing is the full fee");
});

test("nothing deducted: the row stays with 0, for a fixed fee in an empty month and for a percentage of rent the owner received", async () => {
  const month = await monthsBack(3), fixed = await home(month, { fixed: 100000 }), direct = await home(month, { percent: 1000 });
  assert.deepEqual((await issue(fixed)).row, [["固定金額", "0", LIMITED]], "FEE_SHORTENED_WITHOUT_A_REASON");
  await query("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)", [ORG_ID, direct.lease, direct.owner]);
  await pay(direct.lease, 10000, `${month}-05`);
  const { id, row } = await issue(direct), detail = await statementDetail(direct.session, id);
  assert.deepEqual([detail?.statement.rent, detail?.statement.directRent], ["0", "1000000"]);
  assert.deepEqual(row, [["已確認租金的 10%", "0", LIMITED]]);
});

test("a late payment: the earlier report keeps its sentence, and the report that counts the payment has none", async () => {
  const first = await monthsBack(3), next = await monthsBack(2), f = await home(first, { fixed: 100000 });
  const early = await issue(f);
  await pay(f.lease, 10000, `${first}-20`);
  const later = await issue(f, next);
  assert.deepEqual(later.row, [["固定金額", "100000", null]]);
  assert.deepEqual(await shown(f, early.id), [["固定金額", "0", LIMITED]], "FEE_SHORTENED_WITHOUT_A_REASON");
});

test("a correction: each version says it for itself", async () => {
  const f = await home(await monthsBack(3), { fixed: 100000 });
  await pay(f.lease, 600, `${f.month}-05`);
  const wrong = await pay(f.lease, 9400, `${f.month}-06`), { id, row } = await issue(f);
  assert.deepEqual(row, [["固定金額", "100000", null]]);
  await reversePayment(staff, wrong, "Synthetic reversal");
  assert.deepEqual(await shown(f, id), row, "not before the correction");
  assert.equal((await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "Synthetic correction" })).state, "recorded");
  assert.equal((await statementDetail(f.session, id))?.statement.versionNo, 2);
  assert.deepEqual(await shown(f, id), [["固定金額", "60000", LIMITED]], "FEE_SHORTENED_WITHOUT_A_REASON");
});

test("a report that did not store the full fee says nothing", async () => {
  const f = await home(await monthsBack(3), { fixed: 100000 });
  await pay(f.lease, 600, `${f.month}-05`);
  const { id } = await issue(f);
  await query(`DO $$ BEGIN ALTER TABLE app.owner_statement_offsets DISABLE TRIGGER USER; DELETE FROM app.owner_statement_offsets WHERE statement_id='${id}'; ALTER TABLE app.owner_statement_offsets ENABLE TRIGGER USER; END $$`);
  assert.equal((await statementDetail(staff, id))?.statement.feeLimited, null);
  assert.deepEqual(await shown(f, id), [["固定金額", "60000", null]]);
});

test("the sentence is the adopted one in both languages", () => {
  assert.equal(ownerFeeCopy("zh-TW").limited, LIMITED);
  assert.equal(ownerFeeCopy("en").limited, "The management fee is limited to the rent the company received in this report, so less was deducted.");
});

const combined = async () => {
  const f = await home(await monthsBack(3), { fixed: 0 }, 1250000);
  assert.deepEqual(await saveOwnerFee(staff, { ownerId: f.owner, kind: "both", percent: "7.5", amount: "1500" }), { ok: true });
  return f;
};
const combinedLabel = "已確認租金的 7.5%，加每月固定 NT$1,500";
const combinedEnglish = "7.5% of confirmed rent plus NT$1,500 a month";

test("MGT-213-AC1/AC5: the staff and owner read one combined fee, including at zero and on correction", async () => {
  for (const [paid, minor, printed] of [[12500, "243800", "−NT$2,438"], [600, "60000", "−NT$600"], [0, "0", "NT$0"]] as const) {
    const f = await combined();
    const payment = paid ? await pay(f.lease, paid, `${f.month}-05`) : null;
    const { id, row } = await issue(f);
    assert.deepEqual(row, [[combinedLabel, minor, paid === 12500 ? null : LIMITED]]);
    for (const locale of ["zh-TW", "en"] as const) {
      const label = locale === "en" ? combinedEnglish : combinedLabel;
      const note = paid === 12500 ? null : ownerFeeCopy(locale).limited;
      for (const person of [staff, f.session]) {
        const session = { ...person, locale };
        const detail = await statementDetail(session, id), pdf = await statementPdfForSession(session, id);
        assert.ok(detail && pdf);
        assert.deepEqual(feeRow(grouping.statementGroups(detail.lines, detail.statement, locale)), [[label, minor, note]]);
        const rows = pdf.blocks.flatMap(block => block.kind === "rows" && block.heading === makeT(locale)("i_fee") ? block.rows : []);
        assert.deepEqual(rows, [{ label, value: printed, ...(note ? { note } : {}) }]);
        if (paid === 600) {
          // The fee is 1,545 and 945 remains open.
          for (const answer of [detail, pdf]) assert.doesNotMatch(JSON.stringify(answer), /NT\$(?:1,545|945)\b|"(?:154500|94500)"/);
        }
      }
    }
    const tenant: Session = { ...staff, role: null, kind: "tenant", leaseId: f.lease, userId: randomUUID(), sessionId: randomUUID() };
    assert.equal(await statementDetail(tenant, id), null);
    assert.equal(await statementPdfForSession(tenant, id), null);
    assert.deepEqual(await saveOwnerFee(staff, { ownerId: f.owner, month: await monthsBack(2), kind: "both", percent: "9", amount: "300" }), { ok: true });
    assert.deepEqual(await shown(f, id), row);
    if (paid === 12500 && payment) {
      await reversePayment(staff, payment, "Synthetic reversal");
      assert.equal((await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "Synthetic correction" })).state, "recorded");
      assert.deepEqual(await shown(f, id), [[combinedLabel, "0", LIMITED]]);
      const page = await loadOwnerReport({ ...f.session, locale: "en" }, f.month);
      const report = page.reports.find(item => item.id === id);
      assert.ok(report && !("unavailable" in report) && report.ledger);
      assert.deepEqual(report.ledger.versions.map(version => version.items?.filter(item => item.label === combinedEnglish)),
        [[{ label: combinedEnglish, amount: "−NT$2,438" }], []]);
    }
  }
});

test("MGT-213-AC5: direct rent affects the assessment but cannot fund the deduction", async () => {
  const f = await combined();
  await query("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)", [ORG_ID, f.lease, f.owner]);
  await pay(f.lease, 12500, `${f.month}-05`);
  const preview = await statementPreview(staff, f.owner, f.month);
  assert.ok(preview);
  assert.deepEqual(preview.feeOffset, { assessed: BigInt(243800), applied: BigInt(0), open: BigInt(243800) });
  assert.deepEqual((await issue(f)).row, [[combinedLabel, "0", LIMITED]]);
});

test("MGT-213-AC1: undo and replay preserve other documents byte for byte and the reader contract", async () => {
  const file = "20261231235910_report_fee_parts.sql", month = await monthsBack(3);
  const others: string[] = [];
  for (const fee of [{ percent: 750 }, { fixed: 150000 }, { fixed: 0 }]) others.push((await issue(await home(month, fee))).id);
  for (const mode of ["greater_of", "percent_with_minimum"]) {
    const f = await home(month, { fixed: 0 }, 1250000);
    const rule = await insert(`INSERT INTO fee_rules(org_id,name,purpose,kind,hybrid_mode,currency,percent_bp,fixed_amount_minor,minimum_minor)
      VALUES($1,'Synthetic mode','management_fee','hybrid',$2,'TWD',750,150000,100000)`, [ORG_ID, mode]);
    await query("UPDATE management_agreements SET fee_rule_id=$2 WHERE id=$1", [f.agreement, rule]);
    await pay(f.lease, 12500, `${month}-05`);
    const { id, row } = await issue(f);
    assert.equal(row[0][0], "Synthetic mode");
    others.push(id);
  }
  const legacy = await home(month, { fixed: 0 });
  const old = await insert(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,
    rent_received_minor,management_fee_minor,closing_balance_minor,fee_rule_snapshot,issued_by,issued_at)
    VALUES ($1,$2,'TWD',$3::date,($3::date + interval '1 month - 1 day')::date,'issued',1250000,243750,1006250,$4::jsonb,$5,now())`,
    [ORG_ID, legacy.owner, month + "-01", JSON.stringify({ name: "Synthetic original", kind: "hybrid", hybrid_mode: "fixed_plus_percent",
      percent_bp: 750, fixed_amount_minor: "150000" }), staff.userId]);
  await query(`INSERT INTO owner_statement_lines(org_id,statement_id,line_type,description,amount_minor)
    VALUES($1,$2,'rent','Synthetic home',1250000),($1,$2,'management_fee','Synthetic original',243750)`, [ORG_ID, old]);
  others.push(old);
  const originalDetail = await statementDetail(staff, old);
  assert.ok(originalDetail);
  assert.deepEqual(feeRow(grouping.statementGroups(originalDetail.lines, originalDetail.statement, "en")), [["Synthetic original", "243750", null]]);
  const both = await combined();
  await pay(both.lease, 12500, `${both.month}-05`);
  const { id } = await issue(both);
  const definition = async () => (await query(`SELECT pg_get_functiondef(oid) AS body, proowner, proacl, proconfig, prosecdef, provolatile
    FROM pg_proc WHERE oid='app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure`)).rows[0];
  const documents = () => withClient(async db => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [staff.userId, ORG_ID]);
      return (await db.query<{ doc: string }>(`SELECT app.statement_document(id,'staff',$2,mode)::text AS doc
        FROM unnest($1::uuid[]) id CROSS JOIN unnest(ARRAY['list','detail','history','roster']) mode ORDER BY id,mode`, [others, staff.sessionId])).rows;
    } finally { await db.query("ROLLBACK"); }
  });
  const before = await documents(), original = await definition();
  assert.equal(before.length, others.length * 4);
  for (const { doc } of before) {
    assert.ok(doc && doc.includes('"feeKind"'));
    assert.doesNotMatch(doc, /feeHybridMode|feeFixedMinor/);
  }
  await query(readFileSync("scripts/rollback/" + file, "utf8"));
  try {
    assert.deepEqual(await documents(), before);
    assert.deepEqual(await shown(both, id), [["租金百分比 7.5%，加固定金額 TWD 1,500", "243800", null]]);
  } finally { await query(readFileSync("supabase/migrations/" + file, "utf8")); }
  assert.deepEqual(await definition(), original);
  await assert.rejects(withClient(async db => {
    try { await db.query(readFileSync("supabase/migrations/" + file, "utf8")); }
    finally { await db.query("ROLLBACK"); }
  }), /Expected one matching fee projection/);
  assert.deepEqual(await definition(), original);
  assert.deepEqual(await shown(both, id), [[combinedLabel, "243800", null]]);
});
