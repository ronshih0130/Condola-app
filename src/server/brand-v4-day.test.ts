import assert from "node:assert/strict";
import test from "node:test";
import { dayV4, taipeiDay } from "../components/v4/day";
import { repairTypeV4 } from "../i18n/lanes/brand-v4-repairs";

test("4.0 writes a moment on the day it was in Taiwan, and a plain day as it is", () => {
  // 01:30 on the 21st in Taipei is still the 20th in UTC, which is how the database writes it.
  for (const at of ["2026-12-20 17:30:00+00", "2026-12-20 17:30:00.123456+00", "2026-12-20T17:30:00Z", "2026-12-21 01:30:00+08"]) assert.equal(dayV4(at, "zh-TW", "gregorian"), "2026/12/21", at);
  assert.equal(dayV4("2026-12-20 15:59:59+00", "zh-TW", "gregorian"), "2026/12/20");
  // A repair's messages come without a zone, already on the company's clock (ticketDetail): the evening stays on its day.
  for (const at of ["2026-12-21 23:59:00", "2026-12-21 17:30:00.123456", "2026-12-21 00:10:00"]) assert.equal(dayV4(at, "zh-TW", "gregorian"), "2026/12/21", at);
  assert.equal(taipeiDay("2026-12-20 17:30:00+0000"), "2026-12-21"); assert.equal(taipeiDay("2026-12-20 17:30:00+00:00"), "2026-12-21");
  assert.equal(dayV4("2027-01-05", "zh-TW", "gregorian"), "2027/1/5"); assert.equal(taipeiDay("2027-01-05"), "2027-01-05");
  assert.equal(dayV4("2026-12-20 17:30:00+00", "en", "gregorian"), "Dec 21, 2026"); assert.match(dayV4("2026-12-20 17:30:00+00", "zh-TW", "roc"), /115/);
});

test("the kind of a repair is called as the tenant chose it", () => {
  assert.equal(repairTypeV4("hvac", "zh-TW"), "冷氣"); assert.equal(repairTypeV4("hvac", "en"), "HVAC");
  assert.equal(repairTypeV4("appliance", "zh-TW"), "家電"); assert.equal(repairTypeV4("unknown", "zh-TW"), "其他");
});
