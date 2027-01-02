// MGT-236: what a sent move-out settlement takes from the deposit counts in the owner's report by itself. Every case goes through the real
// sending and the real issuing, on a disposable clone. Amounts are whole NT$; the fee is 10 % of rent unless a test says otherwise.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StatementDocument } from "../components/statement-document";
import { makeT } from "../i18n";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { query, svc, tx } from "./db";
import { DEPOSIT_BILLS_FLAG, finalizeSettlement } from "./deposit-settlement";
import { confirmPayment, dbCodeOf } from "./domain";
import { createExpense } from "./expenses";
import { bill, counted, type Figures, type Home, insert, issue, leave, left, type Months, newOwner, one, owns, pays, raw, receiveDeposit, refund, report, saved, setFee, settledHome,
  settlement, shows, staff, startSettledOwner, stored, TEN, topUp } from "./fixtures/settled-owner";
import { ORG_ID, USERS } from "./ids";
import { voidDepositTopup } from "./mf3-deposit-topup";
import { recordStatementVersion } from "./owner-net-ledger";
import { ownerReportCheck } from "./owner-report-check";
import { loadOwnerReport } from "./owner-report-v3";
import { statementPdfForSession } from "./pdf-download";
import { readReportLeft } from "./report-left-over";
import { collectSettledRent, ownerReportMarks } from "./statement-corrections";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!, NAME = "20261231235860_deposit_in_owner_report.sql";
const NOTHING: Figures = [0, 0, 0, 0, 0], DEADLOCK = "40P01";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, m: Months;

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  m = await startSettledOwner();
});
test.after(async () => { try { await db?.end(); await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

/** Rent of 20,000 and electricity of 1,200 on two bills, and a repair of 3,000 typed by hand; sent. */
async function sentHome(more: Parameters<typeof settledHome>[0] = {}, part: "company" | "owner" | undefined = "company") {
  const x = await settledHome(more), rent = await bill(x, m.last, ["rent", 20000]), power = await bill(x, m.last, ["utility", 1200]);
  await leave(x, m.today);
  const s = await settlement(x); await s.take(rent, power); await s.type("repair", 3000, part); saved(await s.send());
  return { x, s, rent, power };
}
/** The tenant of this home, with a login. */
async function tenantLogin(x: Home): Promise<Session> {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  await db.query("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT(id) DO NOTHING", [user]);
  await db.query("UPDATE contacts SET user_id=$1 WHERE id=$2", [user, x.tenant]);
  return { ...await decisionSession(db, user, "tenant"), leaseId: x.lease };
}
/** Another lease of the same house whose tenant pays `amount` of rent today. */
async function neighbour(x: Home, amount: number) {
  const other = await settledHome({ property: x.property, owner: x.owner, deposit: 0 }); await bill(other, m.now, ["rent", amount]); await pays(other, amount, m.today); return other;
}
const spend = (x: Home, amount: number) => createExpense(staff, { propertyId: x.property, unitId: x.unit, category: "repair", description: "Synthetic", amountText: String(amount), incurredOn: m.today, requestId: randomUUID() });
const openRent = async (x: Home) => (await raw(x)).ownerReport!.open.map(row => [row.ownerId, Number(row.rentMinor) / 100, Number(row.netMinor) / 100]);

test("case 1: rent with its fee, electricity without one, the company's repair not at all; it counts once", async () => {
  const owner = await syntheticOwner(db, ORG_ID, "Synthetic owner of case 1"); await setFee(owner.contact, TEN);
  const { x } = await sentHome({ owner: owner.contact });
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]); assert.equal(await left(x), 15800);
  assert.deepEqual(await issue(x.owner, m.next), NOTHING);
  // Each with a login of their own: the gateway refuses staff who ask as somebody else.
  for (const reader of [owner.session, await tenantLogin(x)]) {
    const seen = await raw(x, reader); assert.equal(seen.settlementId, (await raw(x)).settlementId, reader.kind); assert.equal(seen.ownerReport, undefined, reader.kind);
  }
});

test("case 2, 2b: a deposit that doesn't cover everything pays the owner's lines first; the rest, paid later, is the company's repair", async () => {
  const { x } = await sentHome({ deposit: 22000 });
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]); assert.equal(await left(x), -2200);
  await topUp(x, 2200, m.today); assert.deepEqual(await issue(x.owner, m.next), NOTHING); assert.equal(await left(x), 0);
});

test("case 3, 3b: rent that the deposit covers in part; what is paid later counts in the report of the month it came in, or in the next open one", async () => {
  const { x } = await sentHome({ deposit: 15000 });
  assert.deepEqual(await issue(x.owner, m.now), [15000, 0, 1500, 0, 13500]); assert.equal(await left(x), -9200);
  await topUp(x, 5000, m.today); assert.deepEqual(await issue(x.owner, m.next), [5000, 0, 500, 0, 4500]); assert.equal(await left(x), -4200);
  // Money received last month, when that month has no report yet, belongs to last month's report.
  const { x: y } = await sentHome({ deposit: 15000 });
  await topUp(y, 5000, `${m.last}-28`); assert.deepEqual(await issue(y.owner, m.last), [5000, 0, 500, 0, 4500]); assert.deepEqual(await issue(y.owner, m.now), [15000, 0, 1500, 0, 13500]);
});

