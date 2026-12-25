import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { evaluateFlags } = require("./flag-expiry-policy.cjs");
const yaml = require("yaml");

test("no flag stops a release before February, and then only the helper's group test does", () => {
  const doc = yaml.parse(readFileSync(new URL("../ops/flags.yaml", import.meta.url), "utf8"), { uniqueKeys: true });
  const entries = Object.entries(doc.flags);
  const expiredOn = when => evaluateFlags(entries, Date.parse(when)).failures;
  // Before and right after New Year's Eve, and at the end of January.
  for (const when of ["2026-12-20T00:00:00Z", "2027-01-02T00:00:00Z", "2027-01-31T00:00:00Z"]) assert.deepEqual(expiredOn(when), [], when);
  // helper_group_test ends with its test on purpose; seven others were renewed to 2027-06-30 (CoS 2026-12-24). Two of them are still to be
  // removed later: today_dash_msg_reply_parties and unit_qr_signup, which must never be turned on.
  assert.deepEqual(expiredOn("2027-02-02T00:00:00Z"), ["helper_group_test: expired"]);
  for (const name of ["today_dash_msg_reply_parties", "unit_qr_signup"]) assert.equal(doc.flags[name].default, false, name);
});
