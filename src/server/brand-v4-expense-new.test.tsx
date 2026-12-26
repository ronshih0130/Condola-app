import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { ExpenseForm, type ExpenseFormProps } from "../components/expense-form";
import { ExpenseFormV4 } from "../components/v4/expense-form";
import { CorrectForm } from "../components/v3/m/expenses/correct-form";
import { expenseCorrectStaffCopy } from "../i18n/lanes/brand-v3-expense-correct-staff";
import { expenseSavesText } from "../i18n/lanes/brand-v4-expense-new";

(globalThis as { React?: typeof React }).React = React;
// Made-up data only. What the two forms do in a browser: b074-record-money-form.test.tsx (MGT-198-AC7).
const props: ExpenseFormProps = { action: () => {}, properties: [{ id: "p", name: "示範公寓" }, { id: "q", name: "示範大樓" }], units: [{ id: "u", propertyId: "p", label: "101" }, { id: "w", propertyId: "q", label: "201" }], vendors: [{ id: "v", name: "示範水電行" }],
  categories: [{ value: "repair", label: "維修" }, { value: "utility", label: "水電" }], lockFinancial: false, locale: "zh-TW", submitLabel: "新增支出",
  defaults: { propertyId: "p", unitId: "u", category: "utility", amount: "1200", incurredOn: "2026-12-22", vendorName: "", note: "" } };
const controls = (html: string) => [...html.matchAll(/<(input|select|textarea|button) [^>]*>/g)].map(([tag, name]) => {
  const at = (key: string) => new RegExp(` ${key}="([^"]*)"`).exec(tag)?.[1] ?? null;
  return [name, at("name"), at("type"), at("value"), at("data-testid"), / required=/.test(tag), / disabled=/.test(tag)].join("|");
}).sort();
const options = (html: string) => [...html.matchAll(/<option([^>]*)>([^<]*)/g)].map(match => match[1] + match[2]);

test("the same fields, values and choices in both designs, for a new expense and for one whose amount is locked", () => {
  for (const more of [{}, { lockFinancial: true, defaults: { ...props.defaults, id: "e1" } }]) {
    const old = renderToStaticMarkup(<ExpenseForm {...props} {...more} longNote />), now = renderToStaticMarkup(<ExpenseFormV4 {...props} {...more} />);
    assert.deepEqual(controls(now), controls(old)); assert.deepEqual(options(now), options(old));
    assert.doesNotMatch(old, /b4-/); assert.doesNotMatch(now, /class="(?:[^"]* )?(?:btn|inp|fg|card|f)(?: [^"]*)?"/);
  }
});

test("備註 has several lines in 4.0, for a new expense and an edited one, and one line before", () => {
  const note = (html: string) => /<(input|textarea)[^>]* name="note"[^>]*>/.exec(html)?.[1], with2 = { ...props, defaults: { ...props.defaults, note: "第一行\n第二行" } };
  assert.deepEqual([<ExpenseForm key="a" {...with2} />, <ExpenseForm key="b" {...with2} longNote />, <ExpenseFormV4 key="c" {...with2} />].map(form => note(renderToStaticMarkup(form))), ["input", "textarea", "textarea"]);
  assert.match(renderToStaticMarkup(<ExpenseFormV4 {...with2} />), />第一行\n第二行<\/textarea>/);
});

test("what saving does stands above the button, once, and only where the page says it", () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const html = renderToStaticMarkup(<ExpenseFormV4 {...props} says={expenseSavesText(locale)} />).replaceAll("&#x27;", "'");
    assert.ok(html.indexOf(expenseSavesText(locale)) > 0 && html.indexOf(expenseSavesText(locale)) < html.indexOf('data-testid="expense-save"'));
    assert.equal(html.match(/b4-btn pri/g)?.length, 1);
  }
  assert.ok(!renderToStaticMarkup(<ExpenseFormV4 {...props} />).includes(expenseSavesText("zh-TW")));
});

