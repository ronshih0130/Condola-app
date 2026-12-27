import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// MGT-226 mounted: the two forms for recording money, the staff panel and the owner's panel, in a local headless browser.
// Only the server actions, the router and fetch are stubbed.
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const HREF = "/m/payments?tab=yours&confirm=" + id(7);
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { RecordMoneyForm } from "./src/components/v3/m/record-money/form";
  import { PayDialog } from "./src/components/dialogs";
  import { PayConfirmChoice } from "./src/components/v3/m/money/reject-panel";
  import { OpsDrawer } from "./src/components/v3/m/ops-drawer";
  import { PaymentDrawer } from "./src/components/v3/owner/payment";
  const root = createRoot(document.getElementById("root"));
  window.calls = []; window.answers = []; window.log = []; window.refreshes = 0;
  window.server = (name, input) => { window.calls.push({ name, input: input instanceof FormData ? Object.fromEntries(input) : input }); return Promise.resolve(window.answers.shift()); };
  window.fetch = async (url, options) => { if (url !== "/save") return { ok: true, json: async () => ({ late: null }) };
    const result = await window.server("save", JSON.parse(options.body)); return { status: result.ok ? 200 : 400, json: async () => result }; };
  const report = (n, tenant, amount) => ({ id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"), tenant, amount, date: "2026/12/20", href: "/m/payments?tab=yours&confirm=00000000-0000-4000-8000-" + String(n).padStart(12, "0") });
  const lease = (leaseId, tenant, reports) => ({ leaseId, tenant, spaceLabel: "101", propertyName: "民生", currency: "TWD", balanceMinor: 1200000, paidMinor: 0, ...(reports.length ? { reports } : {}) });
  const A = report(7, "王小明", "NT$12,000"), B = report(8, "陳大文", "NT$3,000");
  window.form = (a, b = []) => root.render(<RecordMoneyForm key="f" choices={[lease("a", "王小明", a), lease("b", "林美", b)]} today="2026-12-23" initialLeaseId="a" cancelHref="/m" endpoint="/save" />);
  window.dialog = reports => root.render(<PayDialog leaseId="a" dueMinor={1200000} currency="TWD" label="登錄繳款" returnTo="staff" reports={reports} />);
  window.A = A; window.B = B;
  const texts = shown => ({ shown, ask: "ASK", report: "R", recorded: window.rows ?? [{ id: "1", text: "P1" }], note: "NOTE" });
  const Drawer = ({ children }) => window.rows ? <OpsDrawer titleId="t">{children}</OpsDrawer> : children;
  window.panel = shown => root.render(<Drawer><PayConfirmChoice key={shown} locale="zh-TW" title="確認已繳款．王小明" paymentId="${id(7)}" returnTo="/m" closeHref="/close" doneHref="/rejected" raceLine=""
    confirmLabel="確認已繳款" cancelLabel="取消" confirmAction={data => { window.server("confirm", data); }} details={<p>D</p>} confirmPlan="plan"
    recorded={{ texts: texts(shown), doneHref: "/same" }} submitSame={input => window.server("same", input)} submit={input => window.server("reject", input)} /></Drawer>);
  window.owner = shown => root.render(<PaymentDrawer locale="zh-TW" onClose={() => window.log.push("close")} onDone={(id, how) => window.log.push([id, how])}
    row={{ id: "${id(7)}", property: "民生", amountMinor: "1200000", currency: "TWD", paidOn: "2026-12-20", last5: "12345", rejectionVersion: "r", preview: { version: "v", plan: [] }, ...(shown ? { recorded: { shown, company: "租多啦" } } : {}) }} />);
`;
type W = { calls: { name: string; input: Record<string, unknown> }[]; answers: unknown[]; log: unknown[]; refreshes: number; A: unknown; B: unknown;
  form: (a: unknown[], b?: unknown[]) => void; dialog: (r: unknown[]) => void; panel: (shown: string) => void; owner: (shown: string | null) => void };

async function mounted(t: { after: (fn: () => unknown) => void }) {
  const { build } = await import("esbuild");
  const action = (names: string[]) => names.map(name => `export const ${name} = (...a) => window.server("${name}", a.at(-1));`).join("\n");
  const stubs: Record<string, string> = {
    nav: "export const useRouter = () => ({ replace: href => window.log.push(href), refresh: () => { window.refreshes += 1; }, push() {} });",
    link: "import React from 'react'; export const useLinkStatus = () => ({ pending: false }); export default function Link({ href, scroll, children, ...rest }) { return React.createElement('a', { href, ...rest }, children); }",
    actions: action(["actionApproveMatch", "actionImportCsv", "actionRecordByHand", "actionRecordPayment", "actionStatement"]),
    b169: action(["rejectReportAction", "samePaymentAction"]), owner: action(["ownerConfirmPaymentAction", "ownerRejectPaymentAction", "ownerSamePaymentAction"]),
    question: action(["recordingQuestionAction", "sameAsRecordedAction"]),
  };
  const bundle = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      for (const [filter, path] of [[/^next\/navigation$/, "nav"], [/^next\/link$/, "link"], [/server\/actions$/, "actions"], [/b169-actions$/, "b169"], [/b062-owner-payment-actions$/, "owner"], [/recording-question-actions$/, "question"]] as const) b.onResolve({ filter }, () => ({ path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js", resolveDir: process.cwd() }));
    } }],
  });
  assert.doesNotMatch(bundle.outputFiles[0].text, /payment_report_same|pg_advisory/, "no server code in the browser");
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/" ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.fulfill({ contentType: "text/css", body: "" }));
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return page;
}
const ONE = "王小明已回報 NT$12,000（2026/12/20 匯款），尚未確認。如果是同一筆款項，請直接確認此筆回報，不必再記錄一次。";
const STILL = "租客回報的款項仍待確認，請另外處理。";

test("MGT-226-AC1, AC2: 「記錄收到的錢」 asks before the fields, and once more in place of 「儲存」 when a report arrives", { timeout: 120000 }, async t => {
  const page = await mounted(t), w = <T,>(fn: (x: W) => T) => page.evaluate(`(${fn.toString()})(window)`) as Promise<T>;
  const waiting = page.getByTestId("waiting-reports"), amount = page.getByLabel("金額（必填）"), save = page.getByRole("button", { name: "儲存" }), other = page.getByTestId("other-payment");
  await w(x => x.form([x.A]));
  await waiting.waitFor();
  assert.equal(await waiting.locator("p").textContent(), ONE);
  assert.equal(await page.getByTestId("view-report").getAttribute("href"), HREF);
  assert.deepEqual([await amount.count(), await save.count()], [0, 0], "no field yet");
  await other.click();
  assert.deepEqual([await waiting.count(), await page.getByTestId("still-waiting").textContent()], [0, STILL]);
  // Another tenant without a report: the fields at once. Back: asked again.
  await page.getByLabel("租客").selectOption("b");
  assert.deepEqual([await waiting.count(), await page.getByTestId("still-waiting").count(), await amount.count()], [0, 0, 1]);
  await page.getByLabel("租客").selectOption("a"); assert.equal(await amount.count(), 0);
  await other.click();
  // A second report arrives: nothing is saved, the input stays, and only the new one is asked about.
  await amount.fill("500"); await w(x => { x.answers.push({ ok: false, error: "errors.paymentReportWaiting" }); }); await save.click();
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByRole("alert").textContent(), "此筆款項可能已經記錄過，請先查看回報。");
  assert.equal(await w(x => x.refreshes), 1);
  await w(x => x.form([x.A, x.B])); await waiting.waitFor();
  assert.match(await waiting.textContent() ?? "", /^陳大文已回報 NT\$3,000/);
  assert.deepEqual([await save.count(), await page.getByRole("alert").count(), await amount.inputValue()], [0, 0, "500"]);
  await other.click(); await w(x => { x.answers.push({ ok: true, result: {} }); }); await save.click();
  await page.getByText("已記下此筆款項。").waitFor();
  const calls = await w(x => x.calls.map(c => c.input));
  assert.deepEqual(calls.map(c => c.reportsShown), [[id(7)], [id(7), id(8)]]);
  assert.notEqual(calls[0].requestId, calls[1].requestId);
  // The next payment is asked about again; two reports have a row each.
  await page.getByRole("button", { name: "再記一筆" }).click();
  assert.equal(await waiting.locator("p").textContent(), "這份租約有 2 筆回報尚未確認。如果是同一筆款項，請直接確認該筆回報，不必再記錄一次。");
  assert.deepEqual(await waiting.locator("li").allInnerTexts(), ["王小明\nNT$12,000，2026/12/20 匯款查看回報", "陳大文\nNT$3,000，2026/12/20 匯款查看回報"]);
  assert.equal(await other.count(), 1);
});

test("MGT-226-AC1, AC2: 「登錄繳款」 on the lease page asks the same, and keeps what was typed", { timeout: 120000 }, async t => {
  const page = await mounted(t), w = <T,>(fn: (x: W) => T) => page.evaluate(`(${fn.toString()})(window)`) as Promise<T>;
  const waiting = page.getByTestId("waiting-reports"), last5 = page.getByTestId("pay-last5"), save = page.getByTestId("submit-payment"), other = page.getByTestId("other-payment");
  await w(x => x.dialog([])); await page.getByTestId("record-payment").click();
  assert.deepEqual([await waiting.count(), await save.count()], [0, 1], "no report, no question");
  await page.getByTestId("pay-dialog-close").click();
  await w(x => x.dialog([x.A])); await page.getByTestId("record-payment").click(); await waiting.waitFor();
  assert.deepEqual([await last5.count(), await save.count()], [0, 0]);
  await other.click(); assert.equal(await page.getByTestId("still-waiting").textContent(), STILL);
  await page.getByTestId("pay-amount").fill("500"); await last5.fill("12345");
  await w(x => { x.answers.push([x.A, x.B]); }); await save.click(); await waiting.waitFor();
  assert.match(await waiting.textContent() ?? "", /^陳大文已回報/);
  assert.deepEqual([await page.getByTestId("pay-amount").inputValue(), await last5.inputValue(), await save.count()], ["500", "12345", 0]);
  await other.click(); await save.click();
  await page.waitForFunction(() => (window as unknown as W).calls.length === 2);
  const calls = await w(x => x.calls);
  assert.deepEqual(calls.map(c => [c.name, c.input.reportsShown, c.input.amount, c.input.last5]), [["actionRecordByHand", id(7), "500", "12345"], ["actionRecordByHand", id(7) + "," + id(8), "500", "12345"]]);
  // Opened again: asked again.
  await page.getByTestId("pay-dialog-close").click(); await page.getByTestId("record-payment").click();
  assert.equal(await waiting.count(), 1); assert.equal(await save.count(), 0);
});

test("MGT-226-AC4, AC5: the panel asks first; 「是另一筆」 leads to the confirmation, 「是同一筆」 to what follows", { timeout: 120000 }, async t => {
  const page = await mounted(t), w = <T,>(fn: (x: W) => T) => page.evaluate(`(${fn.toString()})(window)`) as Promise<T>;
  const heading = () => page.textContent("#ops-drawer-title"), confirm = page.getByRole("button", { name: "確認已繳款" });
  await w(x => x.panel("one"));
  assert.equal(await heading(), "確認已繳款．王小明");
  assert.deepEqual([await confirm.count(), await page.locator(".btn.pri").count()], [0, 0], "nothing can be confirmed yet");
  assert.deepEqual(await page.locator("dt").allInnerTexts(), ["租客的回報", "已記錄的款項"]);
  assert.deepEqual([await page.getByTestId("recorded-same").textContent(), await page.getByTestId("recorded-other").textContent()], ["是同一筆", "是另一筆"]);
  // 「不通過」 and back.
  await page.getByTestId("reject-report").click(); assert.equal(await heading(), "不通過此筆回報");
  await page.getByRole("button", { name: "取消" }).click(); assert.equal(await page.getByTestId("recorded-question").textContent(), "ASK");
  // 「是同一筆」, 「返回」, and a payment that changed meanwhile.
  await page.getByTestId("recorded-same").click(); assert.equal(await heading(), "此筆款項已經記錄過");
  assert.equal(await page.getByTestId("recorded-note").textContent(), "NOTE");
  await page.getByTestId("same-back").click(); await page.getByTestId("recorded-same").click();
  await w(x => { x.answers.push({ ok: false, reason: "changed" }); }); await page.getByTestId("confirm-same").click();
  await page.getByText("狀態已變更，請重新整理。").waitFor(); assert.equal(await page.getByTestId("confirm-same").isDisabled(), true);
  // 「是另一筆」: today's panel, and the confirmation says which payments were seen. Another payment by then: asked again.
  await page.getByTestId("same-back").click(); await page.getByTestId("recorded-other").click();
  assert.equal(await page.locator(".btn.pri").textContent(), "確認已繳款"); await confirm.click();
  await page.waitForFunction(() => (window as unknown as W).calls.length === 2);
  assert.deepEqual(await w(x => x.calls.map(c => [c.name, c.input.recordedShown, c.input.confirmPlan ?? null])), [["same", "one", null], ["confirm", "one", "plan"]]);
  await w(x => x.panel("two")); await page.getByTestId("recorded-question").waitFor(); assert.equal(await confirm.count(), 0);
  await page.getByTestId("recorded-same").click(); await w(x => { x.answers.push({ ok: true }); }); await page.getByTestId("confirm-same").click();
  await page.waitForFunction(() => (window as unknown as W).log.includes("/same"));
  assert.equal(await page.locator("#ops-drawer-title").count(), 0, "the panel closes");
});

test("MGT-226-AC8: the owner's panel asks with the report only, and never says what staff recorded", { timeout: 120000 }, async t => {
  const page = await mounted(t), w = <T,>(fn: (x: W) => T) => page.evaluate(`(${fn.toString()})(window)`) as Promise<T>;
  const confirm = page.getByRole("button", { name: "確認已收到" });
  await w(x => x.owner("one"));
  assert.equal(await page.getByTestId("recorded-question").textContent(), "此筆款項可能已經記錄過。請對照銀行明細，確認是同一筆，還是另一筆。");
  assert.deepEqual(await page.locator("dt").allInnerTexts(), ["物件", "租客的回報"]); assert.deepEqual(await page.locator("dd").allInnerTexts(), ["民生", "NT$12,000，2026-12-20 匯款"]);
  assert.equal(await confirm.count(), 0);
  await page.getByRole("button", { name: "是同一筆" }).click();
  assert.equal(await page.getByTestId("recorded-note").textContent(), "此筆回報不會再計入帳單。租客會看到：「租多啦已記錄此筆付款，不需要重新回報。」");
  await page.getByRole("button", { name: "返回" }).click(); await page.getByRole("button", { name: "是另一筆" }).click();
  await w(x => { x.answers.push({ ok: false, reason: "recorded" }); }); await confirm.click();
  await page.waitForFunction(() => (window as unknown as W).refreshes === 1);
  await w(x => x.owner("two")); await page.getByTestId("recorded-question").waitFor(); assert.equal(await confirm.count(), 0, "another payment by then: asked again");
  await page.getByRole("button", { name: "是同一筆" }).click(); await w(x => { x.answers.push({ ok: true }); }); await page.getByRole("button", { name: "確認是同一筆" }).click();
  await page.waitForFunction(() => (window as unknown as W).log.length === 1);
  assert.deepEqual(await w(x => [x.log, x.calls.map(c => [c.name, c.input.recordedShown])]), [[[id(7), "same"]], [["ownerConfirmPaymentAction", "one"], ["ownerSamePaymentAction", "two"]]]);
});

const QUESTION = (amount: number, shown: string) => ({ of: { leaseId: "a", amountMajor: amount, paidOn: "2026-12-23" }, shown, ask: "ASK", typed: "T " + amount, rows: [{ id: "1", report: true, text: "R1" }, { id: "2", report: false, text: "H2" }] });

test("MGT-226-AC10: 「記錄收到的錢」 asks in place of 「儲存」 about money that already counts, and keeps what was typed", { timeout: 120000 }, async t => {
  const page = await mounted(t), w = <T,>(fn: (x: W) => T) => page.evaluate(`(${fn.toString()})(window)`) as Promise<T>;
  const answer = (...answers: unknown[]) => page.evaluate(list => { (window as unknown as W).answers.push(...list); }, answers);
  const asks = page.getByTestId("maybe-recorded"), amount = page.getByLabel("金額（必填）"), save = page.getByRole("button", { name: "儲存" });
  const refused = { ok: false, error: "errors.paymentMaybeRecorded" };
  await w(x => x.form([])); await amount.fill("500"); await answer(refused, QUESTION(500, "one")); await save.click(); await asks.waitFor();
  assert.deepEqual([await save.count(), await page.getByRole("alert").count(), await amount.inputValue()], [0, 0, "500"]);
  assert.deepEqual([await asks.locator("dt").allInnerTexts(), await asks.locator("dd").allInnerTexts()], [["要記錄的款項", "已確認的回報", "已記錄的款項"], ["T 500", "R1", "H2"]]);
  assert.doesNotMatch(await asks.textContent() ?? "", /另一筆回報/);
  const wide = await Promise.all(["recorded-same", "recorded-other"].map(async id => (await page.getByTestId(id).boundingBox())!.width)); assert.equal(wide[0], wide[1]);
  assert.equal(await page.locator(".btn.pri").count(), 0, "neither answer is solid");
  // Another amount: the question goes, and the server asks again.
  await amount.fill("501"); assert.deepEqual([await asks.count(), await save.count()], [0, 1]);
  await amount.fill("500"); await asks.waitFor();
  await page.getByTestId("recorded-other").click(); assert.deepEqual([await asks.count(), await save.count()], [0, 1]);
  await amount.fill("600"); await answer(refused, QUESTION(600, "two")); await save.click(); await asks.waitFor();
  // The confirmation was reversed meanwhile.
  await answer({ ok: false, reason: "changed" }); await page.getByTestId("recorded-same").click(); await page.getByText("狀態已變更，請重新整理。").waitFor();
  assert.equal(await page.getByTestId("not-recorded-again").count(), 0); assert.equal(await page.getByTestId("recorded-same").isDisabled(), true);
  await page.getByTestId("recorded-other").click(); await answer({ ok: true, result: {} }); await save.click(); await page.getByText("已記下此筆款項。").waitFor();
  const calls = await w(x => x.calls);
  assert.deepEqual(calls.filter(c => c.name === "save").map(c => [c.input.amountMajor, c.input.recordedShown]), [[500, undefined], [600, undefined], [600, "two"]]);
  assert.deepEqual(calls.find(c => c.name === "sameAsRecordedAction")?.input, { leaseId: "a", amountMajor: 600, paidOn: "2026-12-23", recordedShown: "two" });
  // 「是同一筆」: string 11 where 「已記下此筆款項。」 stands.
  await page.getByRole("button", { name: "再記一筆" }).click(); await amount.fill("500"); await answer(refused, QUESTION(500, "three")); await save.click(); await asks.waitFor();
  await answer({ ok: true }); await page.getByTestId("recorded-same").click();
  assert.equal(await page.getByTestId("not-recorded-again").textContent(), "此筆款項已經記錄過，未重複記錄。");
  assert.equal(await page.getByRole("link", { name: "返回" }).count(), 1);
  await page.getByRole("button", { name: "再記一筆" }).click(); assert.equal(await amount.inputValue(), "");
  // The question can't be read: the sentence, and nothing lost.
  await amount.fill("500"); await answer(refused, null); await save.click(); await page.getByRole("alert").waitFor();
  assert.deepEqual([await page.getByRole("alert").textContent(), await amount.inputValue()], ["此筆款項可能已經記錄過，請先查看回報。", "500"]);
});

test("MGT-226-AC10: 「登錄繳款」 asks the same in the dialog", { timeout: 120000 }, async t => {
  const page = await mounted(t), w = <T,>(fn: (x: W) => T) => page.evaluate(`(${fn.toString()})(window)`) as Promise<T>;
  const answer = (...answers: unknown[]) => page.evaluate(list => { (window as unknown as W).answers.push(...list); }, answers);
  const asks = page.getByTestId("maybe-recorded"), amount = page.getByTestId("pay-amount"), last5 = page.getByTestId("pay-last5"), save = page.getByTestId("submit-payment");
  const open = () => page.getByTestId("record-payment").click();
  await w(x => x.dialog([])); await open(); await amount.fill("500"); await last5.fill("12345");
  await answer(QUESTION(500, "one")); await save.click(); await asks.waitFor();
  assert.deepEqual([await save.count(), await amount.inputValue(), await last5.inputValue()], [0, "500", "12345"]);
  await page.getByTestId("recorded-other").click(); await answer(undefined); await save.click();
  await page.waitForFunction(() => (window as unknown as W).calls.length === 2);
  assert.deepEqual(await w(x => x.calls.map(c => [c.name, c.input.recordedShown ?? null, c.input.amount])), [["actionRecordByHand", null, "500"], ["actionRecordByHand", "one", "500"]]);
  // A changed field takes the answer back.
  await amount.fill("600"); await answer(QUESTION(600, "two")); await save.click(); await asks.waitFor();
  assert.equal(await w(x => x.calls.at(-1)!.input.recordedShown ?? null), null);
  await answer({ ok: true }); await page.getByTestId("recorded-same").click();
  assert.equal(await page.getByTestId("not-recorded-again").textContent(), "此筆款項已經記錄過，未重複記錄。"); assert.equal(await save.count(), 0);
  await page.getByRole("button", { name: "再記一筆" }).click(); assert.deepEqual([await amount.inputValue(), await last5.inputValue(), await save.count()], ["", "", 1]);
  await amount.fill("500"); await answer(QUESTION(500, "three"), { ok: true }); await save.click(); await asks.waitFor(); await page.getByTestId("recorded-same").click();
  await page.getByRole("button", { name: "返回" }).click(); assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal((await w(x => x.log)).length, 0, "the ledger stays as it was");
});

test("MGT-226: with six recorded payments both answers can be reached and pressed on a phone of 375 by 667", { timeout: 120000 }, async t => {
  const page = await mounted(t); await page.setViewportSize({ width: 375, height: 667 });
  const css = ["src/app/globals.css", "src/app/ui-targets.css", "public/brand/v2/theme.css", ...["components", "ops-drawer", "record-money"].map(name => `public/brand/v3/${name}.css`)].map(file => readFileSync(file, "utf8").replace(/@import[^;]+;/g, ""));
  for (const content of css) await page.addStyleTag({ content });
  const text = "NT$12,000，2026年12月21日 收到，用於 12 月帳單", rows = Array.from({ length: 6 }, (_, i) => ({ id: String(i), report: false, text, matched: "此筆記錄已確認與另一筆回報相同（NT$12,000，2026年12月18日 匯款）。如果租客匯了兩次，請選「是另一筆」。" }));
  const question = { ...QUESTION(500, "q"), ask: "此筆款項可能已經記錄過。請對照銀行明細，確認是同一筆，還是另一筆。", typed: text, rows };
  /** Shown whole, on top of everything else, and large enough for a finger, after scrolling as a finger can. */
  const reach = async (names: [string, string], where: string) => { for (const name of names) {
    const button = page.getByRole("button", { name, exact: true }); await button.scrollIntoViewIfNeeded();
    const seen = await button.evaluate((el: Element) => { const b = el.getBoundingClientRect(), top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, height: b.height, free: top === el || el.contains(top) }; });
    assert.ok(seen.top >= 0 && seen.bottom <= 667 && seen.left >= 0 && seen.right <= 375 && seen.height >= 44 && seen.free, `${where}, ${name}: ${JSON.stringify(seen)}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= 375, `${where}: no scrolling sideways`);
  } };
  const answers: [string, string] = ["是同一筆", "是另一筆"], put = (answer: unknown) => page.evaluate(a => { (window as unknown as W).answers.push(a); }, answer);
  await page.evaluate(() => { Object.assign(document.documentElement.dataset, { brand: "v2", brandV3: "" }); (window as unknown as W).form([]); });
  await page.getByLabel("金額（必填）").fill("500"); await put({ ok: false, error: "errors.paymentMaybeRecorded" }); await put(question);
  await page.getByRole("button", { name: "儲存" }).click(); await page.getByTestId("maybe-recorded").waitFor(); await reach(answers, "記錄收到的錢"); await page.getByTestId("recorded-other").click();
  for (const v3 of [true, false]) {
    await page.evaluate(on => { document.documentElement.dataset.brand = "v2"; if (on) document.documentElement.dataset.brandV3 = ""; else delete document.documentElement.dataset.brandV3; }, v3);
    await page.evaluate(() => (window as unknown as W).dialog([])); await page.getByTestId("record-payment").click();
    await page.getByTestId("pay-amount").fill("500"); await page.getByTestId("pay-last5").fill("12345"); await put(question); await page.getByTestId("submit-payment").click(); await page.getByTestId("maybe-recorded").waitFor();
    await reach(answers, `登錄繳款, 3.0 ${v3}`); await page.getByTestId("recorded-other").click(); await page.getByTestId("submit-payment").waitFor(); await page.keyboard.press("Escape"); await page.getByRole("dialog").waitFor({ state: "detached" });
  }
  await page.evaluate(() => { document.documentElement.dataset.brandV3 = ""; });
  await page.evaluate(all => { Object.assign(window, { rows: all }); (window as unknown as W).panel("six"); }, rows);
  await page.getByTestId("recorded-matched").nth(5).waitFor(); await reach(answers, "the confirm panel"); await page.getByRole("button", { name: "是同一筆", exact: true }).click(); await page.getByText("NOTE").waitFor();
});

