// MGT-198-AC8: the pages and the form around 更正 as they are rendered, with their data given here. 2.0 looks as it did.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { expenseStatusKey } from "../components/ui";
import { ExpenseV4 } from "../components/v4/expenses";
import * as i18n from "../i18n";
import * as errorTexts from "../i18n/errors";
import * as archive from "../i18n/record-archive";
import * as staff from "../i18n/lanes/brand-v3-expense-correct-staff";
import * as again from "../i18n/lanes/brand-v3-electricity-again";
import * as late from "../i18n/lanes/brand-v3-late-payment";
import * as taipower from "../i18n/lanes/brand-v3-taipower";
import * as errors from "./errors";
import type { CorrectState } from "./expense-correction-action";
import * as view from "./expense-correction-view";
import * as format from "./format";
import * as emptyCta from "../lib/empty-cta";
import * as repairLabels from "../lib/repair-labels";
import * as repairCostRules from "./repair-cost-rules";
import { parseAmountCents } from "./expenses";
import type { CorrectionOverview } from "./statement-corrections";

Object.assign(globalThis, { React });
const requireHere = createRequire(import.meta.url), text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const gone = (to: string) => Object.assign(new Error(to), { to });
const parts = { vendor: [] as (string | undefined)[], error: "", keys: (key: string) => ({ repair: "i_cat_repair" } as Record<string, string>)[key] ?? "" };
function compile<T>(file: string, mocks: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
  const exports = {};
  new Function("require", "exports", outputText)((name: string) => mocks[name] ?? (/^(react|node:)/.test(name) ? requireHere(name) : assert.fail(name)), exports);
  return exports as T;
}
type Page = { default: (props: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string>> }) => Promise<React.ReactElement> };
const session = { orgId: "org", locale: "zh-TW" as const, kind: "staff", role: "accountant" };
const row = { id: "e1", property_id: "p", property_name: "Synthetic", unit_id: null, unit_label: "1F", category: "repair", description: "Heater", amount_minor: "6000000", currency: "TWD", incurred_on: "2026-12-10", status: "approved",
  vendor_name: null as string | null, vendor_id: null as string | null, bill_to: "owner", on_issued: true, month_closed: false, report_month: null, period_start: null as string | null, period_end: null as string | null, included: true };
const overview = (more: Partial<CorrectionOverview> = {}): CorrectionOverview => ({ reported: ["2026-12"], older: [], steps: [], differences: [], ...more });
const corrected = overview({ steps: [{ id: "s", on: "2027-01-08", by: "Colleague", was: "6000000", wasOwner: true, now: "600000", nowOwner: true, reason: "typed wrong" }],
  differences: [{ id: "d", correctionId: "s", on: "2027-01-08", month: "2026-12", ownerId: "o", owner: "Owner", amount: "-5400000", follows: false, held: null, next: "2027-01", settled: null }] });

