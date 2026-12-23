import assert from "node:assert/strict";
import test from "node:test";
import { changedTerms, depositAfterStart, termsApplyFrom, termsProblems, type ImportedLeaseFacts, type ImportedTerms } from "./imported-lease-terms";

const facts = (over: Partial<ImportedLeaseFacts> = {}): ImportedLeaseFacts => ({
  rentMinor: 1200000, depositMinor: 2400000, startDate: "2025-05-01", endDate: "2027-04-30", dueDay: 5, version: "v", currency: "TWD",
  depositReason: null, today: "2026-12-22", entryMonth: "2026-10", rentMonths: [], billed: false, billedMonth: null,
  leftOn: null, plannedMoveOut: null, entryDay: "2026-10-20", depositHeld: true, depositDecides: true, otherLease: false, blocked: null, ...over,
});
const problems = (over: Partial<ImportedLeaseFacts>, next: Partial<ImportedTerms>) => {
  const f = facts(over);
  return termsProblems(f, { rentMinor: f.rentMinor, depositMinor: f.depositMinor, startDate: f.startDate, endDate: f.endDate, dueDay: f.dueDay, ...next });
};
const billed = { billed: true, billedMonth: "2027-01", rentMonths: ["2026-12", "2027-01"] };

test("MGT-201-AC2: before a bill every field can change; after one the start date can't", () => {
  const all = { rentMinor: 1350000, depositMinor: 2000000, startDate: "2025-06-01", endDate: "2027-05-31", dueDay: 28 };
  assert.deepEqual(problems({}, all), []);
  assert.deepEqual(problems(billed, { ...all, startDate: "2025-05-01" }), []);
  assert.deepEqual(problems(billed, all), [{ field: "startDate", why: "billed" }]);
  assert.deepEqual(problems({ leftOn: "2026-11-15" }, { startDate: "2026-11-16" }), [{ field: "startDate", why: "afterMoveOut" }]);
  assert.deepEqual(problems({ leftOn: "2026-11-15" }, { startDate: "2026-11-15" }), []);
});

test("MGT-201-AC2: the end date is not before the start, today, the newest billed month or a planned move-out", () => {
  assert.deepEqual(problems({}, { endDate: "2025-04-30" }), [{ field: "endDate", why: "beforeStart" }]);
  assert.deepEqual(problems({}, { startDate: "2027-05-01" }), [{ field: "endDate", why: "beforeStart" }]);
  assert.deepEqual(problems({}, { endDate: "2026-12-21" }), [{ field: "endDate", why: "beforeToday" }]);
  assert.deepEqual(problems({}, { endDate: "2026-12-22" }), []);
  // The newest billed month: any day of it, not only its last.
  assert.deepEqual(problems(billed, { endDate: "2026-12-31" }), [{ field: "endDate", why: "beforeBilled", month: "2027-01" }]);
  assert.deepEqual(problems(billed, { endDate: "2027-01-01" }), []);
  assert.deepEqual(problems({ plannedMoveOut: "2027-02-15" }, { endDate: "2027-02-14" }), [{ field: "endDate", why: "beforeMoveOut", on: "2027-02-15" }]);
  assert.deepEqual(problems({ plannedMoveOut: "2027-02-15" }, { endDate: "2027-02-15" }), []);
  // A lease already past its end can still get its rent corrected; the end date itself wasn't touched.
  assert.deepEqual(problems({ endDate: "2026-11-30" }, { rentMinor: 1300000 }), []);
  assert.deepEqual(problems({}, { endDate: null }), [{ field: "endDate", why: "date" }]);
  assert.deepEqual(problems({ endDate: null }, { rentMinor: 1300000 }), []);
  for (const endDate of ["2027-02-30", "2027-2-1", "x"]) assert.deepEqual(problems({}, { endDate }), [{ field: "endDate", why: "date" }]);
});

test("MGT-201-AC2: amounts are whole dollars and the payment day is 1 to 28", () => {
  for (const rentMinor of [0, -100, 1200050, NaN, Infinity]) assert.ok(problems({}, { rentMinor }).some(p => p.field === "rent"), String(rentMinor));
  assert.deepEqual(problems({ currency: "USD" }, { rentMinor: 120050 }), []);
  assert.deepEqual(problems({}, { depositMinor: 0 }), []);
  assert.deepEqual(problems({ rentMinor: 0, depositMinor: 0 }, { depositMinor: 100000 }), [{ field: "deposit", why: "amount" }]);
  for (const dueDay of [0, 29, 1.5]) assert.deepEqual(problems({}, { dueDay }), [{ field: "dueDay", why: "day" }]);
  assert.deepEqual(problems({ dueDay: 31 }, { rentMinor: 1300000 }), []);
});

test("MGT-201-AC4: which bills use the new value, and earlier months without a bill", () => {
  const from = (over: Partial<ImportedLeaseFacts>, start = "2025-05-01") => termsApplyFrom(facts(over), start);
  assert.deepEqual(from({}), { applies: "first", month: null, gaps: [] });
  assert.deepEqual(from({ rentMonths: ["2026-10", "2026-11"] }), { applies: "from", month: "2026-12", gaps: [] });
  assert.deepEqual(from({ rentMonths: ["2026-12", "2027-01"] }), { applies: "from", month: "2027-02", gaps: ["2026-10", "2026-11"] });
  assert.deepEqual(from({ rentMonths: ["2026-12"] }, "2026-11-15"), { applies: "from", month: "2027-01", gaps: ["2026-11"] });
  assert.deepEqual(from({ rentMonths: ["2026-09"] }), { applies: "from", month: "2026-10", gaps: [] });
  // Not the end date but the move-out ends the bills. A plan doesn't: the tenant may stay.
  assert.equal(from({ endDate: "2026-11-30", rentMonths: ["2026-12"] }).month, "2027-01");
  assert.equal(from({ plannedMoveOut: "2026-12-31", rentMonths: ["2026-12"] }).month, "2027-01");
  assert.deepEqual(from({ leftOn: "2026-12-31", rentMonths: ["2026-12"] }), { applies: "none", month: null, gaps: ["2026-10", "2026-11"] });
  assert.equal(from({ leftOn: "2027-01-10", rentMonths: ["2026-12"] }).month, "2027-01");
  assert.equal(from({ leftOn: "2026-09-30" }).applies, "none");
});

test("MGT-201-AC8: a new start date decides the deposit again, by the day of entry", () => {
  const after = (over: Partial<ImportedLeaseFacts>, startDate: string) => depositAfterStart(facts(over), facts({ ...over, startDate }));
  assert.equal(after({}, "2026-10-20"), "billed");
  assert.equal(after({}, "2026-10-19"), null, "still held");
  assert.equal(after({ depositHeld: false, startDate: "2027-01-01" }, "2026-01-01"), "held");
  assert.equal(after({ depositHeld: false, startDate: "2027-01-01" }, "2027-02-01"), null);
  assert.equal(after({ depositDecides: false }, "2027-01-01"), null);
  assert.equal(after({ depositMinor: 0 }, "2027-01-01"), null);
});

test("MGT-201: only real changes count", () => {
  assert.deepEqual(changedTerms(facts(), facts()), []);
  assert.deepEqual(changedTerms(facts(), facts({ endDate: null, dueDay: 6 })), ["endDate", "dueDay"]);
});
