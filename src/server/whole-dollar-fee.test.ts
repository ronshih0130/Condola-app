import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { makeT } from "../i18n";
import { csvDocument, parseCsv } from "../lib/spreadsheet";
import { feeCases, percent } from "./fixtures/whole-dollar-fee";
import { managementFeeBig } from "./owner-net-ledger-rules";
import { buildStatementPdf } from "./pdf-docs";
import { calculateStatement, type IssuedFee } from "./statement-calculation";
import { s3StatementRows } from "./statement-format";
import { calculatedTerms, statementLines } from "./statement-groups";
import type { SettledBack } from "./statement-settled";
import { buildStatementDetail } from "./statement-version-detail";

for (const [name, rule, rent, fee] of feeCases) test(`MGT-59-AC4: ${name}`, () => {
  assert.equal(managementFeeBig(rule, BigInt(rent)), BigInt(fee));
});

const terms = { ...percent, name: "Management" };
const whole = { ...terms, rounding: 100 };
async function report(rents: string[], issued?: IssuedFee, back?: SettledBack, unit = 100, currency = "TWD") {
  const homes = rents.map((_, i) => ({ property_id: String(i), name: "Home " + i, currency, fee_unit: unit }));
  const payments = rents.map((amount_minor, id) => ({ id: String(id), property_id: String(id), amount_minor, is_deposit: false }));
  const client = { query: async (sql: string) => {
    if (sql.includes("FROM property_owners po")) return { rows: homes };
    if (sql.includes("FROM payments p JOIN leases")) return { rows: payments };
    if (sql.includes("current_user=session_user")) return { rows: [{ authenticated: false, owner: true }] };
    if (sql.includes("FROM public.owner_statements")) return { rows: [{ admitted: true, bypass: true, previous: null,
      collectors: { 0: "company", 1: "company" }, settled: back && { entries: [], back: [back] } }] };
    if (sql.includes("FROM payment_allocations a")) return { rows: payments.map(({ id, amount_minor }) => ({ id, payment_id: id,
      amount_minor, prior_minor: "0", lines: [{ charge_type: "rent", amount_minor, description: "" }] })) };
    if (sql.includes("FROM expenses")) return { rows: [] };
    if (sql.includes("FROM management_agreements")) return { rows: [{ ...terms, id: "active" }] };
    if (sql.includes("FROM public.ledger_transactions")) return { rows: [{ amount: "0", transfers: [] }] };
    throw new Error("Unexpected query");
  } } as unknown as Client;
  return calculateStatement(client, "org", "owner", "2095-02", issued);
}

test("MGT-59-AC4: 7.5% of two homes at 6,260 each is 939, not two fees of 470", async () => {
  const calc = await report(["626000", "626000"]);
  assert.equal(calc.fee, BigInt(93900));
  assert.deepEqual(statementLines(calc).map(line => line.amount), ["626000", "626000", "93900"]);
});

