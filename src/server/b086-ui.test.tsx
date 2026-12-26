import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { screenshotProblem, uploadReportScreenshot } from "../lib/b086-screenshot";
import { b086Copy as c } from "../i18n/lanes/brand-v3-b086";
import { TenantReportForm } from "../components/v3/tenant/pay-client";
import * as rules from "./b090-tenant-pay-form";
import { launchListBrowser } from "./b131-render-fixtures";
import { appReact } from "./mounted-browser";

const here = createRequire(import.meta.url);
const uid = "10000000-0000-4000-8000-000000000001";
const props = {
  action: async (_data: FormData) => {}, owner: { userId: "u", orgId: "o", leaseId: uid }, currency: "TWD", restMinor: 100,
  defaults: { amount: "1", paidOn: "2026-11-26", last5: "12345", note: "" }, lastUsed: false, needsLast5: true,
  serverError: null, messages: { amountPositive: "a", overLimit: "b", required: "c", last5: "d" },
  labels: { amount: "金額", max: "最多", paidOn: "匯款日期", last5: "帳號末五碼", required: "必填", lastUsed: "上次", note: "備註", notePlaceholder: "例", submit: "送出回報", saving: "處理中…", cancel: "取消", retry: "再試一次", errorItem: "{field}：{message}" },
};
test("TEN-53-AC2 / MGT-168-AC8: client type and inclusive 5 MiB limits (UX only)", () => {
  for (const type of ["image/jpeg", "image/png", "image/webp"]) {
    assert.equal(screenshotProblem({ type, size: 5 * 1024 * 1024 }), null);
    assert.equal(screenshotProblem({ type, size: 5 * 1024 * 1024 + 1 }), "size");
  }
  for (const type of ["image/gif", "image/heic", "application/pdf", ""]) assert.equal(screenshotProblem({ type, size: 10 }), "type");
});
test("TEN-53-AC2: transport sends metadata then raw bytes; only a verified matching intent succeeds", async () => {
  const saved = globalThis.fetch, calls: { url: string; init?: RequestInit }[] = [];
  const file = new File(["png"], "shot.png", { type: "image/png" });
  try {
    globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return Response.json(calls.length === 1 ? { status: "prepared", intentId: uid } : { status: "verified", intentId: uid }); };
    assert.equal(await uploadReportScreenshot(file, uid, "request", new AbortController().signal), uid);
    assert.deepEqual(JSON.parse(calls[0].init!.body as string), { leaseId: uid, requestId: "request", mime: "image/png", size: 3 });
    assert.equal(calls[1].init!.body, file);
    globalThis.fetch = async () => Response.json({ status: "prepared", intentId: uid });
    await assert.rejects(uploadReportScreenshot(file, uid, "request", new AbortController().signal));
    globalThis.fetch = async () => new Response(null, { status: 403 });
    await assert.rejects(uploadReportScreenshot(file, uid, "request", new AbortController().signal));
  } finally { globalThis.fetch = saved; }
});
test("MGT-168-AC8: flag OFF form markup equals baseline; ON field is between last5 and note", () => {
  // Baseline = main just before B-086 (#361 merge). A moving ref like origin/main stops being "before" once B-086 merges.
  const code = ts.transpileModule(execFileSync("git", ["show", "7417bafeaccf04011867661668298a67bffc345d:src/components/v3/tenant/pay-client.tsx"], { encoding: "utf8" }),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, React.FC<typeof props>> = {};
  new Function("require", "exports", code)((name: string) => name === "../../../server/b090-tenant-pay-form" ? rules : here(name), exports);
  assert.equal(renderToStaticMarkup(<TenantReportForm {...props} />), renderToStaticMarkup(React.createElement(exports.TenantReportForm, props)));
  const on = renderToStaticMarkup(<TenantReportForm {...props} screenshot={{ company: "安居物業" }} />);
  assert.ok(on.indexOf('name="last5"') < on.indexOf(c.label));
  assert.ok(on.indexOf(c.label) < on.indexOf('name="reference"'));
  assert.ok(on.includes(c.help.replace("{company}", "安居物業")));
  assert.ok(!on.includes('name="screenshotIntentId"'));
});

// Each case mounts real React components in an isolated Chromium page.
const mountedSource = String.raw`
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ScreenshotField } from "./src/components/v3/tenant/screenshot-field";
import { TenantReportForm } from "./src/components/v3/tenant/pay-client";
import { ConfirmScreenshot } from "./src/components/v3/m/money/screenshot";
import { b086Copy as c } from "./src/i18n/lanes/brand-v3-b086";
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// Assertions throw in the browser and propagate through page.evaluate to node:test.
const assert = {
  ok(value, message = "expected truthy value") { if (!value) throw new Error(message); },
  equal(actual, expected, message = "values differ") { if (!Object.is(actual, expected)) throw new Error(message + ": " + JSON.stringify({actual, expected})); },
  deepEqual(actual, expected) { if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("values differ: " + JSON.stringify({actual, expected})); },
};
const uid = "10000000-0000-4000-8000-000000000001";
const props = {
  action: async (_data: FormData) => {}, owner: { userId: "u", orgId: "o", leaseId: uid }, currency: "TWD", restMinor: 100,
  defaults: { amount: "1", paidOn: "2026-11-26", last5: "12345", note: "" }, lastUsed: false, needsLast5: true,
  serverError: null, messages: { amountPositive: "a", overLimit: "b", required: "c", last5: "d" },
  labels: { amount: "金額", max: "最多", paidOn: "匯款日期", last5: "帳號末五碼", required: "必填", lastUsed: "上次", note: "備註", notePlaceholder: "例", submit: "送出回報", saving: "處理中…", cancel: "取消", retry: "再試一次", errorItem: "{field}：{message}" },
};
  const revoked: string[] = []; const originalCreate = URL.createObjectURL.bind(URL);
  URL.createObjectURL = file => originalCreate(file); const originalRevoke = URL.revokeObjectURL.bind(URL); URL.revokeObjectURL = url => { revoked.push(url); originalRevoke(url); };
  async function mount(element: React.ReactNode) {
    const container = document.createElement("div") as HTMLElement; document.body.appendChild(container); const root = createRoot(container);
    await act(async () => root.render(element));
    return { container, close: async () => { await act(async () => root.unmount()); container.remove(); } };
  }
  async function choose(container: HTMLElement, file?: File) {
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const transfer = new DataTransfer();
    if (file) transfer.items.add(file);
    input.files = transfer.files;
    await act(async () => input.dispatchEvent(new window.Event("change", { bubbles: true })));
  }
  const click = async (node: HTMLElement) => { await act(async () => node.click()); };
  // Bounded wait for multi-step async work (prepare, then PUT); the assertion after it still decides.
  const until = async (check: () => boolean) => { for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise(r => setTimeout(r, 10)); }); };
  const file = () => new File(["png"], "轉帳.png", { type: "image/png" });
  const find = (container: HTMLElement, label: string) => Array.from(container.querySelectorAll("button")).find(b => b.textContent === label)!;

const cases = [];
    cases.push(async () => {
      let requests = 0; globalThis.fetch = async () => { requests++; throw new Error("no network expected"); };
      const off = await mount(<TenantReportForm {...props} />); assert.equal(off.container.querySelector('[type="file"]'), null); await off.close();
      const m = await mount(<TenantReportForm {...props} screenshot={{ company: "安居物業" }} />);
      assert.ok(find(m.container, c.choose));
      await choose(m.container); assert.equal(m.container.querySelector('[role="alert"]')?.textContent, "");
      await choose(m.container, new File(["gif"], "bad.gif", { type: "image/gif" })); assert.ok(m.container.textContent.includes(c.type));
      await choose(m.container, new File([new Uint8Array(5 * 1024 * 1024 + 1)], "large.png", { type: "image/png" })); assert.ok(m.container.textContent.includes(c.size));
      assert.equal(requests, 0); await m.close();
    });
    cases.push(async () => {
      let finish!: (r: Response) => void; const sent: FormData[] = [];
      globalThis.fetch = async (_url, init) => init?.method === "POST" ? Response.json({ status: "prepared", intentId: uid }) : new Promise<Response>(resolve => { finish = resolve; });
      const m = await mount(<TenantReportForm {...props} action={async data => { sent.push(data); }} screenshot={{ company: "安居物業" }} />);
      const form = m.container.querySelector("form")!;
      await choose(m.container, file()); assert.ok(m.container.textContent.includes(c.uploading)); assert.equal(m.container.querySelector("img")?.alt, c.thumbnail);
      await act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
      assert.equal(sent.length, 0); assert.ok(m.container.textContent.includes(c.busy)); assert.equal(m.container.querySelector('[name="screenshotIntentId"]'), null);
      await act(async () => finish(Response.json({ status: "verified", intentId: uid })));
      assert.equal(m.container.querySelector('[name="screenshotIntentId"]')?.getAttribute("value"), uid);
      assert.ok(!m.container.textContent.includes(c.busy)); assert.ok(find(m.container, c.replace));
      const before = m.container.innerHTML; await choose(m.container); assert.equal(m.container.innerHTML, before);
      await act(async () => {
        form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
        form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      });
      assert.equal(sent.length, 1, "one actual action invocation after verification");
      assert.equal(sent[0].get("screenshotIntentId"), uid);
      await m.close(); assert.ok(revoked.length > 0);
    });
    cases.push(async () => {
      const sent: FormData[] = [];
      globalThis.fetch = async (_url, init) => {
        if (init?.method === "POST") return Response.json({ status: "prepared", intentId: uid });
        throw new Error("offline");
      };
      const m = await mount(<TenantReportForm {...props} action={async data => { sent.push(data); }} screenshot={{ company: "公司" }} />);
      await choose(m.container, file()); assert.ok(m.container.textContent.includes(c.failed));
      await act(async () => m.container.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
      assert.equal(sent.length, 1, "a failed optional screenshot does not block 送出回報");
      assert.equal(sent[0].get("screenshotIntentId"), null, "no unverified intent is sent");
      assert.ok(!m.container.textContent.includes(c.busy)); await m.close();
    });
    cases.push(async () => {
      const ids: string[] = []; let fail = true;
      globalThis.fetch = async (_url, init) => {
        if (init?.method === "POST") { ids.push(JSON.parse(init.body as string).requestId); return Response.json({ status: "prepared", intentId: uid }); }
        if (fail) throw new Error("offline"); return Response.json({ status: "verified", intentId: uid });
      };
      const m = await mount(<TenantReportForm {...props} screenshot={{ company: "公司" }} />);
      await choose(m.container, file()); assert.ok(m.container.textContent.includes(c.failed)); assert.ok(m.container.textContent.includes("轉帳.png")); assert.ok(m.container.querySelector("img"));
      fail = false; await click(find(m.container, c.retryUpload));
      await until(() => m.container.querySelector('[name="screenshotIntentId"]')?.getAttribute("value") === uid);
      assert.equal(ids.length, 2); assert.equal(ids[0], ids[1]);
      assert.equal(m.container.querySelector('[name="screenshotIntentId"]')?.getAttribute("value"), uid); await m.close();
    });
    cases.push(async () => {
      const pending: { resolve: (r: Response) => void; signal: AbortSignal }[] = []; const states: string[] = [];
      globalThis.fetch = async (_url, init) => init?.method === "POST" ? Response.json({ status: "prepared", intentId: uid }) : new Promise<Response>(resolve => pending.push({ resolve, signal: init!.signal as AbortSignal }));
      const m = await mount(<ScreenshotField leaseId={uid} company="公司" onState={s => states.push(s.status)} />);
      await choose(m.container, file()); await choose(m.container, new File(["new"], "new.png", { type: "image/png" }));
      assert.equal(pending[0].signal.aborted, true);
      await act(async () => pending[0].resolve(Response.json({ status: "verified", intentId: uid })));
      assert.deepEqual(states, ["uploading", "uploading"]); assert.ok(m.container.textContent.includes("new.png"));
      await m.close(); assert.equal(pending[1].signal.aborted, true); await act(async () => pending[1].resolve(Response.json({ status: "verified", intentId: uid }))); assert.deepEqual(states, ["uploading", "uploading"]);
    });
    cases.push(async () => {
      let outerKeys = 0;
      const m = await mount(<div onKeyDown={() => { outerKeys++; }}><ConfirmScreenshot paymentId={uid} /></div>);
      assert.equal(m.container.querySelector('[aria-busy="true"]') !== null, true);
      await act(async () => m.container.querySelector("img")!.dispatchEvent(new window.Event("error")));
      assert.ok(m.container.textContent.includes(c.readFailed)); await click(find(m.container, c.retry));
      assert.ok(m.container.querySelector("img")!.src.includes("retry=1"));
      await act(async () => m.container.querySelector("img")!.dispatchEvent(new window.Event("load")));
      const dialog = m.container.querySelector("dialog")!;
      const opener = Array.from(m.container.querySelectorAll("button")).find((b: HTMLButtonElement) => b.textContent.includes(c.enlarge)) as HTMLElement;
      await click(opener); assert.ok(dialog.hasAttribute("open"));
      const escape = new window.Event("keydown", { bubbles: true }); Object.defineProperty(escape, "key", { value: "Escape" });
      await act(async () => dialog.dispatchEvent(escape)); assert.equal(outerKeys, 0, "image Escape must not close the confirm drawer"); await click(find(m.container, c.close)); assert.ok(!dialog.hasAttribute("open")); await m.close();
    });

window.runMountedCase = index => cases[index]();
`;

const mountedNames = [
  "MGT-168-AC8: empty, invalid type, oversize, picker cancel, OFF sends zero upload requests",
  "MGT-168-AC8: chosen thumbnail, uploading blocks send, ready intent, cancel preserves file",
  "MGT-168-AC8: failed upload does not block send; no unverified intent sent",
  "MGT-168-AC8: failed file retained; retry uses same request ID",
  "MGT-168-AC8: replacement ignores stale result and unmount aborts upload",
  "MGT-156-AC3/AC7: mounted staff loading, failure, retry and full-size close"
];
// One bundle and one browser for all mounted cases: per-case esbuild + Chrome launches timed out under a loaded
// parallel test:unit batch. Each case still gets a fresh page.
let shared: Promise<{ code: string; browser: Awaited<ReturnType<typeof launchListBrowser>> }> | null = null;
const sharedMount = () => shared ??= (async () => {
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: mountedSource, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", plugins: [appReact], jsx: "automatic",
    define: { "process.env.NODE_ENV": '"test"' },
    // Bundled modules read process.env beyond NODE_ENV; the page has no Node globals.
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
  });
  return { code: bundle.outputFiles[0].text, browser: await launchListBrowser() };
})();
after(async () => { if (shared) await (await shared).browser.close(); });
for (const [index, name] of mountedNames.entries()) {
  test(name, { timeout: 120000 }, async t => {
    const { chromium } = await import("playwright");
    const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    if (!existsSync(chromium.executablePath()) && !existsSync(system)) {
      t.skip("No local Chromium or Chrome for the mounted form test"); return;
    }
    const { code, browser } = await sharedMount();
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/"
      ? route.fulfill({ contentType: "text/html", body: "<html><body></body></html>" }) : route.abort());
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: code });
    await page.evaluate(i => (window as unknown as { runMountedCase: (index: number) => Promise<void> }).runMountedCase(i), index);
  });
}
