// MGT-218-AC6: the sentence under the category of a cost that is in an issued owner's report.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { errorText } from "../i18n/errors";
import { makeT } from "../i18n";
import { ExpenseForm } from "./expense-form";
import { LocaleProvider } from "./locale";

Object.assign(globalThis, { React });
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