test("MGT-59-AC4: preview, issue detail, PDF text and a CSV round trip of the report rows agree", async () => {
  const calc = await report(["1250000"]);
  const detail = buildStatementDetail("s", calc), s = detail.snapshot;
  assert.deepEqual([calc.feeOffset.assessed, calc.feeOffset.applied, calc.closing], [BigInt(93800), BigInt(93800), "1156200"]);
  assert.deepEqual([s.company_rent_minor, s.management_fee_minor, s.closing_minor], ["1250000", "93800", "1156200"]);
  assert.deepEqual(detail.lines.map(l => [l.line_type, l.amount]), [["rent", "1250000"], ["management_fee", "93800"]]);
  assert.equal(detail.fee_rule?.rounding, 100);
  assert.ok(!("rounding" in calculatedTerms(calc)));
  const shown = s3StatementRows({ ...calc, expenses: calc.expenseTotal }, "zh-TW");
  const pdf = buildStatementPdf({ id: "s", orgId: "org", ownerName: "Owner", periodStart: s.period_start, periodEnd: s.period_end,
    ...calculatedTerms(calc), currency: s.currency, opening: s.opening_minor, rent: s.company_rent_minor, other: s.other_income_minor,
    fee: s.management_fee_minor, expenses: s.expenses_minor, payouts: s.payouts_minor, closing: s.closing_minor, headings: true,
    lines: detail.lines.map(l => ({ lineType: l.line_type, description: l.description, amount: l.amount })), addresses: [], audience: "owner" },
  "zh-TW", "gregorian", makeT("zh-TW"));
  const summary = pdf.blocks.find(b => b.kind === "rows");
  assert.deepEqual(summary?.kind === "rows" && summary.rows.map(r => r.value), shown.map(r => r.amount));
  assert.doesNotMatch(JSON.stringify(pdf), /rounding/);
  const csv = csvDocument(shown.map(r => [r.key, r.amount]));
  assert.deepEqual(parseCsv(csv).filter(r => r[1] !== "NT$0"), [
    ["company_rent", "NT$12,500"], ["management_fee", "−NT$938"], ["closing", "NT$11,562"],
  ]);
});

test("MGT-197-AC4: a correction uses the original rounding even when the active rate matches", async () => {
  const first = await report(["1250000"]);
  const old = await report(["1250000"], terms);
  assert.equal(old.fee, BigInt(93750));
  assert.ok(!("rounding" in buildStatementDetail("s", old).fee_rule!));
  assert.equal((await report(["1249867"], terms)).fee, BigInt(93740));
  assert.equal((await report(["1250000"], "unrecorded")).fee, BigInt(93750));
  const bare = await report(["1250000"], null);
  assert.equal(bare.fee, BigInt(0));
  assert.equal(buildStatementDetail("s", bare).fee_rule, null);
  const marked = await report(["1250000"], { name: null, rounding: 100 });
  assert.equal(marked.fee, BigInt(0));
  assert.deepEqual(buildStatementDetail("s", marked).fee_rule, { name: null, rounding: 100 });
  assert.equal((await report(["1250000"], whole)).fingerprint, first.fingerprint);
  assert.notEqual(old.fingerprint, first.fingerprint);
  const changed = await report(["1249867"], whole, undefined, 1);
  assert.equal(changed.fee, BigInt(93700));
  assert.equal(buildStatementDetail("s", changed).fee_rule?.rounding, 100);
});

test("MGT-59-AC4: USD marks its unit too, and a new TWD issue binds the policy even for an exact fee", async () => {
  const usd = await report(["1250000"], undefined, undefined, 1, "USD");
  assert.equal(usd.fee, BigInt(93750));
  assert.equal(buildStatementDetail("s", usd).fee_rule?.rounding, 1);
  const old = await report(["1200000"], terms), current = await report(["1200000"]);
  assert.equal(old.fee, current.fee);
  assert.notEqual(old.fingerprint, current.fingerprint);
});

test("MGT-236-AC12: return 1 and then 12,499 of rent under the original terms, never round the difference", async () => {
  for (const [rule, first, rest, total] of [[whole, "100", "93700", "93800"], [terms, "7", "93743", "93750"]] as const) {
    const back = (open: string): SettledBack => ({ id: "b", property_id: "0", property_name: "Home", collector: "company",
      month: "2095-01", open_minor: open, rule, rent_from: open, direct_minor: "0", before_release: false });
    const part = await report(["100"], undefined, back("1250000"));
    const last = await report(["1249900"], undefined, back("1249900"));
    const a = part.settled![0].fee_back_minor, b = last.settled![0].fee_back_minor;
    assert.deepEqual([a, b, String(BigInt(a) + BigInt(b))], [first, rest, total]);
    assert.equal(part.settledOpen![0].net, rule === whole ? "1156200" : "1156157");
    assert.equal(part.feeReturned, rule === whole ? undefined : "7");
    assert.equal(part.fee, -BigInt(first));
  }
});