async function page(file: string, { v3 = true, v4 = false, item = row, found = overview(), query = {}, may = true }: { v3?: boolean; v4?: boolean; item?: typeof row; found?: CorrectionOverview | null; query?: Record<string, string>; may?: boolean } = {}) {
  const none = () => null, shown = (name: string) => function Shown(props: Record<string, unknown>) { return <i data-form={name}>{JSON.stringify({ ...props, copy: undefined })}</i>; };
  const mocks: Record<string, unknown> = {
    "@/server/brand-v4": { pageBrandV4: async () => v4 }, "@/components/v4/expense-frame": compile("src/components/v4/expense-frame.tsx", { "@/components/link": { default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> } }),
    "@/lib/empty-cta": emptyCta, "@/server/onboarding-progress": { readSetupStep: async () => assert.fail("4.0's empty list alone asks for the setup") },
    "@/server/consent-gate": { requireCurrentConsent: async () => null }, "@/components/link": { default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> },
    "next/navigation": { notFound: () => { throw gone("404"); }, redirect: (to: string) => { throw gone(to); } },
    "@/i18n": i18n, "@/i18n/record-archive": archive, "@/i18n/lanes/brand-v3-late-payment": late, "@/i18n/lanes/brand-v3-expense-correct-staff": staff, "@/i18n/lanes/brand-v3-taipower": taipower,
    "@/i18n/lanes/brand-v3-electricity-again": again, "@/server/utility-correction": { costChanges: async () => [] },
    "@/lib/repair-labels": repairLabels, "@/server/repair-cost-rules": repairCostRules, "@/components/repair-cost-check": { OwnerPartField: shown("owner part") },
    "@/components/v4/expenses": { ExpenseV4 },
    "@/components/expense-form": { ExpenseForm: ({ defaults }: { defaults: { vendorId?: string; vendorName: string; vendorTyped?: string } }) => { parts.vendor = [defaults.vendorId, defaults.vendorName, defaults.vendorTyped]; return <b>expense form</b>; } }, "@/components/v3/m/expenses/correct-form": { SettleCorrection: shown("settle"), CorrectForm: shown("correct") },
    "@/components/ui": { ErrorBanner: none, PageHeader: ({ title, crumb }: { title: string; crumb: React.ReactNode }) => <h1>{title}{crumb}</h1>, expenseCategoryKey: parts.keys, expenseStatusClass: () => "", expenseStatusKey },
    "@/server/brand-v3": { brandV3ReadForOrg: async () => v3, brandV3EnabledForOrg: async () => v3 }, "@/server/expense-correction-action": {}, "@/server/expense-correction-view": view, "@/server/money": { taipeiToday: () => "2027-01-09" },
    "@/components/v3/m/expenses/included": { ExpenseIncluded: ({ children }: { children: React.ReactNode }) => children }, "@/server/report-left-over": { readExpensesLeft: async () => { assert.ok(v3, "2.0 reads nothing new"); return new Map(); } },
    "@/server/perms": { can: () => may, noPermHref: () => null }, "@/components/management-empty-state": { ManagementEmptyState: none },
    "@/components/rf": { RfTable: ({ children }: { children: React.ReactNode }) => <table>{children}</table>, Cell: ({ children }: { children: React.ReactNode }) => <td>{children}</td> }, "@/server/auth-actions": {}, "@/server/format": format, "@/server/sandbox-data": { displaySampleName: (name: string) => name }, "@/server/session": { getSession: async () => session },
    "@/server/statement-corrections": { readExpenseCorrections: async () => { assert.ok(v3, "2.0 reads nothing new"); return new Map(found ? [["e1", found]] : []); },
      unpaidBillFor: async (_: unknown, run: string) => run === "run" ? { property: "Synthetic", unit: "1F", unitId: "u", amount: null, currency: "TWD", from: "2026-12-01", to: "2026-12-31", older: found?.older ?? [] } : null },
    "@/server/expenses": { listExpenses: async () => [item], EXPENSE_CATEGORIES: ["repair"], expenseCanBeApproved: () => false, expenseFormOptions: async () => ({ properties: [], units: [], vendors: [{ id: "v9", name: "Typed" }] }), getExpense: async () => item, majorInput: (minor: string | number) => String(Number(minor) / 100) },
  };
  return renderToStaticMarkup(await compile<Page>(file, mocks).default({ params: Promise.resolve({ id: "e1" }), searchParams: Promise.resolve(query) }));
}
const EXPENSE = "src/app/m/expenses/[id]/page.tsx", CORRECT = "src/app/m/expenses/[id]/correct/page.tsx", BILL = "src/app/m/expenses/bill/page.tsx", LIST = "src/app/m/expenses/page.tsx";
const to = (where: string) => (error: unknown) => (error as { to?: string }).to === where;

