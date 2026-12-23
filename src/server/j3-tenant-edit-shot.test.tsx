import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as pay from "../components/v3/tenant/pay";
import { uploadReportScreenshot } from "../lib/b086-screenshot";
import { tenantPayState } from "./b090-tenant-pay-rules";
import type { TenantPayView } from "./b090-tenant-pay";
import type { Session } from "./types";
import { b086Copy as c } from "../i18n/lanes/brand-v3-b086";
import * as formRules from "./b090-tenant-pay-form";
import * as transport from "../lib/b086-screenshot";

// MGT-156-AC4/AC6 + TEN-53-AC8; hub #281 J3 lane rulings; RT-PAY-EDIT, R30-TEN-SHOT, R10-PAY-SHOT-FULL.
const paymentId = "10000000-0000-4000-8000-000000000001";
const leaseId = "10000000-0000-4000-8000-000000000002";
const session = { kind: "tenant", userId: "u", orgId: "o", locale: "zh-TW" } as Session;
const ready: Extract<TenantPayView, { state: "ready" }> = {
  state: "ready", currency: "TWD", pay: tenantPayState(
    { state: "due", overdue: false, balanceMinor: 100, paidMinor: 0, currency: "TWD" },
    { pendingMinor: 100, nextDue: { month: "2026-12", dueOn: "2026-12-05" }, overdue: null, paidMonth: null }, true),
  today: "2026-12-01", lastLast5: null, redo: null, account: null, history: [], olderMonths: false,
  ownPending: [{ id: paymentId, amountMinor: 100, currency: "TWD", paidOn: "2026-12-01", last5: "12345", reference: "" }], editEnabled: true,
};
const noop = async () => {};
const routePath = "src/components/v3/tenant/pay-route.tsx";
const requireHere = createRequire(import.meta.url);
const routeSource = readFileSync(routePath, "utf8");

async function renderRoute({ brandOn, editOn, shotOn, listed, target = paymentId, failFlag = false, withdraw = false }:
  { brandOn: boolean; editOn: boolean; shotOn: boolean; listed: boolean; target?: string; failFlag?: boolean; withdraw?: boolean }) {
  const calls: unknown[] = [];
  // The page's brand gate produces the legacy boundary; B-117's combined gate is represented by editEnabled.
  const view: TenantPayView = brandOn ? { ...ready, editEnabled: editOn } : { state: "off" };
  const mocks: Record<string, unknown> = {
    "../../../server/b086-screenshots": {
      screenshotsEnabledForOrg: async (org: string) => { calls.push(["flag", org]); return shotOn && !failFlag; },
      screenshotListed: async (s: Session, id: string) => { calls.push(["listed", s, id]); return listed; },
    },
    "../../../server/b090-tenant-pay": { tenantPayView: async () => view },
    "./pay": pay,
    "../notifications/tenant-landing": {},
    "../../../server/brand-v4": { pageBrandV4: async () => false }, // Brand 4.0 off: this page is the 3.0 one
    "../../v4/tenant-pay": { tenantPayFitsV4: () => true },
  };
  const code = ts.transpileModule(routeSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error("Unmocked dependency: " + name);
  }, exports);
  const Route = exports.TenantPayV3Route as (props: unknown) => React.ReactElement<{ children: React.ReactElement }>;
  const boundary = Route({ session, leaseId, place: "P", company: "安居物業", brand: "租多啦", report: false, errorKey: undefined,
    ...(withdraw ? { withdraw: target } : { edit: target }), change: { edit: noop, withdraw: noop }, action: noop, legacy: async () => <p>legacy</p> });
  const child = boundary.props.children;
  const body = child.type as (props: unknown) => Promise<React.ReactElement>;
  // Normalize only the fresh request ID so repeated renders compare equal.
  const element = await body(child.props);
  const html = renderToStaticMarkup(element).replace(/name="requestId" value="[^"]+"/g, 'name="requestId" value="render"');
  return { html, calls };
}

