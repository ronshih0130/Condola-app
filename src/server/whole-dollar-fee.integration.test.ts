// MGT-59-AC4, MGT-197-AC4 and MGT-236-AC12 on a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { query, withClient } from "./db";
import { generateStatement } from "./domain";
import { bill, insert, issue, leave, one, pays, report, saved, settledHome, settlement, staff, startSettledOwner, type Months } from "./fixtures/settled-owner";
import { feeCases } from "./fixtures/whole-dollar-fee";
import { ORG_ID } from "./ids";
import { saveOwnerFee } from "./owner-fee";
import { recordStatementVersion } from "./owner-net-ledger";
import { managementFeeBig } from "./owner-net-ledger-rules";
import { statementPdfForSession } from "./pdf-download";
import { statementDetail } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, m: Months;
test.before(async () => {
  clone = await cloneTestDatabase();
  m = await startSettledOwner();
});
test.after(async () => { await clone?.cleanup(); });

const file = "20261231235895_whole_dollar_fee.sql";
// Earlier files leave issued reports in this database. Only this disposable copy forgets how they were rounded.
async function unmark() {
  for (const [table, column, value] of [["public.owner_statements", "fee_rule_snapshot", "fee_rule_snapshot - 'rounding'"],
    ["app.owner_statement_details", "detail", "detail #- '{fee_rule,rounding}'"]]) {
    await query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await query(`UPDATE ${table} SET ${column} = ${value}`);
    await query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
  }
}
test("MGT-59-AC4: undo restores the prior body exactly and replay preserves the function contract", async () => {
  const definition = () => one<{ prosrc: string; definition: string }>(`SELECT prosrc,proowner,proacl,provolatile,prosecdef,proconfig,pg_get_functiondef(oid) AS definition
    FROM pg_proc WHERE oid='app.deposit_report_fee(jsonb,numeric)'::regprocedure`);
  const back = () => one("SELECT md5(prosrc) AS body, proowner, proacl, pg_get_functiondef(oid) AS definition FROM pg_proc WHERE oid='app.deposit_report_back(uuid,uuid,uuid)'::regprocedure");
  const applied = await definition(), appliedBack = await back() as { body: string };
  await unmark();
  await query(readFileSync("scripts/rollback/" + file, "utf8"));
  assert.equal((await back() as { body: string }).body, "c653739ca1a48988f1646b6421f11411");
  const original = readFileSync("supabase/migrations/20261231235860_deposit_in_owner_report.sql", "utf8")
    .split("CREATE FUNCTION app.deposit_report_fee(")[1].split("AS $$")[1].split("$$;")[0];
  assert.deepEqual(await definition(), { ...applied, prosrc: original, definition: applied.definition.replace(applied.prosrc, original) });
  await query(readFileSync("supabase/migrations/" + file, "utf8"));
  assert.deepEqual(await definition(), applied);
  assert.deepEqual(await back(), appliedBack);
});

test("MGT-59-AC4 / MGT-236-AC12: SQL and TypeScript agree on each hand-worked fee", async () => {
  for (const [label, rule, rent, expected] of feeCases) {
    const row = await one<{ fee: string }>("SELECT app.deposit_report_fee($1::jsonb,$2::numeric)::text AS fee", [JSON.stringify(rule), rent]);
    assert.equal(row.fee, expected, label);
    assert.equal(String(managementFeeBig(rule, BigInt(rent))), row.fee, label);
  }
});

async function home() {
  const x = await settledHome({ deposit: 0, fee: { kind: "percent", percent: "7.5" } });
  await bill(x, m.now, ["rent", 12500]);
  await pays(x, 12500, m.today);
  return x;
}
async function correct(id: string, previewFingerprint?: string) {
  const result = await recordStatementVersion(staff, { statementId: id, reason: "Check rent", requestId: randomUUID(), previewFingerprint });
  assert.ok(result.state === "recorded");
  return one<{ fee: string; unit: string | null; closing: string }>(`SELECT d.detail#>>'{fee_rule,rounding}' AS unit, v.snapshot->>'management_fee_minor' AS fee,
    v.snapshot->>'closing_minor' AS closing FROM app.b014_statement_versions v JOIN app.owner_statement_details d
    ON d.org_id=v.org_id AND d.version_id=v.id WHERE v.org_id=$1 AND v.id=$2`, [ORG_ID, result.versionId]);
}

