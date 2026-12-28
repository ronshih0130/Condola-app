import assert from "node:assert/strict";
import test from "node:test";
import { recordMoneyCopy as c } from "../i18n/lanes/brand-v3-record-money";
import { ownStatusCopy } from "../i18n/lanes/brand-v3-own-status";
import { payConfirmCopy } from "../i18n/lanes/brand-v3-pay-confirm";
import { paymentRequestCopy } from "../i18n/lanes/reminders";
import { appReact, launchMountedBrowser } from "./mounted-browser";

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { RecordMoneyForm } from "./src/components/v3/m/record-money/form";
  import { RecordMoneyFormV4 } from "./src/components/v4/record-money";
  const root = createRoot(document.getElementById("root"));
  const Form = location.search === "?v4" ? RecordMoneyFormV4 : RecordMoneyForm;
  const lease = { leaseId: "a", tenant: "甲", spaceLabel: "101", propertyName: "公寓", currency: "TWD", balanceMinor: 100000, paidMinor: 0 };
  window.show = owner => {
    const choice = owner ? { ...lease, ownerName: owner, ownerContactId: owner, payeeBankAccountId: "bank-" + owner,
      beforeDepositMinor: 100000, depositMinor: 0, custodian: "company", depositByHand: false } : lease;
    root.render(<Form choices={[choice]} today="2026-12-22" cancelHref="/m" endpoint="/save" />);
  };
  window.leave = () => root.unmount();
  window.calls = [];
  window.refreshes = 0;
  window.fetch = async (url, { body, signal }) => {
    if (url === "/api/payments/report-month") return { ok: true, json: async () => ({ late: null }) };
    if (url !== "/save") throw Error(url);
    // The same signal interrupts either wait, even when the server sends the rest later.
    const call = { body, signal, reading: false };
    window.calls.push(call);
    const wait = part => new Promise((resolve, reject) => {
      call[part] = resolve;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    await wait("headers");
    return { status: 200, json() { call.reading = true; return wait("answer"); } };
  };`;

type Harness = {
  show(owner?: string): void;
  leave(): void;
  calls: { body: string; signal: AbortSignal; reading: boolean; headers(): void; answer(value: unknown): void }[];
  refreshes: number;
};

test("MGT-120 A payment has twenty seconds for its full answer", { timeout: 120_000 }, async t => {
  const { build } = await import("esbuild");
  const bundle = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json",
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "nav", namespace: "stub" }));
      b.onResolve({ filter: /recording-question-actions$/ }, () => ({ path: "question", namespace: "stub" }));
      b.onResolve({ filter: /components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: path === "nav"
        ? "export const useRouter = () => ({ refresh: () => window.refreshes++ });"
        : path === "link" ? "export default 'a';" : "export const recordingQuestionAction = async () => null, sameAsRecordedAction = async () => null;" }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  for (const design of ["3.0", "4.0"]) {
    for (const scenario of ["no headers", "no body", "success after fifteen seconds", "late answer", "owner confirmation", "leaving the form"]) {
      await t.test(`MGT-120 ${design} payment with ${scenario}`, async t => {
        const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
        t.after(() => page.close());
        page.setDefaultTimeout(3000);
        await page.route("**/*", route => route.request().resourceType() === "document"
          ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' })
          : route.fulfill({ contentType: "text/css", body: "" }));
        await page.goto("http://127.0.0.1/" + (design === "4.0" ? "?v4" : ""));
        await page.clock.install({ time: new Date("2026-12-22T00:00:00Z") });
        await page.clock.pauseAt(new Date("2026-12-22T00:01:00Z"));
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        const proxy = scenario === "owner confirmation";
        const show = (owner?: string) => page.evaluate(name => (window as unknown as Harness).show(name), owner);
        const calls = () => page.evaluate(() => (window as unknown as Harness).calls.map(x => JSON.parse(x.body)));
        const aborted = () => page.evaluate(() => (window as unknown as Harness).calls.map(x => x.signal?.aborted));
        const headers = (i: number) => page.evaluate(n => (window as unknown as Harness).calls[n].headers(), i);
        const answer = (i: number) => page.evaluate(n => (window as unknown as Harness).calls[n].answer({ ok: true }), i);
        const refreshes = () => page.evaluate(() => (window as unknown as Harness).refreshes);
        const amount = page.getByLabel(c.amount), note = page.getByLabel(c.reference), alert = page.getByRole("alert");
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const save = button(proxy ? payConfirmCopy("zh-TW").proxyConfirm : c.submit);
        const done = page.getByText(proxy ? ownStatusCopy("zh-TW").proxyDone.replace("{屋主}", "甲方") : c.done, { exact: true });
        await show(proxy ? "甲方" : undefined);
        await amount.fill("400");
        await note.fill("rent");
        if (proxy) await button(c.next).click();
        await save.click();
        const [first] = await calls();
        assert.ok(first.requestId);
        if (scenario === "leaving the form") {
          await page.evaluate(() => (window as unknown as Harness).leave());
          // The save goes on without the page: only the time ends it.
          await page.clock.runFor(9_000);
          assert.deepEqual(await aborted(), [false]);
          await headers(0);
          await answer(0);
          await page.clock.runFor(21_000);
          assert.deepEqual(await aborted(), [false]);
          return;
        }
        await page.clock.runFor(10_000);
        if (scenario === "no body" || scenario === "late answer") {
          await headers(0);
          assert.equal(await page.evaluate(() => (window as unknown as Harness).calls[0].reading), true);
        }
        const success = async () => {
          await done.waitFor();
          await page.clock.runFor(25_000);
          assert.equal(await done.isVisible(), true);
          assert.equal(await alert.count(), 0);
          assert.equal(await refreshes(), 1);
        };
        if (scenario === "success after fifteen seconds") {
          await page.clock.runFor(5_000);
          assert.equal(await alert.count(), 0);
          await headers(0);
          await answer(0);
          await success();
          assert.deepEqual(await aborted(), [false]);
          return;
        }
        await page.clock.runFor(9_999);
        assert.equal(await save.isDisabled(), true);
        assert.equal(await alert.count(), 0);
        assert.deepEqual(await aborted(), [false]);
        await page.clock.runFor(1);
        assert.deepEqual(await aborted(), [true]);
        assert.equal(await alert.textContent(), paymentRequestCopy["zh-TW"].unknown);
        for (const field of [amount, note, page.getByLabel(c.date), page.getByLabel(c.tenant)]) assert.equal(await field.isDisabled(), true);
        if (proxy) {
          await show("乙方");
          await page.getByText(c.direct.replace("{屋主}", "乙方")).waitFor();
          const dialog = page.getByRole("dialog");
          assert.equal(await dialog.getByText("甲方", { exact: true }).isVisible(), true);
          assert.equal(await dialog.getByRole("button", { name: c.cancel }).isDisabled(), true);
          assert.deepEqual([first.proxyOwnerConfirmed, first.proxyOwnerContactId, first.proxyPayeeBankAccountId], [true, "甲方", "bank-甲方"]);
        }
        // With the confirmation open, 4.0 draws the same word on the form behind it.
        const retry = proxy ? page.getByRole("dialog").getByRole("button", { name: c.retry, exact: true }) : button(c.retry);
        assert.equal(await retry.isEnabled(), true);
        await retry.click();
        assert.deepEqual(await calls(), [first, first]);
        if (scenario === "late answer") {
          await answer(0);
          assert.equal(await refreshes(), 0);
          assert.equal(await done.count(), 0);
          assert.equal(await amount.isDisabled(), true);
        }
        await headers(1);
        await answer(1);
        await success();
        assert.deepEqual(await aborted(), [true, false]);
      });
    }
  }
});