test("更正 in 4.0: the same fields, words and order as in 3.0", () => {
  const shown = (v4: boolean, bill: boolean) => renderToStaticMarkup(<CorrectForm v4={v4} copy={expenseCorrectStaffCopy("zh-TW")} calculate="試算" edit="修改" now={bill ? null : "目前記錄為 NT$60,000。"} initial={{ amount: "60000", billTo: "owner" }}
    choices={[{ value: "owner", label: "屋主", effect: bill ? "EFFECT" : undefined }, { value: "manager", label: "管理公司" }]} expenseId="e" bill={bill} action={async state => state} />);
  const words = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
  for (const bill of [false, true]) {
    const old = shown(false, bill), now = shown(true, bill);
    assert.equal(words(now), words(old)); assert.deepEqual(controls(now), controls(old)); assert.doesNotMatch(old, /b4-/); assert.doesNotMatch(now, /class="(?:btn|inp|fg|f|card|v3)/);
  }
});

test("the page: brand_v4 off is the page as it was, on is 4.0 with the same reads; without 3.0 no 4.0 and no question before saving", async () => {
  const file = "src/app/m/expenses/new/page.tsx", source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const real = createRequire(`${process.cwd()}/${file}`), choices = { properties: props.properties, units: [{ id: "u", property_id: "p", label: "101" }], vendors: props.vendors };
  const run = async (v3: boolean, v4: boolean, query: Record<string, string> = {}) => {
    const calls: string[] = [], given: Record<string, unknown>[] = [];
    const form = (name: string) => function Form({ says, ...rest }: Record<string, unknown>) { given.push(rest); return <p>{`${name}${says ? ` ${says}` : ""}`}</p>; };
    const link = ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>;
    const stubs: Record<string, unknown> = { "@/components/link": { __esModule: true, default: link }, "next/navigation": { redirect: (to: string) => { throw new Error(to); }, notFound: () => { throw new Error("404"); } },
      "@/components/expense-form": { ExpenseForm: form("OLD") }, "@/components/v4/expense-form": { ExpenseFormV4: form("V4") }, "@/components/v4/expense-frame": { ExpenseFrameV4: ({ title, back, backHref, children }: { title: string; back: string; backHref: string; children: React.ReactNode }) => <div className="b4"><a href={backHref}>{back}</a><h1>{title}</h1>{children}</div> },
      "@/components/ui": { ...real("../../../../components/ui"), PageHeader: ({ title, crumb }: { title: string; crumb: React.ReactNode }) => <h1>{title}{crumb}</h1> },
      "@/server/consent-gate": { requireCurrentConsent: async () => null }, "@/server/session": { getSession: async () => ({ orgId: "o", locale: "zh-TW", kind: "staff", role: "manager" }) },
      "@/server/expenses": { ...real("../../../../server/expenses"), expenseFormOptions: async () => { calls.push("choices"); return choices; } }, "@/server/expense-actions": {}, "@/server/auth-actions": {}, "@/server/taipower-action": {},
      "@/server/brand-v3": { brandV3ReadForOrg: async () => v3 }, "@/server/brand-v4": { pageBrandV4: async () => v4 } };
    const compiled = { exports: {} as { default: (props: object) => Promise<React.ReactNode> } };
    new Function("require", "exports", "module", source)((name: string) => stubs[name] ?? (/^@\//.test(name) ? real(name.replace("@/", "../../../../")) : real(name)), compiled.exports, compiled);
    const out = renderToStaticMarkup(<>{await compiled.exports.default({ searchParams: Promise.resolve(query) })}</>);
    const { check, ...rest } = given[0];
    return { out, calls, rest: JSON.stringify(rest), asks: Boolean(check) };
  };
  const old = await run(true, false), now = await run(true, true), v2 = await run(false, true);
  assert.deepEqual([now.calls, now.rest, now.asks], [old.calls, old.rest, true]);
  assert.match(old.out, /OLD/); assert.doesNotMatch(old.out, /b4|V4/); assert.match(now.out, /^<div class="b4"><a href="\/m\/expenses">支出.*<h1>新增支出<\/h1><p>V4 儲存後會直接記帳/);
  assert.deepEqual([v2.asks, /OLD/.test(v2.out), v2.rest], [false, true, old.rest]);
  assert.match((await run(true, true, { error: "errors.expenseAmount" })).out, /class="b4-note danger" role="alert"[^>]*>請輸入大於 0/);
  // Nobody said which of several vendors: the name stands there again. Only an id is in the address, and only one of this company's.
  for (const v4 of [false, true]) for (const [vendor, name] of [["v", "示範水電行"], ["x", ""]]) assert.equal(JSON.parse((await run(true, v4, { error: "errors.vendorChoose", vendor })).rest).defaults.vendorName, name);
  assert.match((await run(true, true, { error: "errors.vendorChoose", vendor: "v" })).out, /role="alert"[^>]*>請選擇廠商</);
});
