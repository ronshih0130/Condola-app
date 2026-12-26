import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { RecordReportReplyInput } from "./owner-finance-replies";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

const statementId = "statement";
const question = "這筆維修費有單據嗎？";
const readbackDate = "2026-12-14";
const source = `
  import { Suspense, startTransition, use, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { OwnerReportReplies } from "./src/components/owner-report-replies";

  const calls = [];
  let releaseReadback;
  const gate = new Promise(resolve => { releaseReadback = resolve; });
  const fixture = window.fixture = {
    calls,
    suspended: false,
    record(index) {
      const call = calls[index];
      const { kind, statementId, versionId } = call.input;
      call.result = { state: "recorded", replyId: "reply-" + index, kind, statementId, versionId };
      call.resolve(call.result);
    },
  };

  function Readback({ pending }) {
    if (pending) {
      fixture.suspended = true;
      use(pending);
    }
    return <output data-testid="readback">{pending ? "committed" : "initial"}</output>;
  }

  function Host() {
    const [version, setVersion] = useState(2);
    const [pending, setPending] = useState(null);
    const [items, setItems] = useState([]);
    const versionId = "v" + version;
    fixture.recordAction = input => {
      // Like Next's action dispatch, enqueue the refreshed tree synchronously
      // in a transition before returning a separately controlled write result.
      startTransition(() => setPending(gate));
      return new Promise(resolve => calls.push({ input, resolve }));
    };
    fixture.showVersion = setVersion;
    fixture.release = () => {
      startTransition(() => setItems(calls.filter(call => call.result).map(({ input, result }) => ({
        id: result.replyId, kind: input.kind, body: input.body,
        versionNo: Number(input.versionId.slice(1)), createdAt: ${JSON.stringify(readbackDate)}, byOwner: true,
      }))));
      releaseReadback();
    };
    const view = {
      statementId: ${JSON.stringify(statementId)}, transfers: null,
      replies: {
        displayedVersionId: versionId, latestVersionId: versionId, latestVersionNo: version,
        confirmedCurrent: items.some(item => item.kind === "confirm" && item.versionNo === version),
        canReply: true, stale: false, hadEarlierConfirm: false, items,
      },
    };
    return <Suspense fallback={<p>Loading report</p>}>
      <output data-testid="displayed-version">{view.replies.displayedVersionId}</output>
      <OwnerReportReplies view={view} locale="zh-TW" />
      <Readback pending={pending} />
    </Suspense>;
  }

  createRoot(document.getElementById("root")).render(<Host />);
`;

type Fixture = {
  calls: { input: RecordReportReplyInput }[];
  suspended: boolean;
  record(index: number): void;
  showVersion(version: number): void;
  release(): void;
};
declare const window: Window & { fixture: Fixture };

