import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterSave, OwnerFeeCard, type LastSave } from "../components/v3/m/owner-fee/card";
import type { OwnerFeeView } from "./owner-fee";
import { amountText, feeMonths, parseOwnerFee, percentText } from "./owner-fee-rules";

test("MGT-197-AC2: the number must be above 0, a percentage at most 100, and nothing is guessed", () => {
  const percent = (value: string) => { const r = parseOwnerFee({ kind: "percent", percent: value }, 2); return r.ok ? r.value.percentBp : r.problem; };
  for (const [text, bp] of [["10", 1000], [" 8.5 ", 850], ["0.01", 1], ["100", 10000], ["7.250", 725]] as const) assert.equal(percent(text), bp, text);
  for (const text of ["", "0", "0.00", "100.01", "101", "-5", "1.234", "10%", "abc", "1e2", "１０"]) assert.equal(percent(text), "percent", text);
  const amount = (value: string, unit = 2) => { const r = parseOwnerFee({ kind: "fixed", amount: value }, unit); return r.ok ? r.value.amountMinor : r.problem; };
  for (const [text, minor] of [["1,000", "100000"], ["1000", "100000"], ["999.5", "99950"], ["12,345,678", "1234567800"]] as const) assert.equal(amount(text), minor, text);
  assert.equal(amount("1,000", 0), "1000"); assert.equal(amount("1.5", 0), "amount");
  for (const text of ["", "0", "1,00", "10,00", "-1", "NT$100", "1.001"]) assert.equal(amount(text), "amount", text);
  assert.deepEqual(parseOwnerFee({ kind: "" }, 2), { ok: false, problem: "choose" });
  assert.deepEqual(parseOwnerFee({ kind: "none", amount: "5" }, 2), { ok: true, value: { kind: "none", percentBp: null, amountMinor: null } });
  for (const bp of [1, 850, 1000, 1050, 10000]) assert.equal(percent(percentText(bp)), bp);
  for (const minor of ["1", "100000", "123456789"]) assert.equal(amount(amountText(minor, 2)), minor);
});

test("MGT-197-AC4: every month after the last issued report, up to next month", () => {
  assert.deepEqual(feeMonths("2026-11", "2026-12"), ["2026-12", "2027-01"]);
  assert.deepEqual(feeMonths("2026-09", "2026-12"), ["2026-10", "2026-11", "2026-12", "2027-01"]);
  assert.deepEqual(feeMonths("2026-12", "2026-12"), ["2027-01"]);
  assert.deepEqual(feeMonths("2027-01", "2026-12"), ["2027-02"], "a report issued ahead leaves the month after it");
});

const view: OwnerFeeView = { name: "王屋主", canEdit: true, currency: "TWD", setting: null, startsLater: null, months: null };
const html = (change: Partial<OwnerFeeView> = {}, report?: string) =>
  renderToStaticMarkup(<OwnerFeeCard locale="zh-TW" ownerId="o" view={{ ...view, ...change }} report={report} save={async () => ({ ok: true })} />);

test("MGT-197-AC1/AC3/AC4: nothing chosen at first, staff without the right only read, the start month is said before saving", () => {
  const unset = html();
  assert.match(unset, /尚未設定管理費。設定後，才能產生這位屋主的報表。/);
  assert.doesNotMatch(unset, /checked|name="percent"|name="amount"|<select/);
  assert.match(unset, /儲存後，這位屋主尚未產生的報表都會套用。/);
  const read = html({ canEdit: false, setting: { kind: "percent", percent: "8.5", amount: "", label: "" } });
  assert.match(read, /租金百分比 8\.5%/); assert.match(read, /只有管理員能修改帳務設定，你可以查看。/); assert.doesNotMatch(read, /<input|<button/);
  const later = html({ setting: { kind: "fixed", percent: "", amount: "1,000", label: "" }, months: ["2026-12", "2027-01"], startsLater: "2027-01" });
  assert.match(later, /name="amount"[^>]*value="1,000"/); assert.match(later, /<option value="2027-01" selected="">2027 年 1 月<\/option>/);
  assert.equal(later.match(/從 2027 年 1 月的報表開始套用，之前月份的報表不變。/g)?.length, 1);
  assert.match(html({ canEdit: false, setting: { kind: "none", percent: "", amount: "", label: "" }, startsLater: "2027-01" }), /從 2027 年 1 月的報表開始套用/);
  assert.match(html({ months: ["2026-12", "2027-01"] }, "2026-12"), /<option value="2026-12" selected="">/, "opened from the refused December report");
  assert.match(html({ setting: { kind: null, percent: "", amount: "", label: "舊規則" } }), /舊規則/);
});

