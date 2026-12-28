import assert from "node:assert/strict";
import test from "node:test";
import { addMonths, firstNewMonth, lastWholeMonth, monthInBetween, monthsToChoose, newBills, restsOf, splitPayment, startsWithin, totalOf, undoneState, voidedToName,
  type OpenBill, type PlannedMonth, type PlannedPart } from "./prepaid-rent-rules";

const nt = (amount: number) => String(amount * 100);
const rent = (amount = 10_000): PlannedPart => ({ kind: "rent", state: "ready", amountMinor: nt(amount), sourceId: "lease", frequency: null });
const part = (kind: string, amount: number, sourceId: string, frequency: string | null = null): PlannedPart => ({ kind, state: "ready", amountMinor: nt(amount), sourceId, frequency });
const nothing = (kind: string, state = "not_applicable"): PlannedPart => ({ kind, state, amountMinor: null, sourceId: null, frequency: null });
/** One month as the planner answers: it doesn't know the bills made just before. */
const plan = (month: string, parts: PlannedPart[] = [], dueDate = `${month}-05`): PlannedMonth => {
  const all = [rent(), ...parts];
  return { month, dueDate, parts: all, totalMinor: all.reduce((sum, p) => sum + BigInt(p.amountMinor ?? "0"), BigInt(0)).toString() };
};
const months = (count: number, parts: (month: string) => PlannedPart[] = () => [], first = "2027-01") =>
  Array.from({ length: count }, (_, i) => addMonths(first, i)).map(month => plan(month, parts(month)));
const split = (amount: number, open: OpenBill[], planned: PlannedMonth[]) => splitPayment(nt(amount), open, newBills(planned));
const totals = (planned: PlannedMonth[]) => newBills(planned).map(bill => Number(bill.totalMinor) / 100);

test("months: over the end of a year, and only real ones", () => {
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2027-01", -1), "2026-12");
  assert.equal(addMonths("2027-01", 23), "2028-12");
  assert.throws(() => addMonths("2027-13", 1));
});

test("AC2: only months that lie wholly within the lease (case G)", () => {
  assert.equal(lastWholeMonth("2027-03-20"), "2027-02");
  assert.equal(lastWholeMonth("2027-03-31"), "2027-03");
  assert.equal(lastWholeMonth("2027-02-28"), "2027-02");
  assert.equal(lastWholeMonth("2028-02-28"), "2028-01", "a leap year has one more day");
  assert.equal(lastWholeMonth("2028-02-29"), "2028-02");
  assert.equal(lastWholeMonth("2027-01-15"), "2026-12");
  assert.equal(lastWholeMonth(null), null);
  assert.deepEqual(monthsToChoose("2027-01", "2027-03-20", "2027-01-03"), { months: ["2027-01", "2027-02"], leaseIsLimit: true });
});

test("AC2: at most twelve new bills; a lease that leaves no whole month offers none", () => {
  const day = "2027-01-03", year = monthsToChoose("2027-01", "2028-12-31", day);
  assert.equal(year.months.length, 12);
  assert.deepEqual([year.months[0], year.months[11], year.leaseIsLimit], ["2027-01", "2027-12", false]);
  assert.equal(monthsToChoose("2027-01", "2027-12-31", day).leaseIsLimit, false, "exactly twelve: the lease isn't what stops it");
  assert.deepEqual(monthsToChoose("2027-01", "2027-01-20", day), { months: [], leaseIsLimit: true });
  assert.deepEqual(monthsToChoose("2027-01", "2027-01-20", "2027-01-20"), { months: [], leaseIsLimit: true }, "the last day itself still counts");
  assert.equal(monthsToChoose("2027-01", null, day).months.length, 12);
});

test("case L: the tenant stays after the last day, so it sets no limit", () => {
  const stays = monthsToChoose("2027-01", "2026-11-30", "2027-01-03");
  assert.deepEqual([stays.months.length, stays.months[5], stays.leaseIsLimit], [12, "2027-06", false]);
  assert.equal(monthsToChoose("2027-02", "2027-01-20", "2027-01-21").months.length, 12, "from the day after");
});

test("AC2: the first new bill follows the last one; without any bill it's the current month", () => {
  assert.equal(firstNewMonth({ billed: [], voided: [] }, "2027-01"), "2027-01");
  assert.equal(firstNewMonth({ billed: [], voided: ["2026-08"] }, "2027-01"), "2027-01", "only a voided one: as without any");
  assert.equal(firstNewMonth({ billed: ["2026-12", "2027-01", "2026-11"], voided: [] }, "2026-12"), "2027-02");
});