test("two months open: an entry stands in the report of its own month alone, whichever report is made first", async () => {
  const home = async () => { const sent = await sentHome({ deposit: 15000 }); await topUp(sent.x, 5000, `${m.last}-28`); return sent; };
  const earlier: Figures = [5000, 0, 500, 0, 4500], own: Figures = [15000, 0, 1500, 0, 13500], months = async (x: Home) => (await raw(x)).ownerReport!.counts.map(line => line.months);
  const { x } = await home(), all = async () => [await shows(x.owner, m.last), await shows(x.owner, m.now), await shows(x.owner, m.next)];
  assert.deepEqual([await all(), await months(x)], [[earlier, own, NOTHING], [[m.last, m.now], [], []]]);
  // A closed month can still get its report (MGT-182-AC6), so closing it moves nothing that has counted.
  await query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2::date,$3)", [ORG_ID, `${m.last}-01`, USERS.admin]);
  try { assert.deepEqual([await all(), await months(x)], [[earlier, own, NOTHING], [[m.last, m.now], [], []]]); }
  finally { await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
  assert.deepEqual([await issue(x.owner, m.last), await issue(x.owner, m.now), await issue(x.owner, m.next)], [earlier, own, NOTHING]);
  const { x: y } = await home(); assert.deepEqual([await issue(y.owner, m.now), await issue(y.owner, m.last), await issue(y.owner, m.next)], [own, earlier, NOTHING]);
});
test("rent of an earlier month without a report, taken out today: it comes off once, in the next report that is made after the one that counts it, or together with it (AC12)", async () => {
  for (const first of ["last", "now"] as const) {
    const { x, s, rent } = await sentHome({ deposit: 15000 }); await topUp(x, 5000, `${m.last}-28`); await s.correct(() => s.change(rent, null));
    const earlier: Figures = [5000, 0, 500, 0, 4500], own: Figures = [0, 1200, 0, 0, 1200];
    assert.deepEqual([await shows(x.owner, m.last), await shows(x.owner, m.now), await openRent(x)], [earlier, own, []], first);
    const made = { [first]: await issue(x.owner, m[first]) }, other = first === "last" ? "now" : "last"; made[other] = await issue(x.owner, m[other]);
    // This month's report first: last month's is then the next open one, and has the rent and what was taken back of it.
    const early = first === "last"; assert.deepEqual([made.last, made.now, await openRent(x)], early ? [earlier, own, [[x.owner, 5000, 4500]]] : [NOTHING, own, []], first);
    await neighbour(x, 20000); assert.deepEqual([await issue(x.owner, m.next), await openRent(x)], [early ? [15000, 0, 1500, 0, 13500] : [20000, 0, 2000, 0, 18000], []], first);
  }
});
test("electricity and an owner's cost of an earlier month without a report, corrected today: the two reports come to the corrected amount, whichever is made first", async () => {
  for (const first of ["last", "now"] as const) {
    const x = await settledHome({ deposit: 0 }), power = await bill(x, m.last, ["utility", 1200]); await leave(x, m.today);
    const s = await settlement(x); await s.take(power); await s.type("repair", 3000, "owner"); saved(await s.send()); await topUp(x, 4200, `${m.last}-28`);
    await s.correct(async () => { await s.change(power, null); await s.change("repair", 1000); }); assert.deepEqual(await counted(x), { cost: 1000 });
    const months = async () => (await raw(x)).ownerReport!.counts.map(line => line.months);
    assert.deepEqual([await shows(x.owner, m.last), await shows(x.owner, m.now), await months()], [[0, 4200, 0, 0, 4200], NOTHING, [[m.last]]], first);
    const made = { [first]: await issue(x.owner, m[first]) }, other = first === "last" ? "now" : "last"; made[other] = await issue(x.owner, m[other]);
    assert.deepEqual([made.last, made.now], first === "last" ? [[0, 4200, 0, 0, 4200], [0, -3200, 0, 0, -3200]] : [[0, 1000, 0, 0, 1000], NOTHING], first);
    assert.deepEqual([await issue(x.owner, m.next), await months()], [NOTHING, [[m.last]]], first);
  }
});

test("case 3b, then money for the rest: electricity after the rent, the company's repair last and nowhere", async () => {
  const { x } = await sentHome({ deposit: 15000 }); await issue(x.owner, m.now);
  await topUp(x, 5000, m.today); await topUp(x, 1000, m.today); await topUp(x, 3200, m.today);
  assert.deepEqual(await counted(x), { rent: 20000, utility: 1200 }); assert.deepEqual(await issue(x.owner, m.next), [5000, 1200, 500, 0, 5700]);
});

test("case 4: corrected to 18,000: the next open report has 2,000 less rent and 200 less fee; the issued one stays", async () => {
  const { x, s, rent } = await sentHome(); await issue(x.owner, m.now);
  await neighbour(x, 20000); assert.deepEqual(await shows(x.owner, m.next), [20000, 0, 2000, 0, 18000]);
  await s.correct(() => s.change(rent, 18000));
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200], "issued");
  assert.deepEqual(await issue(x.owner, m.next), [18000, 0, 1800, 0, 16200]); assert.equal(await left(x), 17800); assert.deepEqual(await openRent(x), []);
  assert.deepEqual(await issue(x.owner, m.third), NOTHING, "once");
});

test("case 5: the owner holds the deposit: nothing is asked and nothing counts", async () => {
  const { x } = await sentHome({ keeper: "owner" }, undefined);
  assert.deepEqual(await issue(x.owner, m.now), NOTHING); assert.deepEqual(await counted(x), {}); assert.equal(await left(x), 15800);
});

test("case 6, 7, 7b: a cost the owner bore and a late fee on the bill count, without a management fee", async () => {
  const { x } = await sentHome({}, "owner"); assert.deepEqual(await issue(x.owner, m.now), [20000, 4200, 2000, 0, 22200]);
  for (const [deposit, other, gets, rest] of [[40000, 500, 18500, 16500], [20200, 200, 18200, -3300]]) {
    const y = await settledHome({ deposit }), one = await bill(y, m.last, ["rent", 20000], ["late_fee", 500]); await leave(y, m.today);
    const s = await settlement(y); await s.take(one); await s.type("repair", 3000, "company"); saved(await s.send());
    assert.deepEqual(await issue(y.owner, m.now), [20000, other, 2000, 0, gets], String(deposit)); assert.equal(await left(y), rest);
  }
});

test("case 8, 8b: the owner's own cost is paid by it first; when an earlier report's rent had paid it, the owner gets the money", async () => {
  const cost = async (x: Home) => { await leave(x, m.today); const s = await settlement(x); await s.type("repair", 3000, "owner"); saved(await s.send()); };
  const x = await settledHome(); await spend(x, 3000); await cost(x);
  assert.deepEqual(await issue(x.owner, m.now), [0, 3000, 0, 3000, 0]);
  const y = await settledHome(); await neighbour(y, 10000); await spend(y, 3000); assert.deepEqual(await issue(y.owner, m.now), [10000, 0, 1000, 3000, 6000]);
  await cost(y); assert.deepEqual(await issue(y.owner, m.next), [0, 3000, 0, 0, 3000]);
});