test("MGT-156-AC6: all three flags required in edit; any OFF matches the existing route", async () => {
  for (const brandOn of [false, true]) for (const editOn of [false, true]) for (const shotOn of [false, true]) {
    const opts = { brandOn, editOn, shotOn, listed: true };
    const { html, calls } = await renderRoute(opts);
    if (brandOn && editOn && shotOn) {
      assert.match(html, /data-testid="screenshot-field"/);
      assert.deepEqual(calls, [["flag", session.orgId], ["listed", session, paymentId]]);
    } else {
      // Flags OFF: no field, no intent input, no screenshot lookup; the page is what it was before J3.
      assert.doesNotMatch(html, /data-testid="screenshot-field"/);
      assert.doesNotMatch(html, /name="screenshotIntentId"/);
      assert.ok(!calls.some(call => Array.isArray(call) && call[0] === "listed"));
      if (!brandOn) assert.match(html, /<p>legacy<\/p>/);
      else if (editOn) assert.match(html, /data-testid="tenant-edit-v3"/);
      else assert.doesNotMatch(html, /data-testid="tenant-edit-v3"/);
    }
  }
  const failed = await renderRoute({ brandOn: true, editOn: true, shotOn: true, listed: true, failFlag: true });
  assert.doesNotMatch(failed.html, /data-testid="screenshot-field"/);
  assert.deepEqual(failed.calls, [["flag", session.orgId]]);
});

test("MGT-156-AC6: chosen vs empty for the admitted own report only; no remove control", async () => {
  const opts = { brandOn: true, editOn: true, shotOn: true, listed: true };
  const { html } = await renderRoute(opts);
  assert.match(html, new RegExp('/api/payment-report-screenshots/' + paymentId + '\\?view=own'));
  assert.match(html, /<button[^>]*>換一張<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*>(選擇圖片|移除|刪除)<\/button>/);
  assert.doesNotMatch(html, /name="screenshotIntentId"/);
  const empty = await renderRoute({ ...opts, listed: false });
  assert.match(empty.html, /<button[^>]*>選擇圖片<\/button>/);
  assert.doesNotMatch(empty.html, /confirm-screenshot|換一張|name="screenshotIntentId"/);
  for (const other of [{ target: "not-own" }, { withdraw: true }]) {
    const result = await renderRoute({ ...opts, ...other });
    assert.doesNotMatch(result.html, /screenshot-field/);
    assert.deepEqual(result.calls, []);
  }
});

test("MGT-156-AC6: edit transport pins the original payment and returns only a verified matching intent", async () => {
  const intentId = "10000000-0000-4000-8000-000000000003";
  const originalFetch = globalThis.fetch;
  const file = new File(["png"], "replacement.png", { type: "image/png" });
  const signal = new AbortController().signal;
  const calls: { url: string; init?: RequestInit }[] = [];
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json(init?.method === "POST" ? { status: "prepared", intentId } : { status: "verified", intentId });
    };
    assert.equal(await uploadReportScreenshot(file, leaseId, "request", signal, paymentId), intentId);
    assert.equal(calls[0].url, "/api/payment-report-screenshots");
    assert.deepEqual(JSON.parse(calls[0].init!.body as string), { leaseId, editPaymentId: paymentId, requestId: "request", mime: "image/png", size: 3 });
    assert.equal(calls[1].url, "/api/payment-report-screenshots/" + intentId);
    assert.equal(calls[1].init!.body, file);
    assert.equal(calls[1].init!.signal, signal);
    for (const response of [{ status: "prepared", intentId }, { status: "verified", intentId: paymentId }]) {
      globalThis.fetch = async (_url, init) => Response.json(init?.method === "POST" ? { status: "prepared", intentId } : response);
      await assert.rejects(uploadReportScreenshot(file, leaseId, "request", signal, paymentId));
    }
  } finally { globalThis.fetch = originalFetch; }
});


// Component-event tests intentionally do not start a browser: this file is in the non-browser test:unit chunk.
// The existing B-086 mounted suite covers the shared field/form/dialog with real React and Chrome.
type Node = React.ReactElement<Record<string, unknown>>;
function nodes(node: React.ReactNode): Node[] {
  if (!React.isValidElement(node)) return [];
  const el = node as Node;
  return [el, ...React.Children.toArray(el.props.children as React.ReactNode).flatMap(nodes)];
}
function find(node: React.ReactNode, predicate: (el: Node) => boolean): Node {
  const el = nodes(node).find(predicate);
  assert.ok(el, "expected element");
  return el;
}
function trigger(el: Node, key: string, ...args: unknown[]) {
  const handler = el.props[key] as (...args: unknown[]) => unknown;
  assert.equal(typeof handler, "function", key);
  return handler(...args);
}

