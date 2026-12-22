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

function wizard(mode: "" | "new" | "existing", whole = false, step = 1, roomCount = 1) {
  let stateIndex = 0;
  const { PropertyWizard } = compile("./property-wizard.tsx", {
    "@/server/actions": { actionCreateProperty: () => assert.fail("no submit during render") },
    react: {
      ...React,
      useState: (initial: unknown) => {
        stateIndex++;
        return [stateIndex === 1 ? step : stateIndex === 2 ? mode : stateIndex === 3 && mode === "existing" ? "fixture-owner" : whole && stateIndex === 4 ? "whole_unit" : whole && stateIndex === 19 ? [{ label: "整層", type: "whole_home", rent: "", opening: "" }] : stateIndex === 19 && roomCount > 1 ? Array.from({ length: roomCount }, () => ({ label: "", type: "", rent: "", opening: "" })) : initial, () => {}];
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
          return compile("./property-entry-status.tsx", { "@/components/link": { useLinkStatus: () => ({ pending }) } }).PropertyEntryStatus;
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

test("UX 12/07: property wizard prefilled whole-unit label has no matching placeholder", () => {
  for (const whole of [false, true]) {
    const html = wizard("new", whole);
    if (whole) assert.match(html, /data-testid="whole-unit-name"[^>]*value="整層"/);
    for (const [field] of html.matchAll(/<(?:input|textarea)\b[^>]*>/g)) {
      const ph = /placeholder="([^"]*)"/.exec(field)?.[1];
      const value = /value="([^"]*)"/.exec(field)?.[1];
      if (ph !== undefined) assert.notEqual(ph, value, field);
    }
  }
});

test("UX 12/07 follow-up: property wizard steps omit value-like placeholders and keep the whole-unit label", () => {
  const fields = ["property-name", "property-city", "property-district", "property-street", "property-rate",
    ...[0, 1, 2].flatMap(index => [`room-${index}-label`, `room-${index}-rent`])];
  for (const step of [1, 2, 3, 4]) {
    const html = wizard("new", false, step, 3);
    assert.doesNotMatch(html, /placeholder="(?:松德路|台北市|松山區|100|12000|6\.00|12)"/);
    for (const testid of fields) {
      const field = html.match(new RegExp(`<input[^>]*data-testid="${testid}"[^>]*>`))?.[0];
      assert.ok(field, testid);
      assert.doesNotMatch(field, /\bplaceholder=/, testid);
    }
    const number = html.match(/<input[^>]*name="number"[^>]*>/)?.[0];
    assert.ok(number);
    assert.doesNotMatch(number, /\bplaceholder=/);
  }
  const whole = wizard("new", true, 3);
  assert.match(whole, /data-testid="whole-unit-name"[^>]*value="整層"/);
  assert.doesNotMatch(whole, /placeholder="(?:松德路|台北市|松山區|100|12000|6\.00|12)"/);
});

test("UX 12/07: step 4 rejects unselected split and renders the existing field error", () => {
  let index = 0;
  const states: unknown[] = [4, "existing", "fixture-owner", "by_room", "", "", "Synthetic", "台北市", "", "測試路", "1", "", "", "+886", "", "3F", "3F", "", [{ label: "A", type: "suite", rent: "12000", opening: "" }], [], "", true, false];
  const { PropertyWizard } = compile("./property-wizard.tsx", {
    "@/server/actions": { actionCreateProperty: () => assert.fail("no submit") },
    "./submit-token": { useMountSubmitToken: () => "fixture-submit" },
    "./locale": { useT: () => makeT("zh-TW"), useLocale: () => "zh-TW" },
    react: { ...React, useActionState: () => [{ error: "" }, () => assert.fail("no submit")], useEffect: () => {},
      useMemo: (fn: () => unknown) => fn(), useRef: (initial: unknown) => ({ current: initial }),
      useState: (initial: unknown) => { const i = index++; return [i in states ? states[i] : initial, (next: unknown) => { states[i] = next; }]; },
    },
  }) as { PropertyWizard: typeof import("./property-wizard").PropertyWizard };
  const render = () => { index = 0; return PropertyWizard({ owners: [{ id: "fixture-owner", name: "Synthetic" }] }); };
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "HTMLButtonElement");
  class SubmitButton { dataset = { testid: "submit-property" }; }
  Object.defineProperty(globalThis, "HTMLButtonElement", { value: SubmitButton, configurable: true });
  try {
    let prevented = false;
    const submit = () => render().props.onSubmit({ nativeEvent: { submitter: new SubmitButton() }, preventDefault: () => { prevented = true; } });
    submit();
    assert.equal(prevented, true);
    const html = renderToStaticMarkup(render());
    assert.match(html, /分攤方式未完成，請確認後再繼續。/);
    assert.match(html, /<select[^>]*data-testid="property-split"[^>]*aria-invalid="true"/);
    states[4] = "owner"; states[20] = ""; prevented = false;
    submit(); assert.equal(prevented, false, "owner pays is an explicit valid selection");
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "HTMLButtonElement", descriptor);
    else Reflect.deleteProperty(globalThis, "HTMLButtonElement");
  }
});
