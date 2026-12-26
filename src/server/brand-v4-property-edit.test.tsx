import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { LocaleProvider } from "../components/locale";
import { PropertyEditForm } from "../components/property-edit-form";
import { PageHeader } from "../components/ui";
import { makeT, type Locale } from "../i18n";
import { electricityGoesToAll } from "../lib/property-electricity-change";
import { shownElectricity, shownRates } from "./property-electricity";

Object.assign(globalThis, { React });
const save = async () => ({ error: "errors.notFound" });
const owners = [{ id: "o1", name: "Sample owner" }];
const stored = { name: "Sample property", city: "", district: "", street: "Sample address", ownerContactId: "o1", meterSerial: "",
  split: "sub", bill: "980.5", usage: "210.000", rate: "5" };
const form = (look?: "v4", values = stored) => <PropertyEditForm look={look} propertyId="p1" owners={owners} save={save} stored={values} />;
const render = (node: React.ReactNode, locale: Locale = "zh-TW") => renderToStaticMarkup(<LocaleProvider locale={locale}>{node}</LocaleProvider>);

test("MGT-238-AC1: both looks render the same controls, options and original values", () => {
  const controls = (html: string) => [...html.matchAll(/<(?:input|select|option)\b[^>]*>/g)].map(([tag]) => tag.replace(/ class="[^"]*"/g, ""));
  for (const values of [stored, { ...stored, bill: "", usage: "", split: "", rate: "" }]) {
    const old = render(form(undefined, values)), next = render(form("v4", values));
    assert.deepEqual(controls(next), controls(old));
    assert.deepEqual([...next.matchAll(/name="([^"]+)"/g)].map(match => match[1]), [
      "propertyId", "openedBill", "openedUsage", "openedSplit", "openedRate",
      "name", "city", "district", "street", "ownerContactId", "meterSerial", "split", "bill", "usage", "rate",
    ]);
    assert.match(old, /<div class="card pad" style="max-width:760px"><div class="fg"><label class="f" for="property-name">/);
    assert.match(old, /<div class="grid2">.*<div class="grid3">.*<button class="btn pri"/);
    assert.doesNotMatch(old, /class="b4|<details\b/);
    assert.match(next, /name="ownerContactId".*<details class="b4-fold"><summary class="b4-h2">進階設定/);
    assert.deepEqual([...next.match(/<details\b.*?<\/details>/)![0].matchAll(/name="([^"]+)"/g)].map(match => match[1]),
      ["meterSerial", "split", "bill", "usage", "rate"]);
    assert.equal((next.match(/class="b4-btn pri/g) ?? []).length, 1);
    assert.doesNotMatch(next, /role="alert"|<details[^>]*\bopen=/);
  }
  assert.match(render(form("v4"), "en"), /<summary class="b4-h2">Advanced settings/);
});

test("MGT-238-AC2: the sentence is due only when saving writes to every home and room", () => {
  const opened = { split: "sub", rate: "5" };
  for (const typed of [opened, { split: "sub", rate: "5.0" }, { split: "sub", rate: " 5 " }, { split: "", rate: "5" }, { split: "", rate: "6" }])
    assert.equal(electricityGoesToAll(opened, typed), false, JSON.stringify(typed));
  for (const typed of [{ split: "sub", rate: "5.5" }, { split: "sub", rate: "" }, { split: "even", rate: "5" }, { split: "owner", rate: "5" }])
    assert.equal(electricityGoesToAll(opened, typed), true, JSON.stringify(typed));
  assert.equal(electricityGoesToAll({ split: "", rate: "" }, { split: "", rate: "" }), false);
  for (const look of [undefined, "v4"] as const) assert.doesNotMatch(render(form(look)), /會套用到此物件/, "nothing is said when the page opens");
  // MGT-241-AC8: where the page shows the rooms' prices, a price for all is written also while no split is chosen.
  assert.deepEqual([["", "7"], ["", ""], ["sub", ""], ["sub", "7"]].map(([split, rate]) => electricityGoesToAll({ split: "", rate: "" }, { split, rate }, true)), [true, false, true, true]);
  assert.equal(electricityGoesToAll(opened, { split: "", rate: "5" }, true), false, "the split taken away, the price as it was: nothing is written");
});

const requireHere = createRequire(import.meta.url);
const route = "src/app/m/properties/[id]/edit/page.tsx";
const code = ts.transpileModule(readFileSync(route, "utf8"), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
} }).outputText;

async function drawPage({ on = false, v3 = false, rates = null, stop }: { on?: boolean; v3?: boolean; rates?: number[] | null; stop?: "consent" | "archive" | "archived" | "property" } = {}) {
  const calls: string[] = [];
  const property = { id: "p1", name: stored.name, address: { line: stored.street }, owner_contact_id: "o1",
    meter_serial: null, split_method: "sub_meter", rate_minor: "500", rates, bill_minor: "98050", usage: stored.usage };
  const read = (name: string, value: unknown, expected?: unknown[]) => async (...args: unknown[]) => {
    calls.push(name);
    if (expected) assert.deepEqual(args, expected);
    if (name === "consent" && stop === "consent") throw new Error("consent required");
    return value;
  };
  const session = { locale: "zh-TW", orgId: "org-1" };
  const mocks: Record<string, unknown> = {
    "@/server/consent-gate": { requireCurrentConsent: read("consent", null, [undefined, "page"]) },
    "@/components/link": { __esModule: true, default: "a" },
    "next/navigation": {
      notFound: () => { throw new Error("not found"); },
      redirect: (href: string) => { throw new Error(href); },
    },
    "@/i18n": { makeT },
    "@/components/property-edit-form": { PropertyEditForm },
    "@/components/ui": { PageHeader },
    "@/server/actions": { actionUpdateProperty: save },
    "@/server/queries": {
      propertyEditor: read("property", stop === "property" ? null : property, [session, "p1"]),
      listOwners: read("owners", owners, [session, "p1"]),
    },
    "@/server/sandbox-data": { displaySampleName: (name: string) => name },
    "@/server/record-archive": { archiveView: read("archive", stop === "archive" ? { state: "missing" }
      : { state: "ready", observed: { archivedAtUtc: stop === "archived" ? "2026-01-01" : null, inherited: [] } }, [session, { kind: "property", id: "p1" }]) },
    "@/server/brand-v4": { pageBrandV4: read("brand", on, ["org-1"]) },
    "@/server/property-electricity": { shownElectricity, shownRates },
    "@/server/brand-v3": { brandV3ReadForOrg: read("brand3", v3, ["org-1"]) },
    "@/server/session": { getSession: read("session", session) },
  };
  const exports: { default?: (args: { params: Promise<{ id: string }> }) => Promise<React.ReactNode> } = {};
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : name.startsWith("react") ? requireHere(name) : assert.fail(name), exports);
  const page = exports.default!({ params: Promise.resolve({ id: "p1" }) });
  return { page, calls };
}

test("the edit route draws its original header and form with the switch off", async () => {
  const { page, calls } = await drawPage();
  const html = render(await page);
  const back = React.createElement("a", { href: "/m/properties/p1" }, "Sample property"); // what the mocked Link draws
  assert.equal(html, render(<><PageHeader title="編輯物件" crumb={back} />{form()}</>));
  assert.deepEqual(calls, ["consent", "session", "archive", "property", "owners", "brand", "brand3"]);
});

test("the edit route only asks for the organization switch after consent, archive and notFound", async () => {
  for (const [stop, message, expected] of [
    ["consent", /consent required/, ["consent"]],
    ["archive", /not found/, ["consent", "session", "archive"]],
    ["archived", /\/m\/archive\/property\/p1/, ["consent", "session", "archive"]],
    ["property", /not found/, ["consent", "session", "archive", "property", "owners"]],
  ] as const) {
    const { page, calls } = await drawPage({ on: true, stop });
    await assert.rejects(page, message);
    assert.deepEqual(calls, expected);
  }
  const { page, calls } = await drawPage({ on: true });
  const html = render(await page);
  assert.deepEqual(calls, ["consent", "session", "archive", "property", "owners", "brand"]);
  assert.match(html, /class="b4".*class="b4-lk b4-back" href="\/m\/properties\/p1".*Sample property<\/a><h1 class="b4-h1">編輯物件<\/h1>/);
  assert.equal((html.match(/<a\b/g) ?? []).length, 1);
  // React puts its own script after the outermost element.
  assert.ok(html.includes(render(<PropertyEditForm look="v4" propertyId="p1" owners={owners} save={save} stored={stored} rates={{ mixed: false }} />).replace(/<script>[\s\S]*<\/script>$/, "")));
});

test("MGT-241-AC8: rooms with different prices leave 每度電價 empty and say so, in both looks; one price is shown; 2.0 keeps the meter's", async () => {
  const value = (html: string, name: string) => html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))![0].match(/ value="([^"]*)"/)?.[1] ?? "";
  const plain = (html: string) => html.replace(/<[^>]+>/g, "");
  for (const on of [false, true]) {
    const drawn = async (rates: number[] | null) => render(await (await drawPage({ on, v3: true, rates })).page);
    const several = await drawn([5, 6]);
    assert.deepEqual(["openedRate", "rate", "openedRates"].map(name => value(several, name)), ["", "", "rooms"]);
    assert.match(plain(several), /各房間的每度電價不同，請到房間資料修改。在此填寫，會套用到此物件的所有戶別和房間。/);
    assert.match(several, /<a[^>]*href="\/m\/properties\/p1"[^>]*>房間資料<\/a>/);
    const others = [await drawn([7.25]), await drawn([0]), await drawn(null)];
    assert.deepEqual(others.map(html => value(html, "rate")), ["7.25", "", "5"]);
    for (const html of others) { assert.doesNotMatch(html, /property-rate-mixed/); }
    for (const html of [several, ...others]) assert.doesNotMatch(plain(html), /更改分攤方式或每度電價/, "MGT-238-AC2: said only once something is changed");
  }
  const old = render(await (await drawPage({ rates: [5, 6] })).page);
  assert.equal(value(old, "rate"), "5"); assert.doesNotMatch(old, /openedRates|property-rate-mixed/);
});
