import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { evaluateFlags } = require("./flag-expiry-policy.cjs");
const yaml = require("yaml");

test("December 31 flag renewal leaves exactly the documented removal candidates expired", () => {
  const doc = yaml.parse(readFileSync(new URL("../ops/flags.yaml", import.meta.url), "utf8"), { uniqueKeys: true });
  const entries = Object.entries(doc.flags);
  const now = Date.parse("2027-01-02T00:00:00Z");
  const removable = ["today_dash_msg_reply_parties", "unit_qr_signup"];
  // pricing_interim, unit_line_invite (12/10) and tenant_intent (12/26) were also
  // renewed to 2027-03-31 (CoS 12/19): they are live or "subject to renewal".
  const { failures } = evaluateFlags(entries, now);
  assert.deepEqual(failures.sort(), removable.map(name => `${name}: expired`).sort());
  // Today (before Dec 31) nothing has expired.
  assert.deepEqual(evaluateFlags(entries, Date.parse("2026-12-20T00:00:00Z")).failures, []);
});
