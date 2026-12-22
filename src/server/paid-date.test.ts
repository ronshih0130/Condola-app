import assert from "node:assert/strict";
import { test } from "node:test";
import { serverErrorField } from "./b090-tenant-pay-form";
import { paidDateProblem } from "./paid-date";
import { ERRORS } from "../i18n/errors";
import { recordMoneyCopy } from "../i18n/lanes/brand-v3-record-money";

test("a payment date is a real day, not after today, and not in a closed month", () => {
  const check = (paidOn: string, closed: string | null = "2026-10-01") => paidDateProblem(paidOn, "2026-12-22", closed);
  assert.equal(check("2026-12-22"), null);
  assert.equal(check("2026-12-23"), "errors.paidFuture");
  assert.equal(check("2027-12-01"), "errors.paidFuture");
  assert.equal(check("2026-10-31"), "errors.paidMonthClosed");
  assert.equal(check("2026-09-02"), "errors.paidMonthClosed", "months before the last closed one are closed too");
  assert.equal(check("2026-11-01"), null);
  assert.equal(check("2026-10-31", null), null);
  for (const text of ["12/31/2027", "-infinity", "tomorrow", "2026-02-30", "2026-12-1", ""]) assert.equal(check(text, null), "errors.date", text);
});

test("every refusal has a sentence, next to the date on the tenant's form", () => {
  for (const key of ["errors.date", "errors.paidFuture", "errors.paidMonthClosedTenant"]) {
    assert.ok(ERRORS[key], key);
    assert.equal(serverErrorField(key), "paidOn");
  }
  for (const key of ["errors.date", "errors.paidFuture", "errors.paidMonthClosed"] as const) assert.ok(recordMoneyCopy.errors[key], key);
});