test("AC8f: a reported expense has 更正 in place of the old hint, also after its month is closed; 2.0 keeps the old hints", async () => {
  const t = i18n.makeT("zh-TW"), html = await page(EXPENSE);
  assert.match(html, /此筆支出已列入 12 月的屋主報表。.*href="\/m\/expenses\/e1\/correct"/);
  assert.ok(!html.includes(t("i_expense_issued_hint")) && html.includes("expense form") && !html.includes("expense-void-form"));
  const closed = await page(EXPENSE, { item: { ...row, month_closed: true } });
  assert.ok(closed.includes("/correct") && !closed.includes("expense form") && !closed.includes(t("i_expense_closed_hint")));
  for (const [item, hint] of [[row, "i_expense_issued_hint"], [{ ...row, month_closed: true }, "i_expense_closed_hint"]] as const) {
    const old = await page(EXPENSE, { v3: false, item, found: null });
    assert.ok(old.includes(t(hint)) && !old.includes("更正"));
  }
  // AC8n: a report from before its deductions were stored.
  const older = overview({ older: ["2026-12"] });
  for (const item of [row, { ...row, month_closed: true }]) {
    const old = await page(EXPENSE, { found: older, item });
    assert.match(old, /data-testid="expense-older">12 月的報表是舊版/);
    assert.ok(!old.includes("/correct") && !old.includes("請按「更正」") && !old.includes(t("i_expense_issued_hint")) && !old.includes(t("i_expense_closed_hint")));
  }
  await assert.rejects(page(CORRECT, { found: older }), to("/m/expenses/e1"));
  await assert.rejects(page(BILL, { found: older, query: { run: "run" } }), to("/m/rent/utilities?run=run"));
  const free = await page(EXPENSE, { item: { ...row, on_issued: false }, found: overview({ reported: [] }) });
  assert.ok(!free.includes("/correct") && free.includes("expense-void-form"));
});

test("after-start 12/23: the list says what the expense's own page offers: 更正 once a report has the amount, 查看 where only an older one has it", async () => {
  const t = i18n.makeT("zh-TW"), c = staff.expenseCorrectStaffCopy("zh-TW");
  const button = async (options: Parameters<typeof page>[1]) => (await page(LIST, options)).match(/href="\/m\/expenses\/e1">([^<]*)</)![1];
  assert.equal(await button({}), c.correct);
  assert.equal(await button({ found: corrected }), c.correct);
  assert.equal(await button({ found: overview({ older: ["2026-12"] }) }), t("i_expense_open"));
  assert.equal(await button({ found: overview({ reported: [] }) }), t("i_edit"), "in no issued report");
  assert.equal(await button({ item: { ...row, status: "submitted" } }), t("i_edit"));
  assert.equal(await button({ item: { ...row, status: "void" } }), t("i_expense_open"));
  assert.equal(await button({ v3: false, found: null }), t("i_edit"), "2.0 as before");
  // The same answer as the page behind it.
  for (const found of [overview(), corrected, overview({ older: ["2026-12"] }), overview({ reported: [] })])
    assert.equal(await button({ found }) === c.correct, (await page(EXPENSE, { found })).includes('href="/m/expenses/e1/correct"'));
});

for (const v4 of [false, true]) test(`${v4 ? "4.0" : "3.0"}: the page of an expense that was changed or voided since shows it as it is now, and never says that a voided one was saved`, async () => {
  const SAVED = i18n.makeT("zh-TW")("i_expense_saved"), free = { ...row, on_issued: false }, none = overview({ reported: [] });
  const shown = async (item: typeof row, query: Record<string, string>, found = none) => text(await page(EXPENSE, { v4, item, query, found }));
  // Just saved, and nothing happened since.
  const saved = await shown(free, { saved: "1" }); assert.ok(saved.includes(SAVED) && saved.includes("NT$60,000") && saved.includes("已核准"));
  // A colleague changed the amount and the note: the retry opens it without `saved`.
  const changed = await shown({ ...free, amount_minor: "5000000", description: "Boiler" }, {});
  assert.ok(changed.includes("NT$50,000") && changed.includes("Boiler") && !changed.includes("NT$60,000") && !changed.includes("Heater") && !changed.includes(SAVED));
  // Voided: said as its status, also when the address still has `saved`.
  for (const query of [{}, { saved: "1" }] as Record<string, string>[]) {
    const voided = await shown({ ...free, status: "void", included: false }, query);
    assert.ok(voided.includes("已作廢") && voided.includes("不計入屋主報表") && !voided.includes(SAVED) && !voided.includes("已核准"), JSON.stringify(query));
  }
  // Corrected after the owner's report was issued: the amount that counts now stands with it.
  const later = await shown(row, { saved: "1", again: "1" }, corrected); assert.ok(later.includes("已更正為 NT$6,000") && !later.includes(SAVED));
  // A retry that found it unchanged, and a change of the note of a corrected one, were saved.
  assert.ok((await shown(free, { saved: "1", again: "1" })).includes(SAVED)); assert.ok((await shown(row, { saved: "1" }, corrected)).includes(SAVED));
});

