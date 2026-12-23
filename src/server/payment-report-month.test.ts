// MGT-200: whoever confirms a payment also stores the month it counts in, and the sentences name that month.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { lateMoneyText } from "../i18n/lanes/brand-v3-late-payment";
import { firstReportLines } from "./owner-first-report-items";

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
  assert.equal(lateMoneyText("zh-TW", "note", { day: "2026-11-30", month: "2026-12" }), "11 月的屋主報表不會再變動。請照實填寫日期，此筆款項會計入 12 月的報表。");
  assert.equal(lateMoneyText("zh-TW", "note", { day: "2026-12-31", month: "2027-01" }), "2026 年 12 月的屋主報表不會再變動。請照實填寫日期，此筆款項會計入 2027 年 1 月的報表。");
  assert.equal(lateMoneyText("en", "note", { day: "2026-11-30", month: "2026-12" }), "The owner's November report no longer changes. Keep the real date; this payment counts in the December report.");
  assert.equal(lateMoneyText("en", "saved", { day: "2026-12-31", month: "2027-01" }), "The owner's December 2026 report no longer changes, so this payment counts in the January 2027 report.");
  assert.equal(lateMoneyText("en", "owner", { day: "2026-11-30", month: "2026-12" }), "November was already settled, so it is included in this report.");
});

test("before the owner's first report: the first month, the month it counts in, and an expense's own words (MGT-200-AC7)", () => {
  const early = { day: "2026-11-28", month: "2026-12", start: "2026-12" };
  assert.equal(lateMoneyText("zh-TW", "note", early), "此屋主的報表從 12 月開始。請照實填寫日期，此筆款項會計入 12 月的報表。");
  assert.equal(lateMoneyText("zh-TW", "note", { ...early, month: "2027-01" }), "此屋主的報表從 2026 年 12 月開始，且 2026 年 12 月的報表不會再變動。請照實填寫日期，此筆款項會計入 2027 年 1 月的報表。");
  assert.equal(lateMoneyText("zh-TW", "saved", { ...early, item: "expense" }), "此屋主的報表從 12 月開始，此筆支出因此計入 12 月的報表。");
  assert.equal(lateMoneyText("zh-TW", "owner", early), "此筆日期早於第一份報表，因此計入本月報表。");
  assert.equal(lateMoneyText("en", "note", { ...early, item: "expense" }), "This owner's reports start in December. Keep the real date; this expense counts in the December report.");
  assert.equal(lateMoneyText("en", "saved", early), "This owner's reports start in December, so this payment counts in the December report.");
});

test("the owner's expense lines are marked once each, also when the text is hidden or only part is deducted", () => {
  const line = (description: string | null, amount: string, line_type = "expense") => ({ line_type, description, amount });
  const item = (text: string, amount: string) => ({ payment: null, text, amount });
  assert.deepEqual(firstReportLines([line("修水管", "100"), line("修水管", "300"), line("修水管", "300", "rent")], [item("修水管", "300")]), [false, true, false]);
  assert.deepEqual(firstReportLines([line(null, "300"), line("清潔", "50")], [item("王小明 修水管", "300"), item("清潔", "80")]), [true, true]);
  assert.deepEqual(firstReportLines([line("清潔", "90")], [item("清潔", "80"), { payment: "x", text: null, amount: "90" }]), [false]);
});
