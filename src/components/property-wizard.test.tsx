import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { makeT } from "@/i18n";
import type { PropertyListResult } from "@/server/b3-properties-list";

const previousReact = Object.getOwnPropertyDescriptor(globalThis, "React");
test.before(() => Object.defineProperty(globalThis, "React", { value: React, configurable: true }));
test.after(() => {
  if (previousReact) Object.defineProperty(globalThis, "React", previousReact);
  else Reflect.deleteProperty(globalThis, "React");
});

// Ron's staging regression: choose the owner type before showing its fields.
// Render the actual wizard with only its initial owner-mode state varied.
function compile(path: string, mocks: Record<string, unknown>) {
  const url = new URL(path, import.meta.url);
  const requireHere = createRequire(url);
  const code = ts.transpileModule(readFileSync(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : requireHere(name), exports);
  return exports;
}

function wizard(mode: "" | "new" | "existing") {
  let stateIndex = 0;
  const { PropertyWizard } = compile("./property-wizard.tsx", {
    "@/server/actions": { actionCreateProperty: () => assert.fail("no submit during render") },
    react: {
      ...React,
      useState: (initial: unknown) => {
        stateIndex++;
        return [stateIndex === 2 ? mode : stateIndex === 3 && mode === "existing" ? "fixture-owner" : initial, () => {}];
      },
    },
  }) as { PropertyWizard: typeof import("./property-wizard").PropertyWizard };
  return renderToStaticMarkup(<PropertyWizard owners={[{ id: "fixture-owner", name: "Synthetic owner" }]} />);
}

const newFields = [
  /data-testid="owner-name"/, /data-testid="owner-phone"/, /name="ownerPhoneCountry"/,
  /<input[^>]*name="ownerEmail"/, /<input[^>]*type="checkbox"[^>]*name="canViewTenantPhone"/,
];
const nextButton = (html: string) => html.match(/<button[^>]*data-testid="wizard-next"[^>]*>/)?.[0] ?? "";

test("step 1: no owner choice, no owner fields, Next disabled", () => {
  const html = wizard("");
  for (const field of newFields) assert.doesNotMatch(html, field);
  assert.doesNotMatch(html, /fixture-owner/);
  assert.doesNotMatch(html, /<input[^>]*type="radio"[^>]*checked/);
  assert.match(nextButton(html), /disabled=""/);
});

test("step 1: new owner shows its fields only, Next enabled", () => {
  const html = wizard("new");
  for (const field of newFields) assert.match(html, field);
  assert.match(html, /name="ownerMode" value="new"/);
  assert.doesNotMatch(html, /fixture-owner/);
  assert.ok(nextButton(html));
  assert.doesNotMatch(nextButton(html), /disabled/);
});

test("step 1: existing owner shows only its selection, Next enabled", () => {
  const html = wizard("existing");
  for (const field of newFields) assert.doesNotMatch(html, field);
  assert.match(html, /<option value="fixture-owner" selected="">Synthetic owner<\/option>/);
  assert.match(html, /name="ownerMode" value="fixture-owner"/);
  assert.ok(nextButton(html));
  assert.doesNotMatch(nextButton(html), /disabled/);
});

test("MGT-112: add-property entry shows the existing working text when its Link is pending", () => {
  const data: PropertyListResult = {
    state: "ready", q: "", page: 1, hasNext: false, total: 1, totals: { occupied: 0, rooms: 1 },
    rows: [{ id: "fixture-property", name: "Synthetic property", address: "", occupied: 0, rooms: 1, endingSoon: false }],
  };
  for (const pending of [false, true]) {
    const { PropertiesListView } = compile("./v3/m/properties/list.tsx", {
      "../../../property-entry-status": {
        get PropertyEntryStatus() {
          return compile("./property-entry-status.tsx", { "next/link": { useLinkStatus: () => ({ pending }) } }).PropertyEntryStatus;
        },
      },
    }) as { PropertiesListView: typeof import("./v3/m/properties/list").PropertiesListView };
    const html = renderToStaticMarkup(<PropertiesListView data={data} locale="zh-TW" params={{}} actions={{ canCreate: true, canImport: false, emptyAction: null }} />);
    const entry = html.match(/<a[^>]*href="\/m\/properties\/new"[^>]*>(.*?)<\/a>/)?.[1] ?? "";
    if (pending) {
      assert.match(entry, /aria-busy="true"/);
      assert.ok(entry.includes(makeT("zh-TW")("i_portal_working")));
    } else {
      assert.equal(entry, "新增物件");
    }
  }
});