test("AC8m, AC8i: the correction under the amount, its history, and who may record a return", async () => {
  const html = text(await page(EXPENSE, { found: corrected, query: { corrected: "1" } }));
  assert.match(html, /已更正此筆支出。/);
  assert.match(html, /\|已更正為 NT\$6,000（2027\/1\/8），這次更正列在 1 月的屋主報表。\|/);
  assert.match(html, /\|更正紀錄\|2027\/1\/8 由Colleague更正：NT\$60,000 改為 NT\$6,000。原因：typed wrong\|/);
  const found = overview({ steps: corrected.steps, differences: [{ ...corrected.differences[0], next: null }] });
  const mine = await page(EXPENSE, { found }), theirs = await page(EXPENSE, { found, may: false });
  for (const each of [mine, theirs]) assert.match(each, /Owner之後沒有報表/);
  assert.ok(mine.includes('data-form="settle"') && !theirs.includes('data-form="settle"'));
  const bill = text(await page(EXPENSE, { item: { ...row, description: "台電帳單", period_start: "2026-12-01", period_end: "2026-12-31" } }));
  assert.match(bill, /2026-12-01.*2026-12-31.*台電帳單由誰繳？ 公司/);
});

test("the form starts with what counts now; without a report or without 3.0 there is no form", async () => {
  const start = async (more: Parameters<typeof page>[1]) => JSON.parse((await page(CORRECT, more)).match(/data-form="correct">([^<]+)</)![1].replace(/&quot;/g, '"')) as { now: string; initial: object; bill: boolean; choices: { label: string }[] };
  const first = await start({});
  assert.deepEqual([first.now, first.initial, first.bill], ["目前記錄為 NT$60,000。如果不該有此筆支出，請填 0。", { amount: "60000", billTo: "owner" }, false]);
  assert.deepEqual((await start({ found: corrected })).initial, { amount: "6000", billTo: "owner" });
  const paid = overview({ steps: [{ ...corrected.steps[0], now: "0", nowOwner: false }] }), bill = await start({ item: { ...row, period_start: "2026-12-01", period_end: "2026-12-31" }, found: paid });
  assert.deepEqual([bill.initial, bill.bill], [{ amount: "60000", billTo: "manager" }, true]);
  await assert.rejects(page(CORRECT, { found: overview({ reported: [] }) }), to("/m/expenses/e1"));
  await assert.rejects(page(CORRECT, { v3: false }), to("404"));
  await assert.rejects(page(BILL, { v3: false, query: { run: "run" } }), to("404"));
  await assert.rejects(page(BILL, { query: { run: "other" } }), to("/m/rent/utilities"));
  assert.match(await page(BILL, { query: { run: "run" } }), /&quot;now&quot;:null,&quot;initial&quot;:\{&quot;amount&quot;:&quot;&quot;,&quot;billTo&quot;:&quot;manager&quot;\}/);
});

