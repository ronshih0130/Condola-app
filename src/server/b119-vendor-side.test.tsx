import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { VendorCaseView, type VendorCaseViewProps } from "../components/v3/vendor/vendor-case";
import { vendorCaseCopy } from "../i18n/lanes/brand-v3-vendor-case";
import { loadVendorCase, parseVendorCase, type VendorCase } from "./b105-vendor-case";

// B-119 B4 (MGT-152-AC4): display the company-recorded acceptance, but let the vendor decline it.
const token = Buffer.alloc(32, 7).toString("base64url");
const props: VendorCaseViewProps = { locale: "zh-TW", token, heading: "浴室天花板滴水", company: "安居物業",
  stage: "accept", presetDate: null, scheduledOn: null, ownerWaitVersion: 2, estimates: true };
const stages = ["accept", "open", "owner_wait", "declined", "closed", "unavailable"] as const;
const proxy = { recordedOn: "2026-12-05" };
const view = (overrides: Partial<VendorCaseViewProps> = {}) => renderToStaticMarkup(<VendorCaseView {...props} {...overrides} />);
const hash = (html: string) => createHash("sha256").update(html).digest("hex");
const base: VendorCase = { company: props.company, closed: false, decision: "accepted", agreedCompletionOn: null,
  scheduledOn: null, ownerWaitVersion: null, estimates: true, photos: [], estimate: null };

test("active proxy acceptance: localized lead and existing decline controls, no accept", () => {
  for (const stage of ["open", "owner_wait"] as const) {
    for (const locale of ["zh-TW", "en"] as const) {
      const company = locale === "zh-TW" ? props.company : "Acme";
      const copy = vendorCaseCopy(locale);
      const html = view({ stage, locale, company, proxy });
      const line = locale === "zh-TW" ? "安居物業已記錄你接下此案（12/5）。"
        : "Acme recorded that you took this work order (12/5).";
      assert.ok(html.includes(`<p role="status">${line}</p>`), `${stage} ${locale}`);
      assert.match(html, /class="v-token-lead"/);
      if (stage === "owner_wait") assert.ok(html.includes(copy.leadWait), "retain the existing wait lead");
      const [outside, sheet] = html.split("<dialog");
      assert.match(outside, /class="v-token-secondary v-case-block"[^>]*aria-haspopup="dialog"/);
      assert.ok(outside.includes(`>${copy.decline}<`));
      assert.ok(sheet?.includes(copy.declineTitle) && sheet.includes(copy.declineReason)
        && sheet.includes(`>${copy.declineConfirm}<`) && sheet.includes(`>${copy.cancel}<`));
      assert.match(sheet, /name="reason"[^>]*maxLength="500"|maxLength="500"[^>]*name="reason"/i);
      assert.doesNotMatch(sheet, /required=/);
      assert.ok(!html.includes(`>${copy.accept}<`));
      assert.doesNotMatch(html, /type="date"/);
    }
  }
});

test("OFF parity: null and absent match in every stage, including the pre-B4 rendered markup", () => {
  // Captured by rendering the identical fixture before the B4 implementation.
  // Spec-Change: B-119 B4 (MGT-152-AC4) only changes active proxy cases.
  const baseline = {
    accept: "8527fc42bae0b75f6622e261226639ffe45eee72159c497d2393259bad0dd3c9",
    open: "6ffa0a919feb78628d25f9f5721ea5f8343251b5c22e20efe80644b0201e8bce",
    owner_wait: "d7a08b574139ea185c27cde4d96db1df5f7eb6ba0f271ba0e8030d23b4e9e401",
    declined: "db1aabe9285d4391df373ec8f6645f885b122764a20a957f0d7f6c5ecf8132f1",
    closed: "d2be40f91a32adda73fd259e57cc6b88d2f1e69e232f62112a1b4d9e07bc9461",
    unavailable: "cdaffc1ddab62b5ec70a029bb164c5066a4df824eb9ab8c43a35ea85da1c77f4",
  };
  for (const stage of stages) {
    for (const locale of ["zh-TW", "en"] as const) {
      assert.equal(view({ stage, locale, proxy: null }), view({ stage, locale }), `${stage} ${locale}`);
    }
    assert.equal(hash(view({ stage, proxy: null })), baseline[stage], stage);
  }
});