/** Case 9: the deposit had paid 15,000 of the rent; a correction takes the rent out, and the tenant pays the bill after all. */
async function rentOut(fee: Parameters<typeof newOwner>[0] = TEN) {
  const sent = await sentHome({ deposit: 15000, fee }), first = await issue(sent.x.owner, m.now);
  return { ...sent, first, takeOut: () => sent.s.correct(() => sent.s.change(sent.rent, null)) };
}
test("case 9: rent taken out and paid by the tenant after all is the owner's once; until then it stands open in every report", async () => {
  const { x, first, takeOut } = await rentOut(); await takeOut();
  assert.deepEqual(first, [15000, 0, 1500, 0, 13500]); assert.equal(await left(x), 10800);
  assert.deepEqual((await report(x.owner, m.next)).settledOpen?.map(row => [row.rent, row.net, row.fee]), [["1500000", "1350000", true]]);
  assert.deepEqual(await issue(x.owner, m.next), [0, 1200, 0, 0, 1200]); assert.deepEqual(await openRent(x), [[x.owner, 15000, 13500]]);
  await pays(x, 20000, m.today);
  assert.deepEqual(await issue(x.owner, m.third), [5000, 0, 500, 0, 4500]); assert.deepEqual(await openRent(x), []); // 13,500 + 1,200 + 4,500 = 19,200
});
for (const [name, fee, then, last] of [
  ["3d: 10 % then, 8 % now", TEN, { kind: "percent", percent: "8" }, 4900], ["3e: 10 % then, 12 % now", TEN, { kind: "percent", percent: "12" }, 4100],
] as const) test(`case ${name}: the fee comes back as it was taken`, async () => {
  const { x, takeOut } = await rentOut(fee); await setFee(x.owner, then, m.next); await takeOut(); await issue(x.owner, m.next); await pays(x, 20000, m.today);
  const figures = await issue(x.owner, m.third); assert.deepEqual([figures[0], figures[4]], [5000, last]);
});
/** What the owner reads of a month: the page's own rows and headings, and those of the PDF that the page offers. */
async function ownerReads(session: Session, month: string) {
  const { reports: [found] } = await loadOwnerReport(session, month); assert.ok(found && !("unavailable" in found), "the owner can't open the report");
  // PLT-60: a LINE group of owners hears the sum this page leads with, and none when that is below zero.
  const lead = BigInt(found.row.closing), group = await one<{ sum: string | null }>("SELECT sum_minor::text AS sum FROM app.owner_report_shown($1)", [found.id]);
  assert.equal(found.row.calculationPolicy, "calc-s3-v1", "the page leads with a sum"); assert.equal(group.sum, lead < BigInt(0) ? null : String(lead), "the group's sum is the page's");
  const html = renderToStaticMarkup(React.createElement(StatementDocument, { v2: true, headings: true, t: makeT("zh-TW"), locale: "zh-TW", row: found.row, lines: found.lines }));
  const plain = (text: string) => text.replace(/<[^>]*>/g, ""), all = (from: string, tag: string) => [...from.matchAll(new RegExp(`<${tag}(?: [^>]*)?>(.*?)</${tag}>`, "g"))].map(row => row[1]);
  const pdf = await statementPdfForSession(session, found.id, found.row.versionId ?? "base"); assert.ok(pdf);
  const tables = pdf.blocks.flatMap(block => block.kind === "rows" ? [block] : []), texts = pdf.blocks.flatMap(block => block.kind === "text" ? block.lines : []);
  return { id: found.id, page: { headings: all(html, "caption").map(plain), rows: all(html, "tr").map(row => all(row, "td").map(plain)), open: all(html, "p").map(plain).filter(text => text.includes("退租結算已更正")) },
    pdf: { headings: tables.map(table => table.heading).filter(Boolean), rows: tables.flatMap(table => table.rows.map(row => [row.label, row.value])), open: texts.filter(text => text.includes("退租結算已更正")) } };
}
test("a fee below 0: issued, the same for the owner on the page and in the PDF, and the next report starts from it", async () => {
  const owner = await syntheticOwner(db, ORG_ID, "Synthetic reading owner"), reader: Session = { ...owner.session, locale: "zh-TW" }; await setFee(owner.contact, TEN);
  const { x, s, rent } = await sentHome({ deposit: 15000, owner: owner.contact }); assert.deepEqual(await issue(x.owner, m.now), [15000, 0, 1500, 0, 13500]);
  // 5 % from now on. The rent of 15,000 is taken out, and the house has 9,000 of rent: 450 of its own, 900 back.
  await setFee(x.owner, { kind: "percent", percent: "5" }, m.next); await s.correct(() => s.change(rent, null)); await neighbour(x, 9000);
  const seen = await shows(x.owner, m.next); assert.deepEqual(seen, [0, 1200, -450, 0, 1650]); assert.deepEqual(await issue(x.owner, m.next), seen);
  const { id, page, pdf } = await ownerReads(reader, m.next), house = (await one<{ name: string }>("SELECT name FROM properties WHERE id=$1", [x.property])).name;
  // Spec-Change: MGT-236-AC15: more of the fee comes back than is charged, so the rows are 「管理費退回」, and the sentence says that part was taken back.
  assert.deepEqual(page.rows, [["期初", "NT$13,500"], ["租金", "NT$0"], ["代收水電及其他費用", "NT$1,200"], ["管理費退回", "NT$450"], ["代墊", "NT$0"], ["公司已匯給屋主", "NT$0"], ["應匯（期末）", "NT$15,150"],
    [`${Number(m.last.slice(5))} 月租金（退租結算）`, "−NT$9,000"], [house, "NT$9,000"], ["電費（退租結算）", "NT$1,200"], ["已確認租金的 5%，減去退租結算更正後退回的 NT$900", "NT$450"]]);
  assert.deepEqual(page.headings, ["租金", "代收水電及其他費用", "管理費退回"]);
  assert.deepEqual(page.open, [`${house}的退租結算已更正，此份報表已扣回先前多計入的部分金額。租金尚有 NT$6,000 未扣回，將從之後的月報扣除，管理費也會一併調整。`]);
  assert.deepEqual(pdf, page, "the PDF has the page's rows, headings and sentence");
  const edges = async (statement: string) => { const row = await one<{ opening: string; closing: string }>("SELECT opening_balance_minor::text AS opening,closing_balance_minor::text AS closing FROM owner_statements WHERE id=$1", [statement]); return [Number(row.opening) / 100, Number(row.closing) / 100]; };
  assert.deepEqual(await edges(id), [13500, 15150]);
  // The other 6,000 with its 600, against 450 of the month's own.
  await neighbour(x, 9000); assert.deepEqual(await issue(x.owner, m.third), [3000, 0, -150, 0, 3150]); assert.deepEqual(await openRent(x), []);
  const last = await ownerReads(reader, m.third); assert.deepEqual(last.pdf, last.page); assert.deepEqual([last.page.open, await edges(last.id)], [[`${house}的退租結算已更正，此份報表已扣回先前多計入的金額。`], [15150, 18300]]);
});
test("AC15: a report that could take back nothing yet has only AC12's sentence, on the page and in the PDF", async () => {
  const owner = await syntheticOwner(db, ORG_ID, "Synthetic waiting owner"), reader: Session = { ...owner.session, locale: "zh-TW" }; await setFee(owner.contact, TEN);
  const { x, s, rent } = await sentHome({ deposit: 15000, owner: owner.contact }); await issue(x.owner, m.now); await s.correct(() => s.change(rent, null)); await issue(x.owner, m.next);
  const { page, pdf } = await ownerReads(reader, m.next), house = (await one<{ name: string }>("SELECT name FROM properties WHERE id=$1", [x.property])).name;
  assert.deepEqual(page.open, [`${house}的退租結算已更正。先前計入的租金尚有 NT$15,000 未扣回，將從之後的月報扣除，管理費也會一併調整。`]); assert.deepEqual(pdf, page);
});
test("a fixed monthly fee: nothing of it comes back", async () => {
  const { x, takeOut } = await rentOut({ kind: "fixed", amount: "1000" }); await takeOut();
  assert.deepEqual(await openRent(x), [[x.owner, 15000, 15000]]); assert.equal((await report(x.owner, m.next)).settledOpen?.[0].fee, false);
  const ordinary = (await issue(x.owner, m.next))[2]; await pays(x, 20000, m.today);
  // Spec-Change: MGT-197-AC8: "a fixed 1,000 in an empty month shows as 0". The month after the correction has no rent, only electricity.
  const figures = await issue(x.owner, m.third); assert.deepEqual([ordinary, figures[0], figures[2]], [0, 5000, 1000]);
});
test("a fixed monthly fee in a month whose rent is all taken back: nothing is deducted, and staff see the 1,000 that are left (MGT-62-AC2, MGT-197-AC8)", async () => {
  const { x, takeOut } = await rentOut({ kind: "fixed", amount: "1000" }); await takeOut(); await neighbour(x, 9000);
  const { rent, feeOffset } = await report(x.owner, m.next); assert.deepEqual([rent, feeOffset.assessed, feeOffset.applied, feeOffset.open].map(Number), [0, 100000, 0, 100000], "before it is issued");
  assert.deepEqual(await issue(x.owner, m.next), [0, 1200, 0, 0, 1200]); assert.deepEqual(await openRent(x), [[x.owner, 6000, 6000]]);
  const { id } = await one<{ id: string }>("SELECT id::text FROM owner_statements WHERE owner_contact_id=$1 AND period_start=$2::date", [x.owner, `${m.next}-01`]);
  const issued = await readReportLeft(staff, id); assert.ok(issued && issued !== "unreadable");
  assert.deepEqual(issued.lines.map(line => [line.expenseId, line.assessed, line.applied]), [[null, "100000", "0"]], "on the issued report");
  assert.equal((await ownerReportMarks(staff, m.next)).open[id], "100000", "on the list");
});
test("a percentage with a minimum: only what the report had taken above the minimum comes back", async () => {
  const { x, takeOut } = await rentOut();
  // The owner's page has no field for a minimum, so the rule is written here; the report keeps it in its copy.
  const y = await settledHome({ deposit: 15000 });
  await query("UPDATE fee_rules SET kind='hybrid',hybrid_mode='percent_with_minimum',minimum_minor=100000 WHERE id IN (SELECT fee_rule_id FROM management_agreements WHERE owner_contact_id=$1)", [y.owner]);
  const rent = await bill(y, m.last, ["rent", 20000]); await leave(y, m.today); const s = await settlement(y); await s.take(rent); saved(await s.send());
  assert.deepEqual(await issue(y.owner, m.now), [15000, 0, 1500, 0, 13500]); await s.correct(() => s.change(rent, null));
  assert.deepEqual(await openRent(y), [[y.owner, 15000, 14500]], "1,500 taken, and 1,000 is the least"); await takeOut(); assert.deepEqual(await openRent(x), [[x.owner, 15000, 13500]]);
});

