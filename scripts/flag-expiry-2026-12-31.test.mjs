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
  // These three registry entries expire before the December 31 cohort.
  const earlierExpiries = ["pricing_interim", "tenant_intent", "unit_line_invite"];
  const earlierNames = new Set(earlierExpiries);

  const { failures } = evaluateFlags(entries, now);
  assert.deepEqual(failures.sort(), [...removable, ...earlierExpiries].map(name => `${name}: expired`).sort());

  const cohort = entries.filter(([name]) => !earlierNames.has(name));
  assert.deepEqual(evaluateFlags(cohort, now).failures.sort(), removable.map(name => `${name}: expired`).sort());
});