test("AC7: a month in between that was never billed is found, whatever the order; before the first bill nothing is missing", () => {
  const between = (billed: string[], voided: string[] = []) => monthInBetween({ billed, voided }, "2027-01");
  assert.equal(between(["2027-01", "2026-10", "2026-12"]), "2026-11");
  assert.equal(between(["2026-12", "2027-01", "2027-01"]), null, "two bills for one month are no gap");
  assert.equal(between(["2026-12"]), null);
  assert.equal(between([]), null);
  assert.equal(between(["2026-12"], ["2026-08"]), null, "a voided month before the first bill opens no gap");
  assert.equal(between(["2026-10", "2027-01"], ["2026-12"]), "2026-11", "beside a voided one");
});

test("case M and AC2: a voided month doesn't stop the page; it is named, once, for twelve months", () => {
  const m = { billed: ["2026-10", "2026-12"], voided: ["2026-11"] };
  assert.deepEqual([monthInBetween(m, "2027-01"), firstNewMonth(m, "2027-01"), voidedToName(m, "2027-01")], [null, "2027-01", ["2026-11"]]);
  const last = { billed: ["2026-11"], voided: ["2026-12"] };
  assert.deepEqual([monthInBetween(last, "2027-01"), firstNewMonth(last, "2027-01"), voidedToName(last, "2027-01")], [null, "2027-01", ["2026-12"]], "the last month before the new ones");
  assert.deepEqual(voidedToName({ billed: ["2026-10", "2026-11"], voided: ["2026-11", "2026-10"] }, "2027-01"), [], "voided and made again");
  assert.deepEqual(voidedToName({ billed: ["2025-11"], voided: ["2025-12", "2026-01", "2026-03", "2026-02"] }, "2027-01"), ["2026-01", "2026-02", "2026-03"]);
  const now = { billed: ["2026-12"], voided: ["2027-01"] };
  assert.deepEqual([firstNewMonth(now, "2027-01"), voidedToName(now, "2027-01")], ["2027-01", []], "the current month is among the new ones, where the planner refuses it");
  const later = { billed: ["2026-12", "2027-02"], voided: ["2027-01"] };
  assert.deepEqual([monthInBetween(later, "2027-01"), firstNewMonth(later, "2027-01"), voidedToName(later, "2027-01")], [null, "2027-03", ["2027-01"]], "the current month, voided, with a later bill");
});

test("case A: 60,000 until June is six bills of 10,000, all paid", () => {
  const answer = split(60_000, [], months(6));
  assert.ok(typeof answer === "object");
  assert.equal(answer.totalMinor, nt(60_000));
  assert.deepEqual(answer.bills.map(bill => [bill.month, bill.paidMinor, bill.restMinor]),
    ["2027-01", "2027-02", "2027-03", "2027-04", "2027-05", "2027-06"].map(month => [month, nt(10_000), "0"]));
  assert.deepEqual(restsOf(answer), []);
});

test("cases D and E: a rest stays on June; an amount that ends in May is refused; one dollar too much is refused", () => {
  const rest = split(59_000, [], months(6));
  assert.ok(typeof rest === "object");
  assert.deepEqual(restsOf(rest), [{ month: "2027-06", restMinor: nt(1_000) }]);
  assert.equal(split(50_000, [], months(6)), "low");
  assert.ok(typeof split(50_001, [], months(6)) === "object", "June gets one dollar");
  assert.equal(split(60_001, [], months(6)), "high");
});

test("case F: electricity that is registered stands on the first new bill only", () => {
  const planned = months(6, () => [part("electricity", 800, "december")]);
  assert.deepEqual(totals(planned), [10_800, 10_000, 10_000, 10_000, 10_000, 10_000]);
  assert.equal(totalOf([], newBills(planned)), nt(60_800));
  const later = newBills(months(2, month => [part("electricity", 800, "december"), ...(month === "2027-02" ? [part("electricity", 500, "january")] : [])]));
  assert.deepEqual(later.map(bill => bill.totalMinor), [nt(10_800), nt(10_500)], "another registration comes with the first bill that may hold it");
  assert.deepEqual(later[1].usedUp.map(p => p.sourceId), ["december"]);
});

test("case H: a one-time charge stands once; a monthly charge stands on every bill", () => {
  const planned = months(6, month => month >= "2027-04" ? [part("other", 1_200, "cleaning", "one_time")] : [nothing("other")]);
  assert.deepEqual(totals(planned), [10_000, 10_000, 10_000, 11_200, 10_000, 10_000]);
  assert.deepEqual(totals(months(3, () => [part("other", 300, "parking", "monthly")])), [10_300, 10_300, 10_300]);
  assert.deepEqual(totals(months(2, () => [part("other", 300, "key"), part("other", 500, "card")])), [10_800, 10_000], "without a frequency it counts once, never twice");
});