test("rule 1: only rent of the same house takes it back, never another house of this owner or of a second owner", async () => {
  const { x, takeOut } = await rentOut(), second = await newOwner(), other = await settledHome({ owner: x.owner, deposit: 0 });
  await owns(other.property, second); await takeOut(); await bill(other, m.now, ["rent", 30000]); await pays(other, 30000, m.today);
  const both = [await issue(x.owner, m.next), await issue(second, m.next)];
  assert.deepEqual(both.map(figures => figures[0]), [30000, 30000], "nothing taken from the other house"); assert.deepEqual(await openRent(x), [[x.owner, 15000, 13500]]);
  assert.equal((await report(second, m.next)).settledOpen, undefined);
  await pays(x, 20000, m.today); assert.deepEqual((await issue(x.owner, m.third)).slice(0, 3), [5000, 0, 500]);
});

test("rule 5: sold between sending and correction: the difference belongs to the owner who got the money", async () => {
  const { x, takeOut } = await rentOut(), buyer = await newOwner();
  await query("UPDATE property_owners SET effective_to=$2::date WHERE property_id=$1", [x.property, m.today]); await owns(x.property, buyer, m.today); await takeOut();
  assert.deepEqual(await openRent(x), [[x.owner, 15000, 13500]]);
  assert.equal((await report(buyer, m.next)).settledOpen, undefined); assert.equal((await report(buyer, m.next)).settled, undefined);
  assert.deepEqual((await report(x.owner, m.next)).settledOpen?.map(row => row.rent), ["1500000"], "also without the house");
});

/** What 月結 of this month says about earlier reports of an owner. */
const asked = async (owner: string, month: string) => (await tx(staff.userId, client => ownerReportCheck(client, ORG_ID, month, { make: true, setFee: true }), { orgId: ORG_ID, environment: "live" }))
  .problems.filter(problem => problem.ownerId === owner).map(problem => [problem.kind, problem.month]);
test("a home sold after the sending: the next month's report doesn't fail, the entries wait, and 月結 asks for the month they belong to", async () => {
  const sold = async () => { const sent = await sentHome(); await settledHome({ owner: sent.x.owner, deposit: 0 }); // the owner keeps another home, without any money
    await query("UPDATE property_owners SET effective_to=$2::date WHERE property_id=$1", [sent.x.property, m.today]); return sent; };
  const { x } = await sold(); assert.deepEqual(await shows(x.owner, m.next), NOTHING); assert.deepEqual(await asked(x.owner, m.next), [["earlier", m.now]]);
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]); assert.deepEqual(await asked(x.owner, m.next), []);
  assert.deepEqual(await issue(x.owner, m.next), NOTHING, "once");
  // Everything taken out again in the same month: no money, so nothing to ask for.
  const { x: y, s, rent, power } = await sold(); await s.correct(async () => { await s.change(rent, null); await s.change(power, null); });
  assert.deepEqual([await counted(y), await asked(y.owner, m.next), await shows(y.owner, m.next)], [{}, [], NOTHING]);
});
test("two owners of one home: each report has the whole of it with that owner's own fee, and a correction reaches both once", async () => {
  const x = await settledHome(), second = await newOwner({ kind: "percent", percent: "5" }), rent = await bill(x, m.last, ["rent", 20000]), power = await bill(x, m.last, ["utility", 1200]);
  await owns(x.property, second); await leave(x, m.today); const s = await settlement(x); await s.take(rent, power); saved(await s.send());
  assert.deepEqual([await issue(x.owner, m.now), await issue(second, m.now)], [[20000, 1200, 2000, 0, 19200], [20000, 1200, 1000, 0, 20200]]);
  await neighbour(x, 20000); await s.correct(() => s.change(rent, 18000));
  assert.deepEqual([await issue(x.owner, m.next), await issue(second, m.next)], [[18000, 0, 1800, 0, 16200], [18000, 0, 900, 0, 17100]]);
  assert.deepEqual([await openRent(x), await issue(x.owner, m.third), await issue(second, m.third)], [[], NOTHING, NOTHING]);
});

/** The sending as the app before this one does it: it answers none of the new questions. */
async function sendBefore(s: Awaited<ReturnType<typeof settlement>>) {
  const f = await s.form();
  const answer = await svc(staff.userId, async client => {
    await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [ORG_ID]);
    return (await client.query<{ r: { status: string } }>("SELECT app.b011_send($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::bigint,$8::bigint,$9::int,$10::bigint) AS r",
      [ORG_ID, staff.sessionId, f.requestId, f.leaseId, f.settlementId, f.expectedRevision, f.expectedDepositMinor, f.expectedTotalDeductionMinor, f.expectedLineCount, f.expectedReceiptSourceRevision])).rows[0].r;
  });
  assert.equal(answer.status, "saved", JSON.stringify(answer));
}
test("rule 6, AC9: a version sent by the app before this one counts nothing; a correction counts only the difference", async () => {
  for (const [now, expected] of [[18000, [28000, 0, 2800]], [20000, [30000, 0, 3000]]] as const) {
    const x = await settledHome(), rent = await bill(x, m.last, ["rent", 20000]); await leave(x, m.today); await neighbour(x, 30000);
    const s = await settlement(x); await s.take(rent); await s.type("repair", 3000); await sendBefore(s);
    assert.deepEqual(await shows(x.owner, m.now), [30000, 0, 3000, 0, 27000], "nothing by itself");
    saved(await s.edit({ op: "begin_correction" })); await s.change(rent, now);
    const unanswered = await s.send(); assert.ok(!unanswered.ok && unanswered.reason === "owner_report" && unanswered.problem === "lines", JSON.stringify(unanswered));
    await s.change("repair", 3000, "company"); saved(await s.send());
    assert.deepEqual((await issue(x.owner, m.now)).slice(0, 3), expected, String(now));
  }
});