test("MGT-59-AC4: issue, stored amounts, offsets, visible detail, PDF and unchanged correction", async () => {
  const x = await home(), preview = await report(x.owner, m.now);
  assert.equal(preview.fee, BigInt(93800));
  const { statementId } = await generateStatement(staff, { ownerContactId: x.owner, month: m.now, previewFingerprint: preview.fingerprint });
  const stored = await one(`SELECT s.fee_rule_snapshot->>'rounding' AS unit, d.detail#>>'{fee_rule,rounding}' AS detail_unit,
    s.management_fee_minor::text AS fee, s.closing_balance_minor::text AS closing, a.applied_minor::text AS applied
    FROM owner_statements s JOIN app.owner_statement_details d ON d.org_id=s.org_id AND d.statement_id=s.id AND d.version_id IS NULL
    JOIN app.owner_statement_offsets a ON a.org_id=s.org_id AND a.statement_id=s.id AND a.version_id IS NULL AND a.expense_id IS NULL
    WHERE s.org_id=$1 AND s.id=$2`, [ORG_ID, statementId]);
  assert.deepEqual(stored, { unit: "100", detail_unit: "100", fee: "93800", closing: "1156200", applied: "93800" });
  const visible = await statementDetail(staff, statementId);
  assert.equal(visible?.statement.fee, "93800");
  assert.doesNotMatch(JSON.stringify(visible), /"rounding"/);
  const pdf = await statementPdfForSession(staff, statementId);
  assert.ok(pdf);
  const text = pdf.blocks.flatMap(b => b.kind === "rows" ? b.rows.map(r => r.value) : []);
  for (const amount of ["NT$12,500", "−NT$938", "NT$11,562"]) assert.ok(text.includes(amount), amount);
  assert.deepEqual(await correct(statementId, (await report(x.owner, m.now)).fingerprint), { unit: "100", fee: "93800", closing: "1156200" });
  // The app before this change can't work out this fee again, so the undo stops as long as such a report exists.
  await assert.rejects(withClient(async client => {
    try { await client.query(readFileSync("scripts/rollback/" + file, "utf8")); } finally { await client.query("ROLLBACK"); }
  }), /a report already uses the new rounding/);
});

async function oldIssue(owner: string) {
  const calc = await report(owner, m.now);
  return insert(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,
    rent_received_minor,management_fee_minor,closing_balance_minor,fee_rule_snapshot,issued_by,issued_at)
    VALUES ($1,$2,'TWD',$3,$4,'issued',1250000,93750,1156250,$5::jsonb,$6,now())`,
  [ORG_ID, owner, calc.start, calc.end, JSON.stringify({ kind: "percent", percent_bp: 750, name: calc.rule!.name }), staff.userId]);
}

test("MGT-197-AC4: an old issue with the same active rule keeps its cents through successive corrections", async () => {
  const x = await home(), id = await oldIssue(x.owner);
  assert.deepEqual(await correct(id), { unit: null, fee: "93750", closing: "1156250" });
  // An additional confirmed rent payment in the original period.
  const invoice = await bill(x, m.now, ["rent", 1]);
  const payment = await insert(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at)
    VALUES($1,$2,$3,'TWD',100,$4,'bank_transfer','confirmed','manager_entry',$5,$5,now())`, [ORG_ID, x.property, x.lease, m.today, staff.userId]);
  await query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor,created_by) VALUES($1,$2,$3,100,$4)", [ORG_ID, payment, invoice, staff.userId]);
  assert.deepEqual(await correct(id), { unit: null, fee: "93758", closing: "1156342" });
  assert.deepEqual(await one("SELECT management_fee_minor::text AS fee, fee_rule_snapshot ? 'rounding' AS marked FROM owner_statements WHERE org_id=$1 AND id=$2",
    [ORG_ID, id]), { fee: "93750", marked: false });
});

