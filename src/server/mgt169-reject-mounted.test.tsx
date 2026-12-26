import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// MGT-169-AC1…AC4 mounted: the real OpsDrawer + PayConfirmChoice (React state, focus, Escape) in a local headless
// browser; only the server action and the Next router are stubbed. R35-REJ-ENTRY → R35-REJ-REASON → R35-REJ-ERR:
// validation and focus, 取消 writes nothing, a failed save keeps the reason with 再試一次, the Q39 race line, one send
// while saving, and local success before the toast URL commits. Then the R35-REJ-DONE toast and GS-02 read recovery.
const PAYMENT = "00000000-0000-4000-8000-000000000007";
const MONTH = "/m/payments?month=2026-11&tab=all";
const DONE = `${MONTH}&done=rejected`;
const CURSOR_MONTH = `${MONTH}&cursor=${encodeURIComponent("page-2+/=")}`;
const TOAST = "此筆回報未通過，租客會在 App 看到原因。";
const READ_FAILED = "目前無法載入，請再試一次。";
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { PayConfirmChoice } from "./src/components/v3/m/money/reject-panel";
  import { MoneyRejectFeedback, MoneyRejectReadResult } from "./src/components/v3/m/money/reject-feedback";
  import { RejectedToast } from "./src/components/v3/m/money/rejected-toast";
  window.calls = []; window.replaced = []; window.confirmed = 0;
  window.submit = input => new Promise((resolve, reject) => window.calls.push({ input, resolve, reject }));
  window.mount = (closeHref = "${MONTH}") => {
    const root = createRoot(document.getElementById("root"));
    window.unmount = () => root.unmount();
    function Body({ done, failed, pending }) {
      if (pending) React.use(pending);
      return <>
        <MoneyRejectReadResult locale="zh-TW" rejectedToast={done} retryHref={failed ? closeHref : undefined} />
        <div data-testid="money-list">{done && !failed ? <span data-testid="money-rejected">回報未通過</span> : null}</div>
        {done ? null : <PayConfirmChoice locale="zh-TW" title="確認已繳款．王小明" paymentId="${PAYMENT}" returnTo="${MONTH}"
          closeHref={closeHref} doneHref={closeHref + "&done=rejected"} raceLine="租客已修改此筆回報，請重新整理後查看。"
          confirmLabel="確認已繳款" cancelLabel="取消" confirmAction={() => { window.confirmed += 1; }}
          details={<dl data-testid="pay-confirm-rows"><dt>金額</dt><dd>NT$10,000</dd></dl>} submit={input => window.submit(input)} />}
      </>;
    }
    const render = ({ done = false, failed = false, pending } = {}) => root.render(
      <MoneyRejectFeedback locale="zh-TW">
        <React.Suspense key={done ? closeHref : closeHref + "&confirm=${PAYMENT}"} fallback={<div data-testid="money-skeleton" />}>
          <Body done={done} failed={failed} pending={pending} />
        </React.Suspense>
      </MoneyRejectFeedback>);
    let resolveBody;
    window.beginDone = () => {
      const pending = new Promise(resolve => { resolveBody = resolve; });
      history.replaceState(null, "", window.replaced.at(-1));
      React.startTransition(() => render({ done: true, pending }));
    };
    window.commit = failed => {
      if (resolveBody) { resolveBody(); resolveBody = undefined; return; }
      history.replaceState(null, "", window.replaced.at(-1));
      render({ done: true, failed });
    };
    render();
  };
  window.toast = ms => createRoot(document.getElementById("root")).render(<RejectedToast message="此筆回報未通過，租客會在 App 看到原因。" ms={ms} />);