test("rule 7, AC13: nobody recorded as the owner on the day of sending: it counts for nobody, and an owner recorded later gets nothing", async () => {
  const { x } = await sentHome({ owner: null }); assert.equal((await raw(x)).ownerReport!.hasOwner, false);
  const owner = await newOwner(); await owns(x.property, owner); assert.deepEqual(await issue(owner, m.now), NOTHING);
});

test("AC11: without a recorded holder nothing is sent until staff answered; the answer stays with the settlement", async () => {
  const x = await settledHome({ keeper: null }), rent = await bill(x, m.last, ["rent", 20000]); await leave(x, m.today);
  const s = await settlement(x); await s.take(rent); const refused = await s.send();
  assert.ok(!refused.ok && refused.reason === "owner_report" && refused.problem === "keeper", JSON.stringify(refused)); assert.deepEqual(await counted(x), {});
  saved(await s.edit({ op: "set_keeper", keeper: "company" })); saved(await s.send()); assert.deepEqual(await counted(x), { rent: 20000 });
  await s.correct(() => s.change(rent, 18000)); assert.deepEqual(await counted(x), { rent: 18000 });
});

test("AC3, AC3a: a typed line without an answer stops the sending, and 租金 can't be chosen while a rent bill is open outside the settlement", async () => {
  const x = await settledHome(); await bill(x, m.last, ["rent", 20000]); await leave(x, m.today);
  const s = await settlement(x); await s.type("november", 20000);
  const problems = async () => { const r = await s.send(); assert.ok(!r.ok && r.reason === "owner_report", JSON.stringify(r)); return r.lines.map(line => line.problem); };
  assert.deepEqual(await problems(), ["part"]); await s.change("november", 20000, "rent"); assert.deepEqual(await problems(), ["open_bill"]);
  await s.change("november", 20000, "company"); saved(await s.send()); assert.deepEqual(await counted(x), {});
});

// Rule 10 (AC1a): no recorded deposit. What the tenant pays under 租客應補 counts as an ordinary payment of the same bill does.
test("rule 10 (a): no deposit: the owner's two reports are the same as with two ordinary payments of that bill", async () => {
  const twice = async (settle: boolean) => {
    const x = await settledHome({ deposit: 0 }), one = await bill(x, m.last, ["rent", 20000], ["utility", 1200]); await leave(x, m.today);
    if (settle) { const s = await settlement(x); await s.take(one); saved(await s.send()); assert.deepEqual(await shows(x.owner, m.now), NOTHING, "nothing came in yet"); }
    const pay = (amount: number) => settle ? topUp(x, amount, m.today) : pays(x, amount, m.today);
    await pay(12000); const first = await issue(x.owner, m.now); await pay(9200); return [first, await issue(x.owner, m.next)];
  };
  const settled = await twice(true);
  assert.deepEqual(settled, await twice(false)); assert.deepEqual(settled, [[12000, 0, 1200, 0, 10800], [8000, 1200, 800, 0, 8400]]);
});
test("case 3f: no deposit, deductions of 24,200 and 5,000 paid: rent of 5,000 with its fee; nobody is asked who holds a deposit", async () => {
  const { x } = await sentHome({ deposit: 0, keeper: null }); await topUp(x, 5000, m.today);
  assert.deepEqual(await issue(x.owner, m.now), [5000, 0, 500, 0, 4500]); assert.equal(await left(x), -19200);
});
test("rule 10 (c): agreed but not confirmed yet is not \"no deposit\": once it is recorded, only the difference counts", async () => {
  const { x, s } = await sentHome({ deposit: 40000, received: 0 }); await topUp(x, 5000, m.today); assert.deepEqual(await issue(x.owner, m.now), [5000, 0, 500, 0, 4500]);
  await receiveDeposit(x, 40000); await s.correct(async () => {});
  assert.deepEqual(await issue(x.owner, m.next), [15000, 1200, 1500, 0, 14700]); assert.deepEqual(await counted(x), { rent: 20000, utility: 1200 });
});

