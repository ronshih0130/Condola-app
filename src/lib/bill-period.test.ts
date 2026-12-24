import assert from "node:assert/strict";
import test from "node:test";
import { billDaysCopy, longBillText, takenBillText, takenDaysText } from "../i18n/lanes/brand-v3-bill-days";
import { readingMonth } from "../i18n/lanes/brand-v3-reading";
import { electricityMonthLabel } from "../server/format";
import { takenOf } from "../server/utility-taken-days";
import { isDay, isPeriodKey, periodDays, periodFrom, periodKey, periodName, periodOf } from "./bill-period";

const november = { start: "2026-11-01", end: "2026-11-30" }, both = { start: "2026-11-01", end: "2026-12-31" }, across = { start: "2026-12-01", end: "2027-01-31" };

test("MGT-198-AC4c: a calendar month keeps its name, any other period goes by its days", () => {
  assert.deepEqual([november, both, across].map(periodKey), ["2026-11", "2026-11-01/2026-12-31", "2026-12-01/2027-01-31"]);
  for (const period of [november, both, across]) { assert.ok(isPeriodKey(periodKey(period))); assert.deepEqual(periodOf(periodKey(period)), period); }
  assert.ok(periodKey(both) < periodKey({ start: "2027-01-01", end: "2027-01-31" }) && periodKey({ start: "2026-10-01", end: "2026-10-31" }) < periodKey(both), "sorted by the first day");
  assert.deepEqual([both, across].map(period => periodName(period, "zh-TW")), ["2026/11/1 至 12/31", "2026/12/1 至 2027/1/31"]);
  assert.deepEqual([both, across].map(period => periodName(period, "en")), ["Nov 1 to Dec 31, 2026", "Dec 1, 2026 to Jan 31, 2027"]);
  assert.equal(readingMonth(periodKey(both), "zh-TW"), "2026/11/1 至 12/31");
  assert.equal(electricityMonthLabel(november.start, "電費", november.end), "2026年11月 電費");
  assert.equal(electricityMonthLabel(both.start, "電費", both.end), "2026/11/1 至 12/31 電費");
  assert.equal(electricityMonthLabel(both.start, "2026/11/1 至 12/31 電費", both.end), "2026/11/1 至 12/31 電費", "once");
});

test("MGT-198-AC4c: days, both ends counted, and what is left of a month", () => {
  assert.deepEqual([november, both, { start: "2026-11-01", end: "2027-11-01" }].map(periodDays), [30, 61, 366]);
  assert.deepEqual([periodFrom("2026-11-16"), periodFrom("2026-11-30")], [{ start: "2026-11-16", end: "2026-11-30" }, { start: "2026-11-30", end: "2026-12-31" }]);
  assert.deepEqual(["2026-02-28", "2026-02-29", "2026-2-1", ""].map(isDay), [true, false, false, false]);
});

test("MGT-198-AC4c: which of the bill's days are taken", () => {
  const december = { start: "2026-12-01", end: "2026-12-31" }, first = { start: "2026-11-01", end: "2026-11-15" }, second = { start: "2026-11-16", end: "2026-11-30" };
  assert.equal(takenOf(both, []), null);
  assert.equal(takenOf(both, [{ start: "2026-10-01", end: "2026-10-31" }]), null);
  assert.deepEqual(takenOf(both, [november]), { kind: "first", days: november });
  assert.deepEqual(takenOf(both, [first, second]), { kind: "first", days: november }, "one after the other are one");
  assert.deepEqual(takenOf(both, [{ start: "2026-10-16", end: "2026-11-15" }]), { kind: "first", days: { start: "2026-10-16", end: "2026-11-15" } });
  assert.deepEqual(takenOf(both, [december]), { kind: "later", days: december });
  assert.deepEqual(takenOf(both, [first, december]), { kind: "first", days: first }, "a gap: only the first stretch");
  assert.deepEqual(takenOf(both, [november, december])?.kind, "all");
  assert.deepEqual(takenOf(november, [both])?.kind, "all");
});

test("MGT-198-AC4c: the sentences, in both languages, name the days and the next one", () => {
  const first = { kind: "first" as const, days: november };
  assert.equal(takenDaysText("zh-TW", first, "even"), "2026/11/1 至 11/30 的電費已登記。請將帳單起日改為 2026/12/1，並只填寫尚未登記的帳單金額。");
  assert.equal(takenDaysText("zh-TW", first, "owner"), "2026/11/1 至 11/30 的電費已登記。請將帳單起日改為 2026/12/1。");
  assert.equal(takenDaysText("zh-TW", { kind: "later", days: november }, "even"), "2026/11/1 至 11/30 的電費已登記。請調整帳單起訖日，避開已登記的日期。");
  assert.equal(takenDaysText("en", first, "rest"), "Electricity from Nov 1 to Nov 30, 2026 is already registered. Please change the first day to Dec 1, 2026 and leave the bill amount empty. Then enter what isn't recorded yet with \"Enter Taipower bill\".");
  for (const locale of ["zh-TW", "en"] as const) for (const text of [...(["even", "meter", "rest", "owner"] as const).map(rest => takenDaysText(locale, first, rest)), takenBillText(locale, november), longBillText(locale)]) assert.doesNotMatch(text, /[{}]/);
  assert.deepEqual(Object.keys(billDaysCopy("en")), Object.keys(billDaysCopy("zh-TW")));
});