test("proxy does not change accept, declined, closed or unavailable", () => {
  for (const stage of ["accept", "declined", "closed", "unavailable"] as const) {
    for (const locale of ["zh-TW", "en"] as const) {
      assert.equal(view({ stage, locale, proxy }), view({ stage, locale }), `${stage} ${locale}`);
    }
  }
});

test("case decoder accepts a real calendar date, defaults to null, rejects malformed proxy", async () => {
  assert.deepEqual(parseVendorCase({ ...base, proxy }).proxy, proxy);
  assert.deepEqual(parseVendorCase({ ...base, proxy: { recordedOn: "2028-02-29" } }).proxy, { recordedOn: "2028-02-29" });
  assert.equal(parseVendorCase(base).proxy, null);
  assert.equal(parseVendorCase({ ...base, proxy: null }).proxy, null);
  for (const bad of ["2026-12-05", [], {}, { recordedOn: 20261205 }, { recordedOn: null },
    { recordedOn: "2026-02-29" }, { recordedOn: "2026-04-31" }, { recordedOn: "0000-01-01" },
    { recordedOn: "2026-12-05\n" }, { recordedOn: "2026-1-01" }]) {
    assert.throws(() => parseVendorCase({ ...base, proxy: bad }), /Malformed vendor case/);
  }
  assert.deepEqual(await loadVendorCase(token, async () => ({ ...base, proxy })), { state: "ready", value: { ...base, proxy } });
  assert.deepEqual(await loadVendorCase(token, async () => ({ ...base, proxy: { recordedOn: "2026-02-30" } })), { state: "unavailable" });
});

// Exercise the actual proxy view handlers using the same stub-hook pattern as token-shell.test.tsx.
// Its real decision controller uses the mocked fetch and reload, not any live endpoint.
test("proxy decline opens the existing sheet, posts declined to the existing endpoint and reloads", async t => {
  let opened = 0;
  let reloaded = 0;
  const calls: { url: string; method: string | undefined; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ status: "recorded" }), { status: 200 });
  });
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { reload: () => { reloaded++; } } } });
  try {
    // Spec-Change: VEN-01, the case is drawn on the server; its decision buttons are their own browser part, compiled the same way.
    let ids = 0;
    const hooks = {
      ...React, useId: () => `test-${++ids}`,
      useRef: () => ({ current: { showModal: () => { opened++; }, close: () => {} } }),
      useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, () => {}],
    };
    const load = (path: string, parts: Record<string, unknown> = {}) => {
      const file = new URL(path, import.meta.url);
      const requireHere = createRequire(file);
      const output = ts.transpileModule(readFileSync(file, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      }).outputText;
      const exports: Record<string, unknown> = {};
      new Function("require", "exports", output)((name: string) => name === "react" ? hooks : parts[name] ?? requireHere(name), exports);
      return exports;
    };
    const exports = load("../components/v3/vendor/vendor-case.tsx", {
      "./vendor-case-decision": load("../components/v3/vendor/vendor-case-decision.tsx"),
    });
    const Component = exports.VendorCaseView as (p: VendorCaseViewProps) => React.ReactNode;
    type Element = React.ReactElement<Record<string, unknown>>;
    function all(node: React.ReactNode): Element[] {
      if (Array.isArray(node)) return node.flatMap(all);
      if (!React.isValidElement(node)) return [];
      const element = node as Element;
      if (typeof element.type === "function") return all((element.type as (p: Record<string, unknown>) => React.ReactNode)(element.props));
      return [element, ...all(element.props.children as React.ReactNode)];
    }
    for (const stage of ["open", "owner_wait"] as const) {
      const nodes = all(Component({ ...props, stage, proxy }));
      const decline = nodes.find(node => node.type === "button" && node.props["aria-haspopup"] === "dialog")!;
      assert.equal(decline.props.children, vendorCaseCopy(props.locale).decline);
      (decline.props.onClick as () => void)();
      const sheet = nodes.find(node => node.type === "dialog")!;
      const form = all(sheet).find(node => node.type === "form")!;
      assert.ok(form);
      (form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault() {} });
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(opened, 2);
    assert.equal(reloaded, 2);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.url, "/api/vendor-jobs/case-decision");
      assert.equal(call.method, "POST");
      assert.match(String(call.body.requestId), /^[0-9a-f-]{36}$/);
      assert.deepEqual(call.body, { token, requestId: call.body.requestId, decision: "declined", reason: null });
    }
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