test("OWN-03 / J7.6: mounted replies unlock when the write settles during suspended readback", { timeout: 120_000 }, async t => {
  if (!(await mountedBrowserAvailable())) {
    t.skip("No local Chromium or Chrome for the mounted panel test");
    return;
  }
  const { build } = await import("esbuild");
  const { expect } = await import("@playwright/test");
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [appReact, { name: "mock-owner-reply-action", setup(b) {
      b.onResolve({ filter: /^@\/server\/owner-finance-replies-actions$/ }, () => ({ path: "action", namespace: "stub" }));
      b.onLoad({ filter: /^action$/, namespace: "stub" }, () => ({
        contents: "export const recordReportReplyAction = input => window.fixture.recordAction(input);",
      }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const context = await browser.newContext();

  async function openPanel(t: TestContext) {
    const page = await context.newPage();
    t.after(() => page.close());
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const panel = page.getByTestId("owner-report-replies");
    const readback = page.getByTestId("readback");
    await expect(readback).toHaveText("initial");
    return {
      page, panel, readback,
      confirm: panel.getByRole("button", { name: "確認此版本", exact: true }),
      ask: panel.getByRole("button", { name: "提出疑問", exact: true }),
      editor: panel.getByRole("textbox"),
      retry: panel.getByRole("button", { name: "重試同一筆", exact: true }),
      sent: panel.getByText("已送出。", { exact: true }),
      busy: panel.getByText("處理中…", { exact: true }),
      warning: panel.getByText("目前無法完成。請重新整理後再試。", { exact: true }),
      confirmed: panel.getByTestId("owner-report-confirm-state"),
      rows: panel.getByRole("listitem"),
      calls: () => page.evaluate(() => window.fixture.calls.map(call => call.input)),
      record: (index: number) => page.evaluate(index => window.fixture.record(index), index),
      waitForSuspension: () => page.waitForFunction(() => window.fixture.suspended),
      release: () => page.evaluate(() => window.fixture.release()),
    };
  }

  for (const nextVersion of [2, 3]) {
    await t.test(`question then confirm while readback is held (displayed version ${nextVersion})`, async t => {
      const f = await openPanel(t);
      await f.editor.fill(question);
      await f.ask.click();
      await f.record(0);
      await expect(f.sent).toBeVisible();
      await f.waitForSuspension();
      await expect(f.confirm, "J7.6 confirm locked after recorded dispute").toBeEnabled({ timeout: 500 });
      await expect(f.ask).toBeEnabled({ timeout: 500 });
      await expect(f.editor).toBeEditable({ timeout: 500 });
      await expect(f.editor).toHaveValue("", { timeout: 500 });
      await expect(f.busy).toHaveCount(0, { timeout: 500 });
      await expect(f.sent).toHaveCount(1);
      await expect(f.rows).toHaveCount(1);
      await expect(f.rows.first()).toContainText(question);

      if (nextVersion === 3) {
        await f.page.evaluate(() => window.fixture.showVersion(3));
        await expect(f.sent).toHaveCount(0);
        await expect(f.rows).toHaveCount(0);
      }
      const displayed = f.page.getByTestId("displayed-version");
      await expect(displayed).toHaveText(`v${nextVersion}`);
      const displayedVersionId = await displayed.textContent();
      await f.confirm.click();
      const calls = await f.calls();
      assert.deepEqual(calls, [
        { statementId, versionId: "v2", requestId: calls[0]?.requestId, kind: "dispute", body: question },
        { statementId, versionId: displayedVersionId, requestId: calls[1]?.requestId, kind: "confirm", body: null },
      ]);
      assert.ok(calls.every(call => call.requestId.length > 0));
      assert.notEqual(calls[0].requestId, calls[1].requestId);
      await f.record(1);
      await expect(f.sent).toHaveCount(1);
      await expect(f.confirmed).toHaveText(`已確認目前版本（第 ${nextVersion} 版）。`);
      await expect(f.busy).toHaveCount(0, { timeout: 500 });
      await expect(f.ask).toBeEnabled({ timeout: 500 });
      await expect(f.editor).toBeEditable({ timeout: 500 });
      await expect(f.confirm).toHaveCount(0, { timeout: 500 });
      await expect(f.rows).toHaveCount(nextVersion === 2 ? 1 : 0);
      await expect(f.readback).toHaveText("initial");

      await f.release();
      await expect(f.readback).toHaveText("committed");
      await expect(f.rows).toHaveCount(2);
      await expect(f.rows.filter({ hasText: question })).toHaveCount(1);
      await expect(f.rows.filter({ hasText: question })).toContainText(readbackDate);
      await expect(f.rows.filter({ hasText: `第 ${nextVersion} 版 · 確認` })).toHaveCount(1);
      await expect(f.confirmed).toHaveText(`已確認目前版本（第 ${nextVersion} 版）。`);
      await expect(f.warning).toHaveCount(0);
      assert.deepEqual(await f.calls(), calls);
    });
  }

  await t.test("an unresolved write locks both controls and the editor after two same-turn clicks", async t => {
    const f = await openPanel(t);
    await f.editor.fill(question);
    await f.ask.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect(f.confirm).toBeDisabled();
    await expect(f.retry).toBeDisabled();
    await expect(f.editor).toBeDisabled();
    await expect(f.busy).toBeVisible();
    await expect(f.sent).toHaveCount(0);
    assert.equal((await f.calls()).length, 1);
    await f.record(0);
    await expect(f.sent).toBeVisible();
    await f.waitForSuspension();
    await f.release();
    await expect(f.readback).toHaveText("committed");
    await expect(f.rows).toHaveCount(1);
    await expect(f.warning).toHaveCount(0);
  });
});
