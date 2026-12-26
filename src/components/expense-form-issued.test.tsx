// MGT-218-AC6: the sentence under the category of a cost that is in an issued owner's report.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { errorText } from "../i18n/errors";
import { makeT } from "../i18n";
import { ExpenseForm } from "./expense-form";
import { LocaleProvider } from "./locale";

Object.assign(globalThis, { React });
const requireHere = createRequire(import.meta.url);
const TEXT = {
  "zh-TW": "此筆支出已列入已發行的屋主報表，類別不能改成「水電」，也不能從「水電」改成其他類別。請保留原本的類別。",
  en: "This expense is in an issued owner statement, so its category can't be changed to or from Utilities. Please keep the category as it is.",
} as const;
const form = (locale: "zh-TW" | "en", lockFinancial: boolean) => renderToStaticMarkup(<LocaleProvider locale={locale}>
  <ExpenseForm action={() => {}} properties={[]} units={[]} vendors={[]} categories={[{ value: "repair", label: "A" }, { value: "utility", label: "B" }]} submitLabel="Save" locale={locale} lockFinancial={lockFinancial}
    defaults={{ id: "e", propertyId: "p", unitId: "", category: "repair", amount: "1", incurredOn: "2026-11-12", vendorName: "", note: "" }} />
</LocaleProvider>).replaceAll("&#x27;", "'");

for (const locale of ["zh-TW", "en"] as const) test(`${locale}: under the category while the cost is in an issued report, and the same sentence when saving is refused`, () => {
  const issued = form(locale, true), open = form(locale, false);
  assert.match(issued, new RegExp(`<select[^>]*name="category"[^>]*aria-describedby="expense-category-hint"[^>]*>.*?</select><p[^>]*id="expense-category-hint"[^>]*>${TEXT[locale]}</p></div>`));
  assert.doesNotMatch(issued, /<select[^>]*disabled=""[^>]*name="category"|name="category"[^>]*disabled/);
  assert.ok(!open.includes("expense-category-hint"));
  assert.equal(errorText(makeT(locale), "errors.expenseCategoryLocked"), TEXT[locale]);
});

test("a locked amount is sent with the figures the page showed; a new expense has none to compare", () => {
  assert.match(form("zh-TW", true), /<input type="hidden" name="seen" value="p\|\|repair\|100\|2026-11-12"\/>/);
  assert.doesNotMatch(renderToStaticMarkup(<LocaleProvider locale="zh-TW"><ExpenseForm action={() => {}} properties={[]} units={[]} vendors={[]} categories={[]} submitLabel="Save" locale="zh-TW" lockFinancial={false}
    defaults={{ propertyId: "p", unitId: "", category: "repair", amount: "1", incurredOn: "2026-11-12", vendorName: "", note: "" }} /></LocaleProvider>), /name="seen"/);
});

test("修改支出 also sends what the vendor field showed; a new expense doesn't", () => {
  const html = (id?: string) => renderToStaticMarkup(<LocaleProvider locale="zh-TW"><ExpenseForm action={() => {}} properties={[]} units={[]} vendors={[]} categories={[]} submitLabel="Save" locale="zh-TW" lockFinancial={false}
    defaults={{ ...(id && { id }), propertyId: "p", unitId: "", category: "repair", amount: "1", incurredOn: "2026-11-12", vendorName: "A …0222", note: "" }} /></LocaleProvider>);
  assert.match(html("e"), /<input type="hidden" name="vendorShown" value="A …0222"\/>/); assert.match(html("e"), /<input[^>]*name="vendorName"[^>]*value="A …0222"/);
  assert.doesNotMatch(html(), /vendorShown/);
});

test("MGT-237-AC2: the expense of a moment ago is asked first, and without that answer the same Taipower bill still is", async () => {
  const code = ts.transpileModule(readFileSync(new URL("../server/taipower-action.ts", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const ask = async (again: () => Promise<unknown>) => {
    const exports: Record<string, unknown> = {}, logged: unknown[] = [], session = { locale: "zh-TW", calendar: "gregorian" };
    const mocks: Record<string, unknown> = {
      "next/navigation": {}, "./session": { getSession: async () => session }, "./consent-gate": { requireCurrentConsent: async () => {} }, "./b017-custom-role-governance": { guardEffectiveSession: async () => session }, "./taipower-bill": {},
      "./errors": { FlowError: Error, logServerError: (_: string, error: unknown) => logged.push(error) }, "./same-bill": { sameExpenseJustNow: again, sameTaipowerBill: async () => ({ days: { start: "2026-10-01", end: "2026-10-31" }, amountMinor: 234500, currency: "TWD" }) },
    };
    new Function("require", "exports", code)((id: string) => mocks[id] ?? requireHere(id.startsWith("@/") ? id.replace("@/", "../") : id.replace("./", "../server/")), exports);
    return { text: await (exports.actionSameTaipowerBill as (form: FormData) => Promise<string | null>)(new FormData()), logged: logged.length };
  };
  const bill = await ask(async () => null), both = await ask(async () => ({ day: "2026-11-12", amountMinor: 234500, currency: "TWD" })), failed = await ask(async () => { throw "too slow"; });
    assert.ok(bill.text?.includes("台電帳單已記入 NT$2,345")); assert.ok(both.text?.startsWith("你剛才已記入一筆相同的支出：")); assert.deepEqual([failed.text, failed.logged], [bill.text, 1]);
});