test("AC3: the deposit stands on the first new bill only, beside the rent", () => {
  const bills = newBills(months(3, () => [part("deposit", 20_000, "lease"), nothing("electricity", "deferred")]));
  assert.deepEqual(bills.map(bill => bill.totalMinor), [nt(30_000), nt(10_000), nt(10_000)]);
  assert.deepEqual(bills[0].parts.map(p => p.kind), ["rent", "deposit"], "the lease is the source of both, and both stay");
});

test("AC3 and AC5: a month with a part to be checked, a wrong total, or months out of order give no bills", () => {
  assert.throws(() => newBills([plan("2027-01"), plan("2027-02", [nothing("other", "pending_confirmation")])]), /to check/);
  assert.throws(() => newBills([{ ...plan("2027-01"), totalMinor: nt(9_000) }]), /total/);
  assert.throws(() => newBills([plan("2027-01"), plan("2027-03")]), /in order/);
  assert.throws(() => newBills([{ ...plan("2027-01"), parts: [{ ...rent(), amountMinor: "1.5" }] }]), /amount/);
  assert.throws(() => newBills([{ ...plan("2027-01"), parts: [rent(), { ...part("deposit", 1, "x"), sourceId: null }], totalMinor: nt(10_001) }]), /source/);
});

test("case I: February is due before January's new bill, takes everything, and January would get nothing", () => {
  const planned = [plan("2027-01", [], "2027-02-04"), plan("2027-02", [part("other", 5_000, "repair", "one_time")], "2027-02-01")];
  assert.equal(split(11_000, [], planned), "low");
  const enough = split(16_000, [], planned);
  assert.ok(typeof enough === "object");
  assert.deepEqual(enough.bills.map(bill => bill.month), ["2027-02", "2027-01"]);
  assert.deepEqual(restsOf(enough), [{ month: "2027-01", restMinor: nt(9_000) }], "the rest isn't on the last month");
});

test("AC4: an open bill is paid first, with what is left on it; the total counts it", () => {
  const open: OpenBill[] = [{ id: "dec", month: "2026-12", dueDate: "2026-12-05", periodStart: "2026-12-01", balanceMinor: nt(4_000) }];
  const answer = split(24_000, open, months(2));
  assert.ok(typeof answer === "object");
  assert.deepEqual(answer.bills.map(bill => [bill.id, bill.paidMinor]), [["dec", nt(4_000)], [null, nt(10_000)], [null, nt(10_000)]]);
  assert.equal(split(14_000, open, months(2)), "low", "February would get nothing");
  assert.equal(split(24_001, open, months(2)), "high");
});

test("AC4: on the same day the earlier month goes first, a bill without a period last, and an open bill before a new one of the same month", () => {
  const day = "2027-02-05";
  const open: OpenBill[] = [{ id: "loose", month: null, dueDate: day, periodStart: null, balanceMinor: nt(100) },
    { id: "extra", month: "2027-02", dueDate: day, periodStart: "2027-02-01", balanceMinor: nt(200) }];
  const answer = split(20_300, open, [plan("2027-01", [], day), plan("2027-02", [], day)]);
  assert.ok(typeof answer === "object");
  assert.deepEqual(answer.bills.map(bill => bill.id ?? bill.month), ["2027-01", "extra", "2027-02", "loose"]);
});

test("the amount: whole, above zero, and at least one new bill", () => {
  for (const amount of ["0", "-1", "1.5", "", "abc"]) assert.throws(() => splitPayment(amount, [], newBills(months(1))), { key: "errors.amount" });
  assert.throws(() => splitPayment("100", [], []), /without a new bill/);
});

test("AC2: a first month that the lease doesn't fill isn't offered; no whole month left is said first", () => {
  assert.equal(startsWithin(monthsToChoose("2027-01", null, "2027-01-20").months, "2027-01-16"), true);
  assert.equal(startsWithin(monthsToChoose("2027-01", null, "2027-01-20").months, "2027-01-01"), false);
  assert.equal(startsWithin(monthsToChoose("2027-02", null, "2027-01-20").months, "2027-01-16"), false, "its first bill is there already");
  assert.equal(startsWithin(monthsToChoose("2027-01", "2027-01-25", "2027-01-20").months, "2027-01-16"), false, "sentence 20 instead");
});

test("what proves that nothing was saved: a code of PostgreSQL, but none about the connection, a shutdown or an unknown end", () => {
  for (const code of ["23514", "P0001", "40001", "40P01", "57014", "J3201"]) assert.equal(undoneState(code), true, code);
  for (const code of ["", "08006", "57P01", "40003", "EPIPE", "ECONNRESET"]) assert.equal(undoneState(code), false, code);
});