/** The action with the server functions given here. Returned: the state it ends in, or where it goes. */
async function press(form: Record<string, string>, server: Record<string, (...args: never[]) => Promise<unknown>> = {}) {
  const calls: [string, Record<string, unknown>][] = [], answer = (name: string, value: unknown) => async (_: unknown, input: Record<string, unknown>) => { calls.push([name, input]); return server[name] ? server[name]() : value; };
  const ready = { state: "ready", token: "token", reports: [], currency: "TWD", amount: "600000", was: null };
  const { actionCorrectExpense } = compile<{ actionCorrectExpense: (s: CorrectState, f: FormData) => Promise<CorrectState> }>("src/server/expense-correction-action.ts", {
    "next/navigation": { redirect: (where: string) => { throw gone(where); } }, "@/i18n": i18n, "@/i18n/errors": errorTexts, "@/i18n/lanes/brand-v3-expense-correct-staff": staff,
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s }, "./consent-gate": { requireCurrentConsent: async () => null }, "./errors": { ...errors, logServerError: () => {} }, "./expense-correction-view": view,
    "./expenses": { parseAmountCents }, "./session": { getSession: async () => session },
    "./statement-corrections": { correctReportedExpense: answer("correct", { state: "recorded", expenseId: "e1" }), correctUnpaidBill: answer("correctBill", { state: "recorded", expenseId: "new" }),
      previewExpenseCorrection: answer("preview", ready), previewBillCorrection: answer("previewBill", ready) } });
  const data = new FormData();
  for (const [name, value] of Object.entries({ expenseId: "e1", amount: "6,000", billTo: "owner", reason: "typed wrong", intent: "calculate", ...form })) data.set(name, value);
  const typed = { amount: "", billTo: "owner", reason: "" };
  const state = await actionCorrectExpense({ typed, attempt: 0 }, data).catch((error: { to?: string }) => { assert.ok(error.to, String(error)); return error.to; });
  return { state: state as CorrectState & string, calls };
}

test("AC8g: 試算 stores nothing, 確認更正 sends what was read, 修改 keeps what was typed", async () => {
  const first = await press({});
  assert.deepEqual(first.calls, [["preview", { expenseId: "e1", amountMinor: 600000, billTo: "owner" }]]);
  assert.deepEqual([first.state.check?.token, first.state.check?.text.now, first.state.typed.reason], ["token", "NT$6,000", "typed wrong"]);
  const done = await press({ intent: "confirm", token: "token", requestId: "r" });
  assert.deepEqual([done.state, done.calls], ["/m/expenses/e1?corrected=1", [["correct", { expenseId: "e1", amountMinor: 600000, billTo: "owner", reason: "typed wrong", requestId: "r", token: "token" }]]]);
  const edit = await press({ intent: "edit" });
  assert.deepEqual([edit.calls, edit.state.check, edit.state.typed], [[], undefined, { amount: "6,000", billTo: "owner", reason: "typed wrong" }]);
  const errorOf = async (form: Record<string, string>, server?: Parameters<typeof press>[1]) => { const { state, calls } = await press(form, server); return [state.error, calls.length]; };
  assert.deepEqual(await errorOf({ amount: "abc" }), [{ at: "amount", text: "請輸入正確金額，可以是 0，且不超過 10,000,000。" }, 0]);
  assert.deepEqual(await errorOf({ reason: " " }), [{ at: "reason", text: "請填寫更正原因。" }, 0]);
  assert.deepEqual(await errorOf({}, { preview: async () => ({ state: "unchanged" }) }), [{ at: "amount", text: "金額和費用負擔都沒有改變。請確認後再試算。" }, 1]);
  assert.deepEqual(await errorOf({ intent: "confirm" }, { correct: async () => ({ state: "changed" }) }), [{ at: "top", text: "報表狀態已變更，請再試算一次。" }, 1]);
  assert.equal((await press({ amount: "0" })).calls[0][1].amountMinor, 0);
  const older = async () => ({ state: "no_amounts", month: "2026-12" }), sentence = "12 月的報表是舊版，未保存扣款明細，因此無法在此更正。請與屋主另行處理。";
  assert.deepEqual(await errorOf({}, { preview: older }), [{ at: "result", text: sentence }, 1]);
  assert.deepEqual(await errorOf({ intent: "confirm" }, { correct: older }), [{ at: "result", text: sentence }, 1]);
});

test("AC8e: a bill the owner pays is 0 whatever the field says; a registration needs the company as payer and an amount", async () => {
  assert.deepEqual((await press({ bill: "1", billTo: "manager", amount: "" })).calls, [["preview", { expenseId: "e1", amountMinor: 0, billTo: "manager" }]]);
  const same = "金額和由誰繳都沒有改變。請確認後再試算。", bill = { bill: "1", runId: "run", expenseId: "" };
  for (const form of [{ ...bill, billTo: "manager" }, { ...bill, amount: "0" }]) { const { state, calls } = await press(form); assert.deepEqual([state.error?.text, calls], [same, []]); }
  const seen = await press(bill), made = seen.state.check!.expenseId;
  assert.deepEqual(seen.calls, [["previewBill", { runId: "run", expenseId: made, amountMinor: 600000 }]]);
  assert.match(made, /^[0-9a-f-]{36}$/);
  const done = await press({ ...bill, expenseId: made, intent: "confirm", token: "token", requestId: "r" });
  assert.deepEqual([done.state, done.calls[0][1].expenseId], ["/m/expenses/new?corrected=1", made], "the same new expense that was calculated");
});