// Keep each instance's hook slots across renders; run the actual component handlers, not a reimplementation.
// Effects and DOM assignment are out of scope for this event-level test.
function componentHarness(path: string, exportName: string, mocks: Record<string, unknown>) {
  const slots: unknown[] = [];
  let cursor = 0;
  const state = (initial: unknown) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
    return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
  };
  const hooks = { ...React, useState: state, useRef: (initial: unknown) => state({ current: initial })[0],
    useCallback: (fn: unknown) => fn, useEffect: () => {} };
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "react") return hooks;
    if (name in mocks) return mocks[name];
    if (name === "react/jsx-runtime") return requireHere(name);
    throw new Error("Unmocked dependency: " + name);
  }, exports);
  const fn = exports[exportName] as (props: unknown) => Node;
  return (props: unknown) => { cursor = 0; return fn(props); };
}

test("MGT-156-AC6: keep posts no intent; replacing refuses while uploading and posts only after ready", async () => {
  const intentId = "10000000-0000-4000-8000-000000000003";
  const savedFetch = globalThis.fetch;
  const shotStub = () => null;
  const form = componentHarness("src/components/v3/tenant/pay-client.tsx", "TenantReportForm", {
    "react-dom": { useFormStatus: () => ({ pending: false }) }, "@/components/link": { __esModule: true, default: () => null },
    "./screenshot-field": { ScreenshotField: shotStub }, "../../../i18n/lanes/brand-v3-b086": { b086Copy: c },
    "../../../server/b090-tenant-pay-form": formRules,
  });
  const props = find(pay.TenantEditV3({ view: ready, report: ready.ownPending![0], locale: "zh-TW", company: "安居物業",
    owner: { userId: "u", orgId: "o", leaseId }, errorKey: undefined, renderId: "render", action: noop,
    screenshots: true, existingScreenshot: true }), el => typeof el.type === "function" && el.type.name === "TenantReportForm").props;
  const renderForm = () => form(props);
  const hasIntent = () => nodes(renderForm()).find(el => el.props.name === "screenshotIntentId");
  const submit = () => {
    let prevented = false;
    const node = renderForm();
    trigger(node, "onSubmit", { preventDefault: () => { prevented = true; } });
    return prevented;
  };
  // Keeping an existing image does not produce a hidden intent. Use a separate form instance for the replacement flow.
  assert.equal(hasIntent(), undefined);
  const fieldProps = find(renderForm(), el => el.type === shotStub).props;
  assert.equal(fieldProps.editPaymentId, paymentId);
  assert.equal(fieldProps.hasExisting, true);
  const field = componentHarness("src/components/v3/tenant/screenshot-field.tsx", "ScreenshotField", {
    "../m/money/screenshot": { ConfirmScreenshot: () => null }, "../../../i18n/lanes/brand-v3-b086": { b086Copy: c },
    "../../../lib/b086-screenshot": transport,
  });
  let finish: ((response: Response) => void) | undefined;
  try {
    globalThis.fetch = async (_url, init) => init?.method === "POST" ? Response.json({ status: "prepared", intentId })
      : new Promise<Response>(resolve => { finish = resolve; });
    const picker = find(field(fieldProps), el => el.type === "input" && el.props.type === "file");
    trigger(picker, "onChange", { currentTarget: { files: [new File(["png"], "replacement.png", { type: "image/png" })], value: "" } });
    await new Promise(setImmediate);
    assert.ok(finish, "prepare reached deferred PUT");
    assert.equal(hasIntent(), undefined);
    assert.equal(submit(), true);
    assert.ok(nodes(renderForm()).some(el => el.props.children === c.busy));
    finish(Response.json({ status: "verified", intentId }));
    await new Promise(setImmediate);
    assert.equal(hasIntent()?.props.value, intentId);
    assert.ok(!nodes(renderForm()).some(el => el.props.children === c.busy));
    assert.equal(submit(), false);
  } finally { globalThis.fetch = savedFetch; }
  const keepForm = componentHarness("src/components/v3/tenant/pay-client.tsx", "TenantReportForm", {
    "react-dom": { useFormStatus: () => ({ pending: false }) }, "@/components/link": { __esModule: true, default: () => null },
    "./screenshot-field": { ScreenshotField: shotStub }, "../../../i18n/lanes/brand-v3-b086": { b086Copy: c },
    "../../../server/b090-tenant-pay-form": formRules,
  });
  const kept = keepForm(props);
  let refused = false;
  trigger(kept, "onSubmit", { preventDefault: () => { refused = true; } });
  assert.equal(refused, false);
  assert.equal(nodes(keepForm(props)).some(el => el.props.name === "screenshotIntentId"), false);
});

