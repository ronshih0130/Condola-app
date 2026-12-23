import assert from "node:assert/strict";
import { test } from "node:test";
import { serverErrorField } from "./b090-tenant-pay-form";
import { paidDateProblem } from "./paid-date";
import { ERRORS } from "../i18n/errors";
import { recordMoneyCopy } from "../i18n/lanes/brand-v3-record-money";

test("a payment date is a real day, and not after today", () => {
  const check = (paidOn: string) => paidDateProblem(paidOn, "2026-12-22");
  assert.equal(check("2026-12-22"), null);
  assert.equal(check("2020-01-31"), null);
  assert.equal(check("2026-12-23"), "errors.paidFuture");
  assert.equal(check("2027-12-01"), "errors.paidFuture");
  for (const text of ["12/31/2027", "-infinity", "tomorrow", "2026-02-30", "2026-12-1", ""]) assert.equal(check(text), "errors.date", text);
});

test("every refusal has a sentence, next to the date on the tenant's form", () => {
  for (const key of ["errors.date", "errors.paidFuture"]) {
    assert.ok(ERRORS[key], key);
    assert.equal(serverErrorField(key), "paidOn");
  }
  for (const key of ["errors.date", "errors.paidFuture"] as const) assert.ok(recordMoneyCopy.errors[key], key);
});