test("MGT-197-AC4: the chosen month stays after saving, and a list that changed meanwhile is read again without losing the input", () => {
  const months = ["2026-12", "2027-01"], setting = { kind: "percent" as const, percent: "8", amount: "", label: "" };
  const show = (last: LastSave, change: Partial<OwnerFeeView> = {}) =>
    renderToStaticMarkup(<OwnerFeeCard locale="zh-TW" ownerId="o" view={{ ...view, months, setting, ...change }} last={last} save={async () => ({ ok: true })} />);
  const input = { ownerId: "o", kind: "fixed", percent: "", amount: "1,000", month: "2026-12" };
  const saved = show({ input, reason: null });
  assert.match(saved, /<option value="2026-12" selected="">/); assert.match(saved, /已儲存管理費設定。/); assert.match(saved, /name="percent"[^>]*value="8"/);
  // Someone else issued December's report: January is what's left, and what was typed is still there.
  const stale = show({ input, reason: "month" }, { months: ["2027-01"] });
  assert.match(stale, /<option value="2027-01" selected="">/); assert.match(stale, /name="amount"[^>]*value="1,000"/);
  assert.match(stale, /沒有存成功，請再試一次。/); assert.doesNotMatch(stale, /已儲存管理費設定。/);
  assert.deepEqual([afterSave({ ok: true }), afterSave({ ok: true }, "2026-12"), afterSave({ ok: false, reason: "month" }, "2026-12"), afterSave({ ok: false, reason: "amount" })],
    ["refresh", "report", "refresh", "stay"]);
});

test("MGT-197-AC4: for an earlier month the note names the last month the choice counts for", () => {
  const months = ["2026-08", "2026-09", "2026-12"], lastMonth = { "2026-08": "2026-10", "2026-09": "2026-09" };
  const note = (month: string) => html({ months, lastMonth }, month).match(/從 2026 年[^<]*/)?.[0];
  assert.equal(note("2026-08"), "從 2026 年 8 月的報表開始套用，之前月份的報表不變。（2026 年 8 月 至 2026 年 10 月）");
  assert.equal(note("2026-09"), "從 2026 年 9 月的報表開始套用，之前月份的報表不變。（2026 年 9 月）");
  assert.equal(note("2026-12"), "從 2026 年 12 月的報表開始套用，之前月份的報表不變。");
});

test("MGT-197-AC1: under 3.0 nothing gives an owner a rule by itself; one place reads the rule of a month", () => {
  assert.doesNotMatch(readFileSync("src/server/b042b-property-new.ts", "utf8"), /INSERT INTO (?:public\.)?management_agreements/);
  // Spec-Change: MGT-197-AC1 — the one link left is 2.0's, behind the brand check (both sides run in owner-fee.integration.test.ts).
  const domain = readFileSync("src/server/domain.ts", "utf8");
  assert.equal(domain.split("INSERT INTO management_agreements").length, 2);
  assert.match(domain, /const rule = await effectiveBrand\(client, session\.orgId\) \? null : await maybe/);
  for (const path of ["src/server/statement-calculation.ts", "src/server/queries.ts", "src/server/owner-fee.ts"]) {
    const source = readFileSync(path, "utf8");
    assert.match(source, /feeRuleInForceSql\(/); assert.doesNotMatch(source, /JOIN fee_rules/);
  }
});

test("MGT-197-AC2: both parts are required and validated independently", () => {
  const parse = (percent: string, amount: string, unit = 2) => parseOwnerFee({ kind: "both", percent, amount }, unit);
  assert.deepEqual(parse("7.5", "1,500"), { ok: true, value: { kind: "both", percentBp: 750, amountMinor: "150000" } });
  assert.deepEqual(parse("100", "1", 0), { ok: true, value: { kind: "both", percentBp: 10000, amountMinor: "1" } });
  for (const percent of ["", "0", "-1", "100.01", "7.501"])
    assert.deepEqual(parse(percent, "1"), { ok: false, problem: "percent", fields: ["percent"] });
  for (const amount of ["", "0", "-1", "0.01", "1,500.50", "1,50"])
    assert.deepEqual(parse("0.01", amount), { ok: false, problem: "amount", fields: ["amount"] });
  assert.deepEqual(parse("", "0"), { ok: false, problem: "percent", fields: ["percent", "amount"] });
});

test("MGT-197-AC1/AC2: both values and their refusals survive a fresh view", () => {
  const input = { ownerId: "o", kind: "both", percent: "101", amount: "2.5", month: "" };
  const form = renderToStaticMarkup(<OwnerFeeCard locale="en" ownerId="o" view={view} save={async () => ({ ok: true })}
    last={{ input, reason: "percent", fields: ["percent", "amount"] }} />);
  assert.deepEqual([...form.matchAll(/type="radio"[^>]*value="(\w+)"/g)].map(match => match[1]), ["percent", "fixed", "both", "none"]);
  assert.match(form, /Percentage plus fixed amount/);
  assert.match(form, /aria-invalid="true"[^>]*name="percent"[^>]*value="101"[^>]*><p[^>]*>Enter a rate/);
  assert.match(form, /aria-invalid="true"[^>]*name="amount"[^>]*value="2.5"[^>]*><p[^>]*>Enter a whole amount above 0, such as 500\./);
  const read = html({ canEdit: false, setting: { kind: "both", percent: "7.5", amount: "1,500", label: "Synthetic" } });
  assert.match(read, /租金百分比 7\.5%，加固定金額 TWD 1,500/);
  assert.doesNotMatch(read, /<input|<button/);
});