`;
type Call = { input: { paymentId: string; reason: string }; resolve: (v: unknown) => void; reject: (e: unknown) => void };
type W = { calls: Call[]; replaced: string[]; confirmed: number; mount: (closeHref?: string) => void; unmount: () => void;
  beginDone: () => void; commit: (failed?: boolean) => void; toast: (ms: number) => void };

test("MGT-169 reject panel mounted: entry, validation and focus, cancel, failure keeps the reason, race line, one send, success; toast", { timeout: 180000 }, async t => {
  const { build } = await import("esbuild");
  const { chromium, expect } = await import("@playwright/test");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
  if (executablePath === null) { t.skip("No local Chromium or Chrome for the mounted panel test"); return; }
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "stub" }));
      b.onResolve({ filter: /^next\/link$/ }, () => ({ path: "next-link", namespace: "stub" }));
      b.onResolve({ filter: /b169-actions$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /^next-navigation$/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ replace: href => { window.replaced.push(href); }, refresh() {}, push() {} });", loader: "js" }));
      b.onLoad({ filter: /^next-link$/, namespace: "stub" }, () => ({ contents: "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default function Link({ href, scroll, children, ...rest }) { return React.createElement('a', { href, ...rest, onClick: e => e.preventDefault() }, children); }", loader: "js", resolveDir: process.cwd() }));
      b.onLoad({ filter: /^actions$/, namespace: "stub" }, () => ({ contents: "export const rejectReportAction = () => { throw new Error('real action used'); }; export const samePaymentAction = rejectReportAction;", loader: "js" }));
    } }],
  });
  assert.doesNotMatch(bundle.outputFiles[0].text, /rejectPayment|SELECT |pg_advisory/, "no server code in the browser bundle");
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const open = async (url = "http://127.0.0.1/") => {
    const page = await browser.newPage();
    await page.route("**/*", route => route.request().url().startsWith("http://127.0.0.1/")
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
    await page.goto(url);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    return page;
  };
  const page = await open();
  await page.evaluate(() => (window as unknown as W).mount());
  const w = () => page.evaluate(() => { const x = window as unknown as W; return { calls: x.calls.map(c => c.input), replaced: x.replaced, confirmed: x.confirmed }; });
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName ?? null);
  const title = () => page.textContent("#ops-drawer-title");

  // R35-REJ-ENTRY: 不通過 at the bottom left, 確認已繳款 the only solid button.
  assert.equal(await title(), "確認已繳款．王小明");
  assert.equal(await page.locator(".btn.pri").count(), 1);
  assert.equal(await page.textContent(".btn.pri"), "確認已繳款");
  const [reject, solid] = await Promise.all([page.locator('[data-testid="reject-report"]').boundingBox(), page.locator('[data-testid="confirm-payment"]').boundingBox()]);
  assert.ok(reject && solid && reject.x < solid.x, "不通過 sits left of the solid button");

  // R35-REJ-REASON: same panel, rows kept, required 原因 with the hint, focus in the field.
  await page.click('[data-testid="reject-report"]');
  assert.equal(await title(), "不通過此筆回報");
  assert.equal(await page.locator('[data-testid="pay-confirm-rows"]').count(), 1, "the report details stay");
  assert.equal(await page.textContent('[data-testid="reject-hint"]'), "租客會看到這段原因。");
  assert.equal(await page.locator(".btn.pri").count(), 1); assert.equal(await page.textContent(".btn.pri"), "確認不通過");
  assert.equal(await focused(), "reject-reason");
  assert.match(await page.textContent("label") ?? "", /^原因（必填）$/);

  // R35-REJ-ERR: empty → 請填原因。, invalid, focus on the field, nothing sent; over 500 → 原因最多 500 字。
  await page.click('[data-testid="confirm-reject"]');
  assert.equal(await page.textContent('[data-testid="reject-hint"]'), "請填原因。");
  assert.equal(await page.getAttribute('[data-testid="reject-reason"]', "aria-invalid"), "true");
  assert.equal(await focused(), "reject-reason");
  await page.fill('[data-testid="reject-reason"]', "字".repeat(501));
  await page.click('[data-testid="confirm-reject"]');
  assert.equal(await page.textContent('[data-testid="reject-hint"]'), "原因最多 500 字。");
  assert.equal(await focused(), "reject-reason");
  assert.deepEqual((await w()).calls, []);

  // 取消 (and Escape) return to the confirm panel and write nothing; focus goes back to 不通過.
  await page.click('[data-testid="reject-cancel"]');
  assert.equal(await title(), "確認已繳款．王小明");
  assert.equal(await focused(), "reject-report");
  await page.click('[data-testid="reject-report"]');
  await page.keyboard.press("Escape");
  assert.equal(await title(), "確認已繳款．王小明", "Escape in the reason step is 取消");
  assert.deepEqual(await w(), { calls: [], replaced: [], confirmed: 0 });

  // A failed save keeps the reason and offers 再試一次; one send while saving.
  await page.click('[data-testid="reject-report"]');
  const reason = "金額是 NT$10,000，本月應繳 NT$12,000，請補繳差額後重新回報。";
  await page.fill('[data-testid="reject-reason"]', reason);
  await page.click('[data-testid="confirm-reject"]');
  await page.waitForFunction(() => (window as unknown as W).calls.length === 1);
  assert.equal(await page.isDisabled('[data-testid="confirm-reject"]'), true);
  await page.click('[data-testid="confirm-reject"]', { force: true }).catch(() => undefined);
  assert.equal((await w()).calls.length, 1, "no second send while the first is pending");
  assert.deepEqual((await w()).calls[0], { paymentId: "00000000-0000-4000-8000-000000000007", reason });
  await page.evaluate(() => (window as unknown as W).calls[0].reject(new TypeError("Failed to fetch")));
  await page.waitForFunction(() => document.querySelector('[data-testid="reject-failed"]')?.textContent === "沒有存成功，請再試一次。");
  await expect(page.getByTestId("ops-pay-confirm")).toBeVisible();
  assert.equal(await page.inputValue('[data-testid="reject-reason"]'), reason);
  assert.equal(await page.textContent('[data-testid="confirm-reject"]'), "再試一次");

  // Q39: the tenant just changed the report.
  await page.click('[data-testid="confirm-reject"]');
  await page.waitForFunction(() => (window as unknown as W).calls.length === 2);
  await page.evaluate(() => (window as unknown as W).calls[1].resolve({ ok: false, reason: "changed" }));
  // Spec-Change: copy audit Ruling 3, Z10
  await page.waitForFunction(() => document.querySelector('[data-testid="reject-failed"]')?.textContent === "租客已修改此筆回報，請重新整理後查看。");
  assert.equal(await page.inputValue('[data-testid="reject-reason"]'), reason);

  // Success closes locally while the replacement is still pending.
  await page.click('[data-testid="confirm-reject"]');
  await page.waitForFunction(() => (window as unknown as W).calls.length === 3);
  await page.evaluate(() => (window as unknown as W).calls[2].resolve({ ok: true }));
  await page.waitForFunction(() => (window as unknown as W).replaced.length === 1);
  assert.deepEqual((await w()).replaced, [DONE]);
  await expect(page.getByTestId("ops-pay-confirm")).toHaveCount(0, { timeout: 2000 });
  await expect(page.getByTestId("reject-toast")).toHaveText(TOAST);
  assert.equal((await w()).confirmed, 0, "確認已繳款 was never posted");
  await page.close();

  // R35-REJ-DONE toast: polite status, the ?done flag is dropped from the address, gone after its time.
  const toastPage = await open(`http://127.0.0.1${DONE}`);
  await toastPage.evaluate(() => (window as unknown as W).toast(300));
  assert.equal(await toastPage.textContent('[data-testid="reject-toast"]'), "此筆回報未通過，租客會在 App 看到原因。");
  assert.equal(await toastPage.getAttribute('[data-testid="reject-toast"]', "aria-live"), "polite");
  assert.equal(await toastPage.getAttribute('[data-testid="reject-toast"]', "role"), "status");
  await toastPage.waitForFunction(() => !location.search.includes("done="));
  await toastPage.waitForFunction(() => document.querySelector('[data-testid="reject-toast"]')?.textContent === "");
  await toastPage.close();

  const confirmHref = `${CURSOR_MONTH}&confirm=${PAYMENT}`;
  const doneHref = `${CURSOR_MONTH}&done=rejected`;
  async function saveOnCursorPage(cursorPage: typeof page) {
    await cursorPage.evaluate(({ confirmHref, closeHref }) => {
      history.pushState(null, "", confirmHref);
      (window as unknown as W).mount(closeHref);
    }, { confirmHref, closeHref: CURSOR_MONTH });
    await cursorPage.getByTestId("reject-report").click();
    await cursorPage.getByTestId("reject-reason").fill(reason);
    await cursorPage.getByTestId("confirm-reject").click();
    await cursorPage.waitForFunction(() => (window as unknown as W).calls.length === 1);
    await expect(cursorPage.getByTestId("confirm-reject")).toHaveAttribute("aria-busy", "true");
    await cursorPage.evaluate(() => (window as unknown as W).calls[0].resolve({ ok: true }));
    await cursorPage.waitForFunction(() => (window as unknown as W).replaced.length === 1);
  }

  await t.test("MGT-169-AC3: cursor-page success closes and toasts before commit, then survives a stale remount", async () => {
    const cursorPage = await open(`http://127.0.0.1${CURSOR_MONTH}`);
    try {
      await cursorPage.clock.install();
      await saveOnCursorPage(cursorPage);
      assert.deepEqual(await cursorPage.evaluate(() => (window as unknown as W).replaced), [doneHref]);
      assert.equal(new URL(cursorPage.url()).search, new URL(confirmHref, cursorPage.url()).search, "stubbed navigation never commits");
      const drawer = cursorPage.getByTestId("ops-pay-confirm");
      await expect(drawer).toHaveCount(0, { timeout: 2000 });
      await expect(cursorPage.getByTestId("reject-toast")).toHaveText(TOAST);

      await cursorPage.clock.fastForward(4500);
      await expect(cursorPage.getByTestId("reject-toast")).toHaveText("");
      await cursorPage.evaluate(() => (window as unknown as W).commit());
      await expect(cursorPage.getByTestId("money-rejected")).toBeVisible();
      await expect(cursorPage).toHaveURL(`http://127.0.0.1${CURSOR_MONTH}`);
      await expect(cursorPage.getByTestId("reject-toast")).toHaveText("");
      await cursorPage.clock.fastForward(20_000);
      await expect(cursorPage.getByTestId("money-reject-read-failed")).toHaveCount(0);

      // Simulate Back and Forward restoring an older drawer payload in the same browser document.
      await cursorPage.evaluate(() => (window as unknown as W).unmount());
      await cursorPage.evaluate(href => history.pushState(null, "", href), confirmHref);
      await cursorPage.goBack();
      await cursorPage.goForward();
      await cursorPage.evaluate(href => (window as unknown as W).mount(href), CURSOR_MONTH);
      // The fixture list is empty before a commit, so it has no box; assert it mounted.
      await expect(cursorPage.getByTestId("money-list")).toBeAttached();
      await expect(drawer).toHaveCount(0);
      await expect(cursorPage.getByTestId("reject-report")).toHaveCount(0);
      assert.equal(await cursorPage.evaluate(() => (window as unknown as W).calls.length), 1);
    } finally {
      await cursorPage.close();
    }
  });

  await t.test("MGT-169-AC3: the local toast survives the keyed skeleton and expires once", async () => {
    const cursorPage = await open(`http://127.0.0.1${CURSOR_MONTH}`);
    try {
      await cursorPage.clock.install();
      await saveOnCursorPage(cursorPage);
      const toast = cursorPage.getByTestId("reject-toast");
      await expect(toast).toHaveText(TOAST);
      await toast.evaluate(node => { node.setAttribute("data-local-toast", "yes"); });
      await cursorPage.clock.fastForward(2000);
      await cursorPage.evaluate(() => (window as unknown as W).beginDone());
      await expect(cursorPage.getByTestId("money-skeleton")).toBeAttached();
      await expect(cursorPage).toHaveURL(`http://127.0.0.1${doneHref}`);
      await expect(toast).toHaveText(TOAST);
      await expect(toast).toHaveAttribute("data-local-toast", "yes");
      await cursorPage.evaluate(() => (window as unknown as W).commit());
      await expect(cursorPage.getByTestId("money-rejected")).toBeVisible();
      await expect(cursorPage).toHaveURL(`http://127.0.0.1${CURSOR_MONTH}`);
      await expect(toast).toHaveText(TOAST);
      await expect(toast).toHaveAttribute("data-local-toast", "yes");
      await cursorPage.clock.fastForward(2200);
      await expect(toast).toHaveText("");
    } finally {
      await cursorPage.close();
    }
  });

  await t.test("GS-02: the 15 s wait survives the keyed skeleton until the destination body commits", async () => {
    const cursorPage = await open(`http://127.0.0.1${CURSOR_MONTH}`);
    try {
      await cursorPage.clock.install();
      await saveOnCursorPage(cursorPage);
      await cursorPage.evaluate(() => (window as unknown as W).beginDone());
      await expect(cursorPage.getByTestId("money-skeleton")).toBeAttached();
      const error = cursorPage.getByTestId("money-reject-read-failed");
      await cursorPage.clock.fastForward(13_000);
      await expect(error).toHaveCount(0);
      await cursorPage.clock.fastForward(2500);
      await expect(error.locator("p")).toHaveText(READ_FAILED);
      await expect(error.getByRole("link", { name: "再試一次", exact: true })).toHaveAttribute("href", CURSOR_MONTH);
      await cursorPage.evaluate(() => (window as unknown as W).commit());
      await expect(cursorPage.getByTestId("money-rejected")).toBeVisible();
      await expect(error).toHaveCount(0);
    } finally {
      await cursorPage.close();
    }
  });

  for (const stalled of [true, false]) await t.test(`GS-02: a ${stalled ? "stalled" : "failed"} refresh offers the same cursor page`, async () => {
    const cursorPage = await open(`http://127.0.0.1${CURSOR_MONTH}`);
    try {
      await cursorPage.clock.install();
      await saveOnCursorPage(cursorPage);
      await expect(cursorPage.getByTestId("ops-pay-confirm")).toHaveCount(0, { timeout: 2000 });
      await expect(cursorPage.getByTestId("reject-toast")).toHaveText(TOAST);
      const error = cursorPage.getByTestId("money-reject-read-failed");
      if (stalled) {
        await cursorPage.clock.fastForward(8000);
        await expect(error).toHaveCount(0);
        await cursorPage.clock.fastForward(8000);
        await expect(cursorPage).toHaveURL(`http://127.0.0.1${confirmHref}`);
      } else {
        await cursorPage.evaluate(() => (window as unknown as W).commit(true));
      }
      await expect(error.locator("p")).toHaveText(READ_FAILED);
      const retry = error.getByRole("link", { name: "再試一次", exact: true });
      await expect(retry).toHaveAttribute("href", CURSOR_MONTH);
      await retry.click();
      await expect(cursorPage).toHaveURL(`http://127.0.0.1${CURSOR_MONTH}`);
    } finally {
      await cursorPage.close();
    }
  });
});