test("MGT-156-AC4: tapping the existing own thumbnail opens the shared full-size view with 關閉", () => {
  const confirm = componentHarness("src/components/v3/m/money/screenshot.tsx", "ConfirmScreenshot", {
    "../../../../i18n/lanes/brand-v3-b086": { b086Copy: c },
  });
  const props = { paymentId, view: "own" };
  const render = () => confirm(props);
  const img = (node: React.ReactNode) => find(node, el => el.type === "img");
  const dialog = (node: React.ReactNode) => find(node, el => el.type === "dialog");
  const button = (node: React.ReactNode) => find(node, el => el.type === "button" && nodes(el).some(n => n.type === "img"));
  let open = false, focused = false;
  (dialog(render()).props.ref as { current: unknown }).current = { showModal: () => { open = true; }, close: () => { open = false; } };
  (button(render()).props.ref as { current: unknown }).current = { focus: () => { focused = true; } };
  assert.match(String(img(render()).props.src), /\?view=own/);
  trigger(img(render()), "onLoad");
  assert.equal(button(render()).props.disabled, false);
  trigger(button(render()), "onClick");
  assert.equal(open, true);
  const full = dialog(render());
  assert.equal(img(full).props.src, img(render()).props.src);
  const close = find(full, el => el.type === "button" && el.props.children === c.close);
  trigger(close, "onClick");
  assert.equal(open, false);
  trigger(dialog(render()), "onClose");
  assert.equal(focused, true);
  assert.equal(nodes(dialog(render())).some(el => el.type === "img"), false);
});

test("MGT-156-AC5: owner text opener loads the statement-pinned full image only on click; old URLs unchanged", () => {
  const make = () => componentHarness("src/components/v3/m/money/screenshot.tsx", "ConfirmScreenshot", {
    "../../../../i18n/lanes/brand-v3-b086": { b086Copy: c },
  });
  for (const view of ["confirm", "history", "own"]) {
    const el = make()({ paymentId, view, statementId: leaseId });
    assert.equal(find(el, e => e.type === "img").props.src, `/api/payment-report-screenshots/${paymentId}?view=${view}&retry=0`);
  }
  const confirm = make();
  const render = () => confirm({ paymentId, view: "owner", statementId: leaseId });
  const dialog = () => find(render(), e => e.type === "dialog");
  const opener = () => find(render(), e => e.type === "button" && e.props.children === c.ownerOpen);
  let open = false, focused = false;
  (dialog().props.ref as { current: unknown }).current = { showModal: () => { open = true; }, close: () => { open = false; } };
  (opener().props.ref as { current: unknown }).current = { focus: () => { focused = true; } };
  assert.ok(!nodes(render()).some(e => e.type === "img"));
  trigger(opener(), "onClick");
  assert.equal(open, true);
  const image = () => find(dialog(), e => e.type === "img");
  assert.equal(image().props.src, `/api/payment-report-screenshots/${paymentId}?view=owner&retry=0&statement=${leaseId}`);
  trigger(image(), "onLoad");
  trigger(find(dialog(), e => e.type === "button" && e.props.children === c.close), "onClick");
  assert.equal(open, false);
  trigger(dialog(), "onClose");
  assert.equal(focused, true);
  assert.ok(!nodes(dialog()).some(e => e.type === "img"));
});