for (const [era, total, first, rest] of [["new", "93800", "100", "93700"], ["old", "93750", "7", "93743"]] as const) {
  test(`MGT-236-AC12: partial return against a ${era} report, including what the database still shows as open`, async () => {
    const x = await settledHome({ deposit: 12500, fee: { kind: "percent", percent: "7.5" } });
    const rent = await bill(x, m.last, ["rent", 20000]);
    await leave(x, m.today);
    const s = await settlement(x);
    await s.take(rent);
    saved(await s.send());
    if (era === "old") {
      // Write the detail through the normal correction path, using an unmarked original.
      assert.equal((await correct(await oldIssue(x.owner))).fee, total);
    } else await issue(x.owner, m.now);
    await s.correct(() => s.change(rent, null));
    const open = () => one(`SELECT open_minor::text AS rent,fee_back_minor::text AS fee
      FROM app.deposit_report_back($1,$2,NULL) WHERE property_id=$3`, [ORG_ID, x.owner, x.property]);
    assert.deepEqual(await open(), { rent: "1250000", fee: total });
    const next = await settledHome({ property: x.property, owner: x.owner, deposit: 0 });
    await bill(next, m.now, ["rent", 1]);
    await pays(next, 1, m.today);
    const partial = await report(x.owner, m.next);
    assert.equal(partial.settled?.find(r => r.from_earlier)?.fee_back_minor, first);
    await issue(x.owner, m.next);
    assert.deepEqual(await open(), { rent: "1249900", fee: rest });
  });
}

// The report holds the first lowering itself, so its rent and its fee are already without it. It must not be subtracted once more.
for (const [era, deposit, total] of [["new", 20000, "93800"], ["new", 19990, "93800"], ["old", 20000, "93750"]] as const) {
  test(`MGT-236-AC12: ${deposit} lowered to 12,500 before the ${era} report and withdrawn after it returns the whole fee`, async () => {
    const x = await settledHome({ deposit, fee: { kind: "percent", percent: "7.5" } });
    const rent = await bill(x, m.last, ["rent", 20000]);
    await leave(x, m.today);
    const s = await settlement(x);
    await s.take(rent);
    saved(await s.send());
    await s.correct(() => s.change(rent, 12500));
    if (era === "old") assert.equal((await correct(await oldIssue(x.owner))).fee, total);
    else await issue(x.owner, m.now);
    assert.equal((await report(x.owner, m.now)).rent, BigInt(1250000));
    await s.correct(() => s.change(rent, null));
    assert.deepEqual(await one(`SELECT sum(open_minor)::text AS rent, sum(fee_back_minor)::text AS fee, min(rent_from)::text AS "from"
      FROM app.deposit_report_back($1,$2,NULL) WHERE property_id=$3`, [ORG_ID, x.owner, x.property]), { rent: "1250000", fee: total, from: "1250000" });
    const next = await settledHome({ property: x.property, owner: x.owner, deposit: 0 });
    await bill(next, m.now, ["rent", 20000]);
    await pays(next, 20000, m.today);
    const later = await report(x.owner, m.next);
    assert.equal(later.settled?.filter(r => r.from_earlier).reduce((sum, r) => sum + BigInt(r.fee_back_minor), BigInt(0)), BigInt(total));
  });
}

test("MGT-59-AC4 / MGT-197-AC4: 7.5% of 12,500 plus 1,500 rounds once from 2,437.5 to 2,438", async () => {
  const x = await home();
  assert.deepEqual(await saveOwnerFee(staff, { ownerId: x.owner, kind: "both", percent: "7.5", amount: "1500" }), { ok: true });
  const preview = await report(x.owner, m.now);
  assert.equal(preview.rent, BigInt(1250000));
  assert.equal(preview.fee, BigInt(243800));
  const { statementId } = await generateStatement(staff, { ownerContactId: x.owner, month: m.now, previewFingerprint: preview.fingerprint });
  const stored = await one(`SELECT management_fee_minor::text AS fee, app.deposit_report_fee(fee_rule_snapshot, rent_received_minor)::text AS computed
    FROM owner_statements WHERE org_id=$1 AND id=$2`, [ORG_ID, statementId]);
  assert.deepEqual(stored, { fee: "243800", computed: "243800" });
  const visible = (await statementDetail(staff, statementId))!.statement;
  assert.deepEqual([visible.feeKind, visible.feeHybridMode, visible.feePercentBp, visible.feeFixedMinor, visible.fee],
    ["hybrid", "fixed_plus_percent", "750", "150000", "243800"]);
  assert.deepEqual(await correct(statementId), { unit: "100", fee: "243800", closing: "1006200" });
});