/** The tenant of this lease pays to the owner's own account. */
async function paidToOwner(deposit = 0) {
  await setOwnerPaymentFlags(db, true);
  const owner = await syntheticOwner(db, ORG_ID, "Synthetic collecting owner"); await setFee(owner.contact, TEN);
  const x = await settledHome({ deposit, owner: owner.contact }); await selectOwnerAccount(db, ORG_ID, x.property, x.lease, owner.contact); return { x, owner };
}
test("rule 10 (b), 11: where the owner collects: the same report as with an ordinary payment there", async () => {
  try {
    const once = async (settle: boolean) => {
      const { x, owner } = await paidToOwner(), one = await bill(x, m.last, ["rent", 20000], ["utility", 1200]); await leave(x, m.today);
      if (settle) { const s = await settlement(x); await s.take(one); saved(await s.send()); await topUp(x, 21200, m.today); }
      else {
        const payment = await insert(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
          VALUES($1,$2,$3,$4,'TWD',2120000,$5,'bank_transfer','submitted','tenant_portal',$6,'12345')`, [ORG_ID, x.property, x.lease, x.tenant, m.today, USERS.tenant]);
        const listed = await ownerPendingPayments(owner.session, payment); assert.ok(listed.state === "ready" && listed.rows[0]?.preview, JSON.stringify(listed));
        assert.deepEqual(await decideOwnerPayment(owner.session, "confirm", { paymentId: payment, version: listed.rows[0].preview.version }, { confirm: confirmPayment }), { ok: true });
      }
      const c = await report(x.owner, m.now); return { direct: String(c.directRent), figures: await issue(x.owner, m.now), closing: String(c.closing), x };
    };
    const { x, ...settled } = await once(true), { x: _, ...ordinary } = await once(false); void _;
    assert.deepEqual(settled, ordinary); assert.equal(settled.direct, "2000000"); assert.equal(settled.figures[0], 0);
    assert.deepEqual(await counted(x), {}); assert.deepEqual((await raw(x)).ownerReport!.counts.map(line => [line.direct, line.months]), [[true, []]]);
  } finally { await setOwnerPaymentFlags(db, false); }
});
test("rule 11: 屋主負擔的費用 paid to the company pays the owner's cost; paid to the owner, that cost stays open", async () => {
  const costOpen = async (x: Home) => {
    await spend(x, 3000); await leave(x, m.today); const s = await settlement(x); await s.type("repair", 3000, "owner"); saved(await s.send()); await topUp(x, 3000, m.today);
    const c = await report(x.owner, m.now); return [Number(c.expenses[0].open) / 100, ...await issue(x.owner, m.now)];
  };
  assert.deepEqual(await costOpen(await settledHome({ deposit: 0 })), [0, 0, 3000, 0, 3000, 0]);
  try { assert.deepEqual(await costOpen((await paidToOwner()).x), [3000, 0, 0, 0, 0, 0]); } finally { await setOwnerPaymentFlags(db, false); }
});
test("rule 11: who received it stays as it was when the money was recorded, whatever the lease's account is afterwards", async () => {
  const { x } = await sentHome({ deposit: 0 }); await topUp(x, 5000, m.today);
  try {
    await setOwnerPaymentFlags(db, true); await selectOwnerAccount(db, ORG_ID, x.property, x.lease, x.owner); await topUp(x, 5000, m.today);
    assert.deepEqual((await query("SELECT collector FROM app.deposit_settlement_topups WHERE lease_id=$1 ORDER BY created_at", [x.lease])).rows.map(row => row.collector), ["company", "owner"]);
    assert.deepEqual(await counted(x), { rent: 5000 }); assert.equal(String((await report(x.owner, m.now)).directRent), "500000");
  } finally { await setOwnerPaymentFlags(db, false); }
});

// Rule 12 (AC1b): the owner holds the deposit and the tenant pays the rest to the company.
test("case 5b, 5c: the owner's deposit covers the lines first; only what comes after it and was paid to the company counts", async () => {
  for (const [deposit, paid, expected] of [[22000, 2200, NOTHING], [15000, 5000, [5000, 0, 500, 0, 4500]]] as const) {
    const { x } = await sentHome({ deposit, keeper: "owner" }); assert.deepEqual(await counted(x), {}, "nothing before it is paid");
    await topUp(x, paid, m.today); assert.deepEqual(await issue(x.owner, m.now), expected, String(deposit));
  }
});
test("rule 12: every typed line is asked for as soon as the deductions are more than the owner holds, also after a correction", async () => {
  const x = await settledHome({ deposit: 22000, keeper: "owner" }), rent = await bill(x, m.last, ["rent", 20000]); await leave(x, m.today);
  const s = await settlement(x); await s.take(rent); await s.type("lamp", 1000); await s.type("door", 1000); saved(await s.send()); assert.notEqual((await raw(x)).ownerReport!.parts, true);
  saved(await s.edit({ op: "begin_correction" })); await s.change("door", 1500); assert.equal((await raw(x)).ownerReport!.parts, true);
  const refused = await s.send(); assert.ok(!refused.ok && refused.reason === "owner_report" && refused.problem === "lines", JSON.stringify(refused)); assert.equal(refused.lines.length, 2);
  await s.change("lamp", 1000, "owner"); await s.change("door", 1500, "company"); saved(await s.send()); await topUp(x, 500, m.today); assert.deepEqual(await counted(x), {}, "the company's line is the last");
});

const marks = async (x: Home) => (await ownerReportMarks(staff, m.now)).rent!.filter(row => row.leaseId === x.lease).map(row => Number(row.netMinor) / 100);
const collect = async (x: Home, net: number, requestId: string = randomUUID()) =>
  (await collectSettledRent(staff, { settlementId: (await raw(x)).settlementId, ownerId: x.owner, netMinor: String(net * 100), collectedOn: m.today, note: "Synthetic", requestId })).state;
test("記錄已收取: the whole rest once; no later report takes it again, and a new correction starts from there", async () => {
  const { x, s, rent, takeOut } = await rentOut(); await takeOut(); assert.deepEqual(await marks(x), [13500]);
  const request = randomUUID(); assert.equal(await collect(x, 13000), "changed"); assert.equal(await collect(x, 13500, request), "recorded"); assert.equal(await collect(x, 13500, request), "recorded", "the same press again");
  assert.equal(await collect(x, 13500), "changed"); assert.deepEqual([await marks(x), await openRent(x)], [[], []]);
  assert.equal((await one<{ n: number }>("SELECT count(*)::int AS n FROM app.deposit_report_collections WHERE owner_contact_id=$1", [x.owner])).n, 1);
  assert.deepEqual(await issue(x.owner, m.next), [0, 1200, 0, 0, 1200]);
  // The rent back in the settlement: the deposit covers 15,000 of it again, and the electricity no longer.
  await s.correct(() => s.take(rent)); await neighbour(x, 1000); assert.deepEqual((await issue(x.owner, m.third)).slice(0, 3), [16000, -1200, 1600]);
});
test("記錄已收取 by two people at once is recorded once", async () => {
  const { x, takeOut } = await rentOut(); await takeOut();
  assert.deepEqual((await Promise.all([collect(x, 13500), collect(x, 13500)])).sort(), ["changed", "recorded"]);
});
test("記錄已收取 and the next report: one that isn't issued takes nothing any more; an issued one stays, and only the rest can be recorded", async () => {
  const a = await rentOut(); await a.takeOut(); await neighbour(a.x, 5000);
  assert.deepEqual((await shows(a.x.owner, m.next)).slice(0, 2), [0, 1200]); assert.equal(await collect(a.x, 13500), "recorded"); assert.deepEqual((await shows(a.x.owner, m.next)).slice(0, 2), [5000, 1200]);
  const b = await rentOut(); await b.takeOut(); await neighbour(b.x, 5000); assert.deepEqual((await issue(b.x.owner, m.next)).slice(0, 3), [0, 1200, 0]);
  assert.equal(await collect(b.x, 13500), "changed"); assert.deepEqual(await marks(b.x), [9000]); assert.equal(await collect(b.x, 9000), "recorded");
});

/** What a report says now: its newest version. */
const newest = async (owner: string, month: string): Promise<Figures> => {
  const { s } = await one<{ s: Record<string, string> }>(`SELECT d.detail->'snapshot' AS s FROM owner_statements r JOIN app.owner_statement_details d ON d.org_id=r.org_id AND d.statement_id=r.id
    LEFT JOIN app.b014_statement_versions v ON v.org_id=d.org_id AND v.id=d.version_id WHERE r.owner_contact_id=$1 AND r.period_start=$2::date ORDER BY coalesce(v.version_no,1) DESC LIMIT 1`, [owner, `${month}-01`]);
  const [rent, other, fee, costs] = ["company_rent_minor", "other_income_minor", "management_fee_minor", "expenses_minor"].map(key => Number(s[key]) / 100);
  return [rent, other, fee, costs, rent + other - fee - costs];
};
/** 更正屋主報表, and what the report says then. */
const redo = async (owner: string, month: string) => {
  const { id } = await one<{ id: string }>("SELECT id::text FROM owner_statements WHERE owner_contact_id=$1 AND period_start=$2::date", [owner, `${month}-01`]);
  const answer = await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "Synthetic" }); assert.equal(answer.state, "recorded", JSON.stringify(answer));
  return newest(owner, month);
};
for (const when of ["before", "after"] as const) for (const twice of [false, true])
  test(`記錄已收取 ${when} the next report${twice ? ", then the settlement is corrected again" : ""}: 更正屋主報表 of either month takes nothing back a second time`, async () => {
    const { x, s, rent } = await sentHome({ deposit: 15000 }), last: Figures = [5000, 0, 500, 0, 4500]; await topUp(x, 5000, `${m.last}-28`); assert.deepEqual(await issue(x.owner, m.last), last);
    await s.correct(() => s.change(rent, null)); assert.deepEqual(await openRent(x), [[x.owner, 5000, 4500]]);
    // The rent put back is 20,000 and counts afresh; the electricity is no longer covered.
    const now: Figures = when === "before" && twice ? [20000, 0, 2000, 0, 18000] : [0, 1200, 0, 0, 1200], next: Figures = when === "after" && twice ? [20000, -1200, 2000, 0, 16800] : NOTHING;
    if (when === "after") assert.deepEqual(await issue(x.owner, m.now), now);
    assert.equal(await collect(x, 4500), "recorded"); if (twice) await s.correct(() => s.take(rent));
    if (when === "before") assert.deepEqual(await issue(x.owner, m.now), now);
    for (const month of [m.now, m.last, m.now]) assert.deepEqual(await redo(x.owner, month), month === m.last ? last : now, month);
    assert.deepEqual(await issue(x.owner, m.next), next); assert.deepEqual([await redo(x.owner, m.last), await redo(x.owner, m.now), await redo(x.owner, m.next), await openRent(x)], [last, now, next, []]);
  });
test("random orders of reports, 更正屋主報表, corrections, 記錄已收取 and voided entries, two owners: every entry is in the reports or collected, exactly once", async () => {
  const pick = <T,>(list: readonly T[]) => list[randomInt(list.length)], months = [m.last, m.now, m.next];
  for (let round = 0; round < 6; round++) {
    const x = await settledHome({ deposit: 40000, received: 3000 }), second = await newOwner(), owners = [x.owner, second]; await owns(x.property, second); await leave(x, m.today);
    const s = await settlement(x); await s.type("rent", 8000, "rent"); await s.type("owner", 2000, "owner"); await s.type("company", 2000, "company"); saved(await s.send());
    const early = 1000 * pick([5, 7]), log = [`entry ${early} last month`], made = new Map(owners.map(owner => [owner, [] as string[]])); let others = 0; await topUp(x, early, `${m.last}-28`);
    /** Entries with too much of them in reports and collected; at the end also those with too little. */
    const wrong = async (owner: string, end: boolean) => (await query(`SELECT e.kind,e.amount_minor::text AS entry,h.held::text,c.got::text FROM app.deposit_report_entries e
      CROSS JOIN LATERAL (SELECT coalesce(sum(r.amount_minor),0) AS held FROM app.deposit_report_held($1::uuid,e.id,$3::uuid) r) h
      CROSS JOIN LATERAL (SELECT coalesce(sum(k.rent_minor),0) AS got FROM app.deposit_report_collections k WHERE k.org_id=$1 AND k.entry_id=e.id AND k.owner_contact_id=$3) c
      WHERE e.org_id=$1 AND e.lease_id=$2 AND CASE WHEN $4::boolean THEN h.held-c.got<>e.amount_minor ELSE abs(h.held)+c.got>abs(e.amount_minor) END`, [ORG_ID, x.lease, owner, end])).rows;
    const rest = (owner: string) => months.filter(month => !made.get(owner)!.includes(month));
    const make = async (owner: string, month: string) => { log.push(`${owner === second ? 2 : 1} issues ${month}`); await issue(owner, month); made.get(owner)!.push(month); };
    const again = async (owner: string, month: string) => { log.push(`${owner === second ? 2 : 1} redoes ${month}`); await redo(owner, month); };
    for (let step = 0; step < 12; step++) {
      const what = step ? pick(["issue", "issue", "issue", "collect", "collect", "again", "again", "again", "correction", "entry", "void", "rent"]) : "correction", owner = pick(owners);
      if (what === "issue" && rest(owner).length) await make(owner, pick(rest(owner)));
      else if (what === "again" && made.get(owner)!.length) await again(owner, pick(made.get(owner)!));
      else if (what === "correction") { const part = step ? pick(["rent", "owner"]) : "rent", amount = 1000 * randomInt(1, step ? 9 : 5); log.push(`${part} ${amount}`); await s.correct(() => s.change(part, amount)); }
      else if (what === "entry" && await left(x) < 0) { const amount = 1000 * randomInt(1, 4), day = pick([m.today, `${m.last}-28`]); log.push(`entry ${amount} ${day}`); await topUp(x, amount, day); }
      else if (what === "void") {
        const standing = (await query<{ id: string; on: string }>(`SELECT t.id::text,t.received_on::text AS on FROM app.deposit_settlement_topups t WHERE t.lease_id=$1
          AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_topup_voids z WHERE z.topup_id=t.id) ORDER BY t.created_at`, [x.lease])).rows; if (!standing.length) continue;
        const gone = pick(standing); log.push(`void of ${gone.on}`);
        const answer = await voidDepositTopup(staff, { leaseId: x.lease, settlementId: (await raw(x)).settlementId, topupId: gone.id, requestId: randomUUID(), reason: "Synthetic" }); assert.ok(answer.ok, JSON.stringify(answer));
      }
      else if (what === "rent") { log.push("rent 2000"); others += 2000; await neighbour(x, 2000); }
      else if (what === "collect") {
        const open = (await openRent(x)).find(row => row[0] === owner); if (!open) continue;
        log.push(`${owner === second ? 2 : 1} pays ${open[2]}`);
        assert.equal((await collectSettledRent(staff, { settlementId: (await raw(x)).settlementId, ownerId: owner, netMinor: String(Number(open[2]) * 100), collectedOn: m.today, note: "Synthetic", requestId: randomUUID() })).state, "recorded", log.join(", "));
      }
      for (const each of owners) assert.deepEqual(await wrong(each, false), [], log.join(", "));
    }
    for (const owner of owners) { while (rest(owner).length) await make(owner, pick(rest(owner))); for (const month of months) await again(owner, month); }
    // Enough rent in the house for all that is still to be taken back.
    others += 200000; await neighbour(x, 200000); const all: { cost?: number; rent?: number } = await counted(x);
    for (const owner of owners) {
      await issue(owner, m.third); assert.deepEqual(await wrong(owner, true), [], log.join(", "));
      const sums = [0, 0, 0]; for (const month of [...months, m.third]) for (const [n, amount] of (await newest(owner, month)).slice(0, 3).entries()) sums[n] += amount;
      const got = Number((await one<{ n: string }>("SELECT coalesce(sum(rent_minor),0)::text AS n FROM app.deposit_report_collections WHERE owner_contact_id=$1", [owner])).n) / 100, rent = (all.rent ?? 0) + others + got;
      assert.deepEqual(sums, [rent, all.cost ?? 0, rent / 10], log.join(", "));
    }
    assert.deepEqual(await openRent(x), [], log.join(", "));
  }
});

test("更正屋主報表 keeps what the report took, once", async () => {
  const { x } = await sentHome(); await issue(x.owner, m.now); const id = (await one<{ id: string }>("SELECT id::text FROM owner_statements WHERE owner_contact_id=$1", [x.owner])).id;
  for (const reason of ["one", "two"]) assert.equal((await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason })).state, "recorded");
  assert.deepEqual(await stored(id), [20000, 1200, 2000, 0, 19200]); assert.deepEqual(await issue(x.owner, m.next), NOTHING);
  const versions = (await query<{ rent: string }>("SELECT detail#>>'{snapshot,rent_minor}' AS rent FROM app.owner_statement_details WHERE statement_id=$1", [id])).rows; assert.equal(versions.length, 3);
});

test("a report that the app before this one issued took nothing: the next report has the entry", async () => {
  const { x } = await sentHome();
  // What that app leaves behind: an issued report without a word about the settlement.
  await query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,opening_balance_minor,rent_received_minor,other_income_minor,management_fee_minor,expenses_minor,payouts_minor,closing_balance_minor)
    VALUES($1,$2,'TWD',$3::date,($3::date+interval '1 month - 1 day')::date,'issued',0,0,0,0,0,0,0)`, [ORG_ID, x.owner, `${m.now}-01`]);
  assert.deepEqual((await raw(x)).ownerReport!.counts.map(line => line.months), [[m.next], [m.next], []]);
  assert.deepEqual(await issue(x.owner, m.next), [20000, 1200, 2000, 0, 19200]);
});

test("random orders of receipts, refunds, entries and corrections: what has counted is always the lines, in their order, that the money still there covers", async () => {
  const pick = <T,>(list: readonly T[]) => list[randomInt(list.length)];
  for (let round = 0; round < 8; round++) {
    // An entry is refused while the tenant owes nothing; one above what is owed is stored.
    let deposit = 1000 * randomInt(1, 12), out = 0, back = 0; const log: string[] = [`deposit ${deposit}`];
    const amounts = { rent: 1000 * randomInt(1, 9), owner: 1000 * randomInt(1, 5), company: 1000 * randomInt(1, 5) };
    const x = await settledHome({ deposit: 40000, received: deposit }); await leave(x, m.today); const s = await settlement(x);
    for (const part of ["company", "owner", "rent"] as const) await s.type(part, amounts[part], part); saved(await s.send());
    const check = async () => {
      const covered = Math.min(amounts.rent + amounts.owner + amounts.company, Math.max(0, deposit - out + back)), rent = Math.min(covered, amounts.rent), cost = Math.min(covered - rent, amounts.owner);
      assert.deepEqual(await counted(x), { ...cost && { cost }, ...rent && { rent } }, log.join(", "));
      assert.equal(await left(x), deposit - amounts.rent - amounts.owner - amounts.company - out + back, log.join(", "));
    };
    await check();
    for (let step = 0; step < 9; step++) {
      const due = await left(x), what = pick(["receipt", "refund", "entry", "entry", "correction", "correction"]);
      if (what === "receipt" && deposit < 38000) { const more = 1000 * randomInt(1, 3); await receiveDeposit(x, more); deposit += more; await s.correct(async () => {}); log.push(`receipt ${more}`); }
      else if (what === "refund" && due > 0) { const amount = pick([due, Math.min(due, 1000)]); await refund(x, amount, m.today); out += amount; log.push(`refund ${amount}`); }
      else if (what === "entry" && due < 0) { const amount = 1000 * randomInt(1, 6); await topUp(x, amount, m.today); back += amount; log.push(`entry ${amount}`); }
      else if (what === "correction") { const part = pick(["rent", "owner", "company"] as const), amount = 1000 * randomInt(1, 9); await s.correct(() => s.change(part, amount)); amounts[part] = amount; log.push(`${part} ${amount}`); }
      else continue;
      await check();
    }
  }
});

/** One side of two that press at the same time, with the database's own code when it was refused. */
const side = async <T,>(work: () => Promise<T>) => work().then(value => ({ value, code: undefined as string | undefined }), (error: unknown) => ({ value: undefined, code: dbCodeOf(error) ?? String(error) }));
/** Again as long as only the moment was wrong, as the page tells staff. */
const again = async <T,>(work: () => Promise<T>) => { for (;;) { const r = await side(work); assert.notEqual(r.code, DEADLOCK); if (r.code === undefined) return r.value as T; assert.ok(["40001", "55P03"].includes(r.code), r.code); } };
test("two sessions: a report issued while a settlement is sent, corrected or paid: no circle, and every amount is in exactly one report", async () => {
  for (let round = 0; round < 4; round++) {
    const x = await settledHome({ deposit: 15000 }), rent = await bill(x, m.last, ["rent", 20000]); await leave(x, m.today);
    const s = await settlement(x); await s.take(rent); const form = await s.form();
    await Promise.all([again(async () => saved(await finalizeSettlement(staff, form))), again(() => issue(x.owner, m.now))]);
    await Promise.all([again(() => topUp(x, 3000, m.today)), again(() => issue(x.owner, m.next))]);
    const figures = [await issue(x.owner, m.now), await issue(x.owner, m.next), await issue(x.owner, m.third)];
    assert.equal(figures.reduce((sum, row) => sum + row[0], 0), 18000, JSON.stringify(figures)); assert.equal(figures.reduce((sum, row) => sum + row[2], 0), 1800);
  }
});

test("nobody reads or writes the entries directly, and 維修 can't read or record what is open", async () => {
  for (const table of ["deposit_report_entries", "deposit_report_offsets", "deposit_report_collections"]) for (const role of ["anon", "authenticated", "service_role"])
    assert.equal((await one<{ may: boolean }>(`SELECT has_table_privilege($1,'app.${table}','SELECT,INSERT,UPDATE,DELETE') AS may`, [role])).may, false, `${role} ${table}`);
  const as = (sql: string, values: unknown[]) => tx(USERS.maintenance, client => client.query(sql, values), { orgId: ORG_ID, environment: "live" });
  const denied = (error: unknown) => dbCodeOf(error) === "42501" || /forbidden/.test(String(error));
  await assert.rejects(as("SELECT * FROM app.deposit_report_open($1,NULL,NULL)", [ORG_ID]), denied);
  await assert.rejects(as("SELECT app.collect_deposit_report($1,$2,$2,100,current_date,'Synthetic',$2)", [ORG_ID, randomUUID()]), denied);
});

test("with the switch for bills closed again, what has counted stays in the report", async () => {
  const { x } = await sentHome(), before = await counted(x);
  await query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key=$1", [DEPOSIT_BILLS_FLAG]);
  try { assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]); assert.deepEqual(await counted(x), before); }
  finally { await query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key=$1", [DEPOSIT_BILLS_FLAG]); }
});

test("the undo refuses once something has counted for an owner", async () => {
  await assert.rejects(db.query(readFileSync(`scripts/rollback/${NAME}`, "utf8")), /entries count for owners; undoing would lose them/); await db.query("ROLLBACK");
});