test("MGT-226-AC10: the question belongs to the values in the fields, and exactly these are saved", { timeout: 120000 }, async t => {
  const page = await mounted(t), w = <T,>(fn: (x: W) => T) => page.evaluate(`(${fn.toString()})(window)`) as Promise<T>;
  const answer = (...answers: unknown[]) => page.evaluate(list => { (window as unknown as W).answers.push(...list); }, answers);
  /** The server takes its time; release(value) is its answer. */
  const slow = () => page.evaluate(() => { (window as unknown as W).answers.push(new Promise(done => { Object.assign(window, { release: done }); })); });
  const release = async (value: unknown) => { await page.evaluate(v => (window as unknown as { release: (v: unknown) => void }).release(v), value); await page.waitForTimeout(100); };
  const asks = page.getByTestId("maybe-recorded"), other = page.getByTestId("recorded-other"), same = page.getByTestId("recorded-same"), notAgain = page.getByTestId("not-recorded-again");
  const refused = { ok: false, error: "errors.paymentMaybeRecorded" };
  /** Typing, also where a field doesn't take it. */
  const type = (field: ReturnType<typeof page.locator>, value: string) => field.fill(value, { timeout: 300 }).catch(() => {});

  await t.test("登錄繳款", async t => {
    const field = (name: string) => page.locator(`form.modal [name="${name}"]`), save = page.getByTestId("submit-payment"), names = ["amount", "paidOn", "last5", "reference"];
    const stands = () => Promise.all(names.map(name => field(name).inputValue()));
    const sent = async () => { const input = (await w(x => x.calls.filter(c => c.name === "actionRecordByHand").at(-1)!)).input; return [...names, "recordedShown"].map(name => input[name] ?? null); };
    const typed = ["11985", "2026-12-20", "54321", "note"], reopen = async () => { if (await page.getByRole("dialog").count()) await page.keyboard.press("Escape"); await page.getByTestId("record-payment").click(); };
    const fill = async () => { for (const [i, name] of names.entries()) await field(name).fill(typed[i]); };
    await w(x => x.dialog([]));
    await t.test("the fields keep what was typed through the question and its answer, and that is saved", async () => {
      await reopen(); await fill(); await answer(QUESTION(11985, "one")); await save.click(); await asks.waitFor();
      assert.deepEqual([await stands(), await sent()], [typed, [...typed, null]]);
      await other.click(); assert.deepEqual(await stands(), typed);
      await answer(undefined); await save.click(); await page.waitForTimeout(100);
      assert.deepEqual([await stands(), await sent()], [typed, [...typed, "one"]]);
    });
    for (const [i, value] of ["12000", "2026-12-19", "11111", "other"].entries()) await t.test(`${names[i]} is changed after the question, or after its answer: asked again, and the new value is sent`, async () => {
      for (const answered of [false, true]) {
        await reopen(); await fill(); await answer(QUESTION(11985, "one")); await save.click(); await asks.waitFor(); if (answered) await other.click();
        await field(names[i]).fill(value); assert.deepEqual([await asks.count(), await save.count()], [0, 1]);
        await answer(QUESTION(12000, "two")); await save.click(); await asks.waitFor();
        assert.deepEqual(await sent(), [...typed.with(i, value), null]);
      }
    });
    await t.test("typing while the first save is under way", async () => {
      await reopen(); await fill(); await slow(); await save.click();
      for (const [i, value] of ["12000", "2026-12-24", "11111", "other"].entries()) await type(field(names[i]), value);
      const asked = await sent(); await release(QUESTION(11985, "one"));
      assert.deepEqual([await asks.count(), await stands()], [1, typed]); assert.deepEqual(asked, [...typed, null]);
    });
    await t.test("closed and opened again while the first save is under way", async () => {
      await reopen(); await fill(); await slow(); await save.click(); await reopen(); await release(QUESTION(11985, "one"));
      assert.equal(await asks.count(), 0, `a question about 2026-12-20 over ${(await stands())[1]}`);
    });
    await t.test("typing while 「是同一筆」 is under way", async () => {
      await reopen(); await fill(); await answer(QUESTION(11985, "one")); await save.click(); await asks.waitFor(); await slow(); await same.click();
      await type(field("amount"), "12000"); const now = (await stands())[0]; await release({ ok: true });
      assert.deepEqual([now, await notAgain.count()], now === "11985" ? ["11985", 1] : ["12000", 0], "「未重複記錄」 answers for what stands in the fields");
    });
  });

  await t.test("記錄收到的錢", async t => {
    const amount = page.getByLabel("金額（必填）"), date = page.getByLabel("收到日期"), last5 = page.locator('input[maxlength="5"]'), note = page.locator("textarea"), save = page.getByRole("button", { name: "儲存" });
    const fields = [amount, date, last5, note], typed = ["11985", "2026-12-20", "54321", "note"], stands = () => Promise.all(fields.map(field => field.inputValue()));
    const sent = async () => { const input = (await w(x => x.calls.filter(c => c.name === "save").at(-1)!)).input; return ["amountMajor", "paidOn", "last5", "reference", "recordedShown"].map(name => input[name] ?? null); };
    const start = async () => { await page.evaluate(() => (window as unknown as { form: (a: unknown[]) => void; dialog: (a: unknown[]) => void }).dialog([])); await page.getByTestId("record-payment").waitFor(); await w(x => x.form([])); await page.getByLabel("轉帳").check(); for (const [i, field] of fields.entries()) await field.fill(typed[i]); };
    await t.test("the fields keep what was typed, and that is saved", async () => {
      await start(); await answer(refused, QUESTION(11985, "one")); await page.evaluate(() => { const q = (window as unknown as W).answers.at(-1) as { of: { paidOn: string } }; q.of.paidOn = "2026-12-20"; }); await save.click(); await asks.waitFor();
      assert.deepEqual([await stands(), await sent()], [typed, [11985, ...typed.slice(1), null]]);
      await other.click(); assert.deepEqual(await stands(), typed); await answer({ ok: true, result: {} }); await save.click(); await page.getByText("已記下此筆款項。").waitFor();
      assert.deepEqual(await sent(), [11985, ...typed.slice(1), "one"]);
    });
    for (const [i, value] of [[0, "12000"], [1, "2026-12-19"]] as const) await t.test(`${["amount", "date"][i]} is changed after the answer: asked again`, async () => {
      await start(); await answer(refused, QUESTION(11985, "one")); await save.click(); await asks.waitFor(); await other.click(); await fields[i].fill(value);
      await answer(refused, QUESTION(12000, "two")); await save.click(); await asks.waitFor(); assert.equal((await sent())[4], null); assert.equal(String((await sent())[i]), value);
    });
    await t.test("typing while the first save is under way", async () => {
      await start(); await slow(); await save.click(); for (const field of fields) assert.equal(await field.isEditable(), false);
      await release(refused);
    });
    await t.test("typing while 「是同一筆」 is under way", async () => {
      await start(); await answer(refused, QUESTION(11985, "one")); await save.click(); await asks.waitFor(); await slow(); await same.click();
      await type(amount, "12000"); const now = await amount.inputValue(); await release({ ok: true });
      assert.deepEqual([now, await notAgain.count()], now === "11985" ? ["11985", 1] : ["12000", 0], "「未重複記錄」 answers for what stands in the fields");
    });
  });
});
