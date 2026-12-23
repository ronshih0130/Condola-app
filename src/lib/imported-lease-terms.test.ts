import assert from "node:assert/strict";
import test from "node:test";
import { changedTerms, termsApplyFrom, termsProblems, type ImportedLeaseFacts, type ImportedTerms } from "./imported-lease-terms";

const facts = (over: Partial<ImportedLeaseFacts> = {}): ImportedLeaseFacts => ({
  rentMinor: 1200000, depositMinor: 2400000, startDate: "2025-05-01", endDate: "2027-04-30", dueDay: 5, version: "v", currency: "TWD",
  depositReason: null, today: "2026-12-22", entryMonth: "2026-10", rentMonths: [], billed: false, billedThrough: null, movedOutOn: null, blocked: null, ...over,
});
const problems = (over: Partial<ImportedLeaseFacts>, next: Partial<ImportedTerms>) => {
  const f = facts(over);
  return termsProblems(f, { rentMinor: f.rentMinor, depositMinor: f.depositMinor, startDate: f.startDate, endDate: f.endDate, dueDay: f.dueDay, ...next });
};
const billed = { billed: true, billedThrough: "2027-01-31", rentMonths: ["2026-12", "2027-01"] };

test("MGT-201-AC2: before a bill every field can change; after one the start date can't", () => {
  const all = { rentMinor: 1350000, depositMinor: 2000000, startDate: "2025-06-01", endDate: "2027-05-31", dueDay: 28 };
  assert.deepEqual(problems({}, all), []);
  assert.deepEqual(problems(billed, { ...all, startDate: "2025-05-01" }), []);
  assert.deepEqual(problems(billed, all), [{ field: "startDate", why: "billed" }]);
});

test("MGT-201-AC2: the end date is not before the start, today or the last billed day", () => {
  assert.deepEqual(problems({}, { endDate: "2025-04-30" }), [{ field: "endDate", why: "beforeStart" }]);
  assert.deepEqual(problems({}, { startDate: "2027-05-01" }), [{ field: "endDate", why: "beforeStart" }]);
  assert.deepEqual(problems({}, { endDate: "2026-12-21" }), [{ field: "endDate", why: "beforeToday" }]);
  assert.deepEqual(problems({}, { endDate: "2026-12-22" }), []);
  assert.deepEqual(problems(billed, { endDate: "2027-01-30" }), [{ field: "endDate", why: "beforeBilled", billedThrough: "2027-01-31" }]);
  assert.deepEqual(problems(billed, { endDate: "2027-01-31" }), []);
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

test("MGT-201-AC4: the first month that uses the new value, and earlier months without a bill", () => {
  const from = (over: Partial<ImportedLeaseFacts>, start = "2025-05-01") => termsApplyFrom(facts(over), start);
  assert.deepEqual(from({}), { from: "2026-10", earlier: [] });
  assert.deepEqual(from({}, "2027-02-15"), { from: "2027-02", earlier: [] });
  assert.deepEqual(from({ rentMonths: ["2026-10", "2026-11"] }), { from: "2026-12", earlier: [] });
  assert.deepEqual(from({ rentMonths: ["2026-12", "2027-01"] }), { from: "2027-02", earlier: ["2026-10", "2026-11"] });
  assert.deepEqual(from({ rentMonths: ["2026-09"] }), { from: "2026-10", earlier: [] });
  // A move-out ends the bills, not the end date.
  assert.deepEqual(from({ endDate: "2026-11-30", rentMonths: ["2026-12"] }), { from: "2027-01", earlier: ["2026-10", "2026-11"] });
  assert.deepEqual(from({ movedOutOn: "2026-12-31", rentMonths: ["2026-12"] }), { from: null, earlier: ["2026-10", "2026-11"] });
  assert.deepEqual(from({ movedOutOn: "2027-01-10", rentMonths: ["2026-12"] }).from, "2027-01");
});

test("MGT-201: only real changes count", () => {
  assert.deepEqual(changedTerms(facts(), facts()), []);
  assert.deepEqual(changedTerms(facts(), facts({ endDate: null, dueDay: 6 })), ["endDate", "dueDay"]);
});
