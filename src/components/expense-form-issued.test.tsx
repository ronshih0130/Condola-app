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
import { ExpenseFormV4 } from "./v4/expense-form";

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

for (const [look, Form] of [["3.0", ExpenseForm], ["4.0", ExpenseFormV4]] as const) test(`${look}: a name that several vendors have is asked for, and who is saved is already chosen`, () => {
  const vendors = [{ id: "v1", name: "A", label: "A …0111" }, { id: "v2", name: "A", label: "A …0222" }, { id: "v3", name: "B" }];
  const html = (vendorName: string, own?: string, vendorTyped?: string) => renderToStaticMarkup(<LocaleProvider locale="zh-TW"><Form action={() => {}} properties={[]} units={[]} vendors={vendors} categories={[]} submitLabel="Save" locale="zh-TW" lockFinancial={false}
    defaults={{ ...(own !== undefined && { id: "e", vendorId: own }), propertyId: "p", unitId: "", category: "repair", amount: "1", incurredOn: "2026-11-12", vendorName, vendorTyped, note: "" }} /></LocaleProvider>);
  const which = (text: string) => /<select[^>]*name="vendorId"[^>]*>(.*?)<\/select>/.exec(text), hidden = (text: string, name: string) => new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`).exec(text)?.[1];
  assert.match(which(html("A"))![0], / required=""/);
  const id = /<select[^>]* id="([^"]+)"[^>]*name="vendorId"/.exec(html("A"))![1];
  assert.ok(look === "4.0" ? /<label class="b4-f">請選擇廠商<select/.test(html("A")) : html("A").includes(`<label class="f" for="${id}">請選擇廠商</label>`)); assert.ok(!html("B").includes("請選擇廠商"));
  assert.equal(which(html("A"))![1], '<option value="" selected="">請選擇</option><option value="v1">A …0111</option><option value="v2">A …0222</option>');
  assert.match(which(html("A", "v2"))![1], /<option value="v2" selected="">A …0222<\/option>/);
  // Asked again after a save without an answer: the typed name stands in the field, nobody is chosen, and who is stored is still said.
  const again = html("B", "v3", "A"); assert.match(which(again)![1], /^<option value="" selected="">/); assert.match(again, /name="vendorName"[^>]* value="A"/); assert.equal(hidden(again, "vendorShown"), "B");
  assert.deepEqual([hidden(html("A", "v2"), "vendorShown"), hidden(html("A", "v2"), "vendorShownId")], ["A", "v2"]);
  assert.deepEqual([hidden(html("A"), "vendorFor"), hidden(html("B"), "vendorFor"), hidden(html("C"), "vendorFor")], ["A", "B", undefined]);
  for (const [name, id] of [["B", "v3"], ["", undefined], ["C", undefined]] as const) assert.deepEqual([which(html(name)), hidden(html(name), "vendorId"), hidden(html(name), "vendorShown")], [null, id, undefined], name);
  assert.deepEqual([...html("").matchAll(/<datalist[^>]*>(.*?)<\/datalist>/g)].map(m => m[1]), ['<option value="A"></option><option value="B"></option>'], "a name stands in the list once");
});

test("MGT-237-AC2: the expense of a moment ago is asked first; without that answer the form is told so and saves nothing, without the one about the Taipower bill it saves as before", async () => {
  const code = ts.transpileModule(readFileSync(new URL("../server/taipower-action.ts", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const found = async (): Promise<unknown> => ({ days: { start: "2026-10-01", end: "2026-10-31" }, amountMinor: 234500, currency: "TWD" });
  const ask = async (again: () => Promise<unknown>, sameTaipowerBill = found) => {
    const exports: Record<string, unknown> = {}, logged: unknown[] = [], session = { locale: "zh-TW", calendar: "gregorian" };
    const mocks: Record<string, unknown> = {
      "next/navigation": {}, "./session": { getSession: async () => session }, "./consent-gate": { requireCurrentConsent: async () => {} }, "./b017-custom-role-governance": { guardEffectiveSession: async () => session }, "./taipower-bill": {},
      "./errors": { FlowError: Error, logServerError: (_: string, error: unknown) => logged.push(error) }, "./same-bill": { sameExpenseJustNow: again, sameTaipowerBill },
    };
    new Function("require", "exports", code)((id: string) => mocks[id] ?? requireHere(id.startsWith("@/") ? id.replace("@/", "../") : id.replace("./", "../server/")), exports);
    return { text: await (exports.actionSameTaipowerBill as (form: FormData) => Promise<string | null | { failed: true }>)(new FormData()), logged: logged.length };
  };
  const bill = await ask(async () => null), both = await ask(async () => ({ day: "2026-11-12", amountMinor: 234500, currency: "TWD" })), slow = async () => { throw "too slow"; }, failed = await ask(slow), noBill = await ask(async () => null, slow);
  assert.match(String(bill.text), /台電帳單已記入 NT\$2,345/); assert.match(String(both.text), /^你剛才已記入一筆相同的支出：/);
  assert.deepEqual([failed, noBill], [{ text: { failed: true }, logged: 1 }, { text: null, logged: 1 }]);
});

test("修改支出 is another form when the page comes back with another stored vendor, so an untouched field never brings the old one back", () => {
  const key = (vendorId: string, vendorName: string, id: string | undefined = "e") => ExpenseForm({ action: () => {}, properties: [], units: [], vendors: [], categories: [], submitLabel: "Save", locale: "zh-TW", lockFinancial: false,
    defaults: { id, vendorId, vendorName, propertyId: "p", unitId: "", category: "repair", amount: "1", incurredOn: "2026-11-12", note: "" } }).key;
  assert.equal(key("v1", "A"), key("v1", "A"));
  assert.equal(new Set([key("v1", "A"), key("v2", "A"), key("v1", "A new"), key("", "")]).size, 4);
});
