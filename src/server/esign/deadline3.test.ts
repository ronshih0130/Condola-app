// MGT-158-AC22/AC24: strict date input and inclusive local-date limits.
import assert from "node:assert/strict";
import test from "node:test";
import { signingDeadlineDate3 } from "./deadline3";

test("MGT-158-AC22: omitted defaults to D0+30; D0 and D0+30 are included", () => {
  assert.equal(signingDeadlineDate3(undefined, "2026-12-15", "2027-01-14"), "2027-01-14");
  assert.equal(signingDeadlineDate3("2026-12-15", "2026-12-15", "2027-01-14"), "2026-12-15");
  assert.equal(signingDeadlineDate3("2027-01-14", "2026-12-15", "2027-01-14"), "2027-01-14");
});
test("MGT-158-AC24: over cap has a stable reason; before/invalid retain future refusal", () => {
  assert.throws(() => signingDeadlineDate3("2027-01-15", "2026-12-15", "2027-01-14"), { reason: "Signing deadline over 30 days" });
  for (const date of ["2026-12-14", "", "2026-12-20T00:00:00Z", "2026-02-30", "2026-13-01", "2026-2-1", null, 123]) {
    assert.throws(() => signingDeadlineDate3(date as string, "2026-12-15", "2027-01-14"), { reason: "Signing deadline must be in the future" });
  }
});
test("MGT-158-AC22: leap day is valid only in a leap year", () => {
  assert.equal(signingDeadlineDate3("2028-02-29", "2028-02-01", "2028-03-02"), "2028-02-29");
  assert.throws(() => signingDeadlineDate3("2027-02-29", "2027-02-01", "2027-03-03"), { reason: "Signing deadline must be in the future" });
});