test("AC8g: before 確認更正 staff read the old and new amount, and each owner's report", () => {
  const state: CorrectState = { typed: { amount: "6,000", billTo: "manager", reason: "typed wrong" }, attempt: 1, check: { token: "token", requestId: "r", expenseId: "e1",
    text: { was: "NT$60,000", now: "NT$6,000", counts: null, reports: [{ owner: "Owner", rows: [["差額", "加回 NT$54,000"]], notes: ["Note"] }] } } };
  const { CorrectForm } = compile<typeof import("../components/v3/m/expenses/correct-form")>("src/components/v3/m/expenses/correct-form.tsx", { react: { ...React, default: React, useActionState: () => [state, () => {}, false] } });
  const html = renderToStaticMarkup(<CorrectForm copy={staff.expenseCorrectStaffCopy("zh-TW")} calculate="試算" edit="修改" now="" initial={{ amount: "60000", billTo: "owner" }} expenseId="e1" bill={false}
    choices={[{ value: "owner", label: "屋主" }, { value: "manager", label: "管理公司" }]} action={async (s) => s} />);
  assert.match(text(html), /原本金額\|NT\$60,000\|正確金額\|NT\$6,000\|費用負擔\|管理公司\|更正原因\|typed wrong\|屋主報表會怎麼變\|Owner\|差額\|加回 NT\$54,000\|Note\|/);
  assert.match(text(html), /修改.*確認更正|確認更正.*修改/);
  assert.match(html, /name="token" value="token"/);
});

test("Brand 4.0: 更正 of an expense and of a bill never entered: the same form with the same data in the 4.0 frame, the same refusals", async () => {
  const props = (html: string) => { const { v4, ...rest } = JSON.parse(html.match(/data-form="correct">([^<]+)</)![1].replace(/&quot;/g, '"')); return { v4, rest }; };
  for (const [file, more, back] of [[CORRECT, {}, "/m/expenses/e1"], [BILL, { query: { run: "run" } }, "/m/rent/utilities?run=run"]] as const) {
    const old = await page(file, more), now = await page(file, { ...more, v4: true });
    assert.deepEqual([props(old).v4, props(now).v4], [false, true]); assert.deepEqual(props(now).rest, props(old).rest);
    assert.doesNotMatch(old, /b4/); assert.match(now, /^<div class="b4">.*data-testid="expense-correct-v4"/); assert.doesNotMatch(now, /taipower\.css/);
    assert.ok(now.includes(`<a href="${back}">`), file); assert.equal(now.match(/<h1/g)?.length, 1);
    assert.equal(now.match(/<p class="b4-m">([^<]+)</)![1], old.match(/<p>([^<]+)</)![1], "the same line about what is corrected");
  }
  await assert.rejects(page(CORRECT, { v4: true, found: overview({ older: ["2026-12"] }) }), to("/m/expenses/e1"));
  await assert.rejects(page(CORRECT, { v4: true, v3: false }), to("404"));
});

test("修改支出 gets the stored vendor's id with its name, and after an unanswered choice the typed name too", async () => {
  const item = { ...row, on_issued: false, vendor_id: "v1", vendor_name: "Stored" };
  await page(EXPENSE, { item, found: null }); assert.deepEqual(parts.vendor, ["v1", "Stored", undefined]);
  await page(EXPENSE, { item, found: null, query: { edit: "1", vendor: "v9" } }); assert.deepEqual(parts.vendor, ["v1", "Stored", "Typed"]);
  await page(EXPENSE, { item, found: null, query: { edit: "1", vendor: "other" } }); assert.deepEqual(parts.vendor, ["v1", "Stored", undefined]);
});
