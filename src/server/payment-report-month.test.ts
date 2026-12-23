// MGT-200: whoever confirms a payment also stores the month it counts in, and the sentences name that month.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { latePaymentText } from "../i18n/lanes/brand-v3-late-payment";

test("every statement that makes a payment confirmed stores its report month, after taking the owner-month lock", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.endsWith("server/seed.ts"));
  const found: string[] = [];
  for (const file of files) {
    const source = readFileSync(join("src", file), "utf8");
    for (const [statement] of source.matchAll(/`\s*(?:UPDATE (?:public\.)?payments SET|INSERT INTO (?:public\.)?payments\b)(?:\$\{[^}]*\}|[^`])*`/g)) {
      if (!/status\s*=\s*'confirmed'|'confirmed'\s*,\s*now\(\)|'confirmed'/.test(statement)) continue;
      found.push(file); assert.match(statement, /report_month/, `${file}: ${statement.slice(0, 80)}`);
      assert.match(source, /lockOwnerMonths\(/, file);
    }
  }
  assert.deepEqual([...new Set(found)].sort(), ["server/bank-matching.ts", "server/domain.ts"]);
  assert.equal(found.length, 4, "record, confirm, approve a match, decide a match");
});

test("the sentences name both months, and both years when they differ", () => {
  assert.equal(latePaymentText("zh-TW", "note", "2026-11-30", "2026-12"), "11 月的屋主報表不會再變動。請照實填寫日期，此筆款項會計入 12 月的報表。");
  assert.equal(latePaymentText("zh-TW", "note", "2026-12-31", "2027-01"), "2026 年 12 月的屋主報表不會再變動。請照實填寫日期，此筆款項會計入 2027 年 1 月的報表。");
  assert.equal(latePaymentText("en", "note", "2026-11-30", "2026-12"), "The owner's November report no longer changes. Keep the real date; this payment counts in the December report.");
  assert.equal(latePaymentText("en", "saved", "2026-12-31", "2027-01"), "The owner's December 2026 report no longer changes, so this payment counts in the January 2027 report.");
  assert.equal(latePaymentText("en", "owner", "2026-11-30", "2026-12"), "November was already settled, so it is included in this report.");
});
