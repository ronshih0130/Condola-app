import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { paymentRequestCopy } from "../i18n/lanes/reminders";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";

(globalThis as { React?: typeof React }).React = React;
// Made-up data only. The two forms share useRecordMoney; here both are driven through the same steps in a browser and must send the same.
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const entry = `import React, { useState } from "react"; import { createRoot } from "react-dom/client";
  import { RecordMoneyForm } from "./src/components/v3/m/record-money/form"; import { RecordMoneyFormV4 } from "./src/components/v4/record-money";
  const Form = location.search === "?v4" ? RecordMoneyFormV4 : RecordMoneyForm; let n = 0; crypto.randomUUID = () => "request-" + ++n;
  window.calls = []; window.answers = [];
  window.server = (name, input) => { window.calls.push({ name, input }); return Promise.resolve(window.answers.shift()); };
  window.fetch = async (url, options) => { if (url !== "/save") return { ok: true, json: async () => ({ late: window.late ?? null }) };
    const result = await window.server("save", JSON.parse(options.body)); if (result === "throw") throw Error("offline"); return { status: result.ok ? 200 : 400, json: async () => result }; };
  const report = n => ({ id: "report-" + n, tenant: "租客" + n, amount: "NT$3,000", date: "2026/12/20", href: "/m/payments?confirm=" + n });
  const lease = (leaseId, tenant, extra = {}) => ({ leaseId, tenant, spaceLabel: "101", propertyName: "示範公寓", currency: "TWD", balanceMinor: 1200000, paidMinor: 0, ...extra });
  const first = [lease("a", "甲", { reports: [report(1)] }), lease("b", "乙"), lease("c", "丙", { ended: true })];
  function App() { const [choices, setChoices] = useState(first), [topups, setTopups] = useState([]), [lost, setLost] = useState(false); window.owe = setTopups; window.lose = setLost; window.onRefresh = () => { if (window.next) setChoices(window.next(report, lease)); };
    return <div className="b4"><div className="b4-region"><section className="b4-record"><Form choices={choices} topups={topups} unread={lost ? { line: <p data-testid="unread-line">LINE</p>, retryHref: "/m/payments/record?from=x" } : undefined} today="2026-12-22" initialLeaseId="a" cancelHref="/m/payments" endpoint="/save" /></section></div></div>; }
  createRoot(document.getElementById("root")).render(<App />);`;
type W = { calls: { name: string; input: Record<string, unknown> }[]; answers: unknown[]; next?: unknown; late?: unknown };

test("both designs, the same steps: the same questions and the same requests", { timeout: 240_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild");
  const js = (await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent",
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "nav", namespace: "stub" })); b.onResolve({ filter: /recording-question-actions$/ }, () => ({ path: "question", namespace: "stub" })); b.onResolve({ filter: /components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ resolveDir: process.cwd(), contents: args.path === "nav" ? "export const useRouter = () => ({ refresh: () => window.onRefresh() });"
        : args.path === "link" ? "export default 'a';" : 'export const recordingQuestionAction = input => window.server("question", input), sameAsRecordedAction = input => window.server("same", input);' }));
    } }] })).outputFiles[0].text;
  const css = ["tokens", "components", "shell"].map(name => readFileSync(`public/brand/v4/${name}.css`, "utf8")).join("\n");
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const drive = async (v4: boolean) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    await page.route("**/*", route => { const { pathname } = new URL(route.request().url()); return route.fulfill(pathname === "/" ? { contentType: "text/html", body: `<html data-brand="v2" data-brand-v3 data-brand-v4><style>${v4 ? css : ""}</style><div id="root"></div><script src="/a.js"></script></html>` } : pathname === "/a.js" ? { contentType: "text/javascript", body: js } : { contentType: "text/css", body: "" }); });
    await page.goto(`http://127.0.0.1/${v4 ? "?v4" : ""}`);
    const answers = (...list: unknown[]) => page.evaluate(next => { (window as unknown as W).answers = next; }, list);
    const lease = page.getByLabel("租客"), amount = page.getByLabel("金額（必填）"), date = page.getByLabel("收到日期（必填）"), last5 = page.getByLabel("帳號末五碼"), save = page.getByRole("button", { name: "儲存" }), retry = page.getByRole("button", { name: "再試一次" }), alert = page.getByRole("alert");
    const transfer = () => v4 ? page.getByLabel("方式").selectOption("bank_transfer") : page.getByRole("radio", { name: "轉帳" }).check();
    const only4 = (check: () => Promise<void>) => v4 ? check() : undefined;

    // The tenant's own report first; no field before the answer.
    await page.getByTestId("waiting-reports").waitFor(); assert.deepEqual([await amount.count(), await save.count()], [0, 0]);
    assert.equal(await page.getByRole("link", { name: "查看回報" }).getAttribute("href"), "/m/payments?confirm=1");
    await only4(async () => { assert.equal(await page.getByTestId("record-money-balance").textContent(), "待收 NT$12,000"); });
    await page.getByTestId("other-payment").click(); assert.equal(await page.getByTestId("still-waiting").count(), 1); assert.equal(await amount.inputValue(), "");
    // A refusal belongs to its field, and a corrected try is a new request.
    await amount.fill("5000"); await transfer(); await last5.fill("12345");
    for (const [error, line, field] of [["errors.last5", "請輸入五位數的帳號末五碼。", last5], ["errors.paidFuture", "收到日期不能晚於今天。請確認日期。", date]] as const) {
      await answers({ ok: false, error }); await save.click(); await page.getByText(line).waitFor(); assert.equal(await alert.count(), 1);
      await only4(async () => { assert.equal(await field.getAttribute("aria-invalid"), "true"); assert.equal(await page.locator("[aria-invalid]").count(), 1); });
    }
    // Too much: said at the field; what was typed stays and the corrected try is a new request.
    await amount.fill("95000"); await transfer(); await last5.fill("12345"); await page.getByLabel("備註（選填）").fill("note");
    await answers({ ok: false, error: "errors.amountTooHigh" }); await save.click(); await alert.waitFor(); assert.equal(await alert.textContent(), "金額超過待收金額。");
    await only4(async () => { assert.equal(await amount.getAttribute("aria-invalid"), "true"); assert.equal(await amount.evaluate(e => document.getElementById(e.getAttribute("aria-describedby")!)!.textContent), "金額超過待收金額。"); assert.equal(await alert.evaluate(e => document.activeElement === e), true); assert.equal(await retry.count(), 0, "one button that saves"); });
    // No answer at all: frozen, and 「再試一次」 sends exactly the same again.
    await amount.fill("5000"); await answers("throw"); await save.click(); await page.getByText(paymentRequestCopy["zh-TW"].unknown).waitFor();
    assert.deepEqual([await amount.isDisabled(), await lease.isDisabled(), await amount.inputValue(), await last5.inputValue()], [true, true, "5000", "12345"]);
    await only4(async () => { assert.equal(await save.count(), 0); assert.equal(await page.locator(".b4-btn.pri").count(), 1); });
    // A refusal that proves nothing about the first try: still frozen, said above the button, and the focus is on it.
    await answers({ ok: false, error: "errors.forbidden" }); await retry.click(); await page.getByText("你沒有權限記錄收到的錢。").waitFor(); assert.equal(await amount.isDisabled(), true);
    await only4(async () => { assert.equal(await alert.count(), 1); assert.equal(await alert.evaluate(e => document.activeElement === e), true); });
    // One that proves the first try was never saved: the fields open again, the sentence stands at the field.
    await answers({ ok: false, error: "errors.amountTooHigh" }); await retry.click(); await page.getByText("金額超過待收金額。").waitFor(); assert.equal(await amount.isDisabled(), false); assert.equal(await alert.count(), 1);
    await answers("throw"); await save.click(); await page.getByText(paymentRequestCopy["zh-TW"].unknown).waitFor();
    await answers({ ok: true, result: { reportMonth: "2027-01" } });
    await page.evaluate(() => { const button = [...document.querySelectorAll("button")].find(b => b.textContent === "再試一次")!; button.click(); button.click(); });
    await page.getByText("已記下此筆款項。").waitFor(); assert.equal(await page.getByText("已繳 NT$5,000・還差 NT$7,000").count(), 1); assert.equal(await page.getByTestId("payment-month-saved").count(), 1);
    await only4(async () => { assert.equal(await page.getByText("甲・101・示範公寓").count(), 1); });
    // The next one: empty again, and asked again. Another tenant: no question.
    await page.getByRole("button", { name: "再記一筆" }).click(); await page.getByTestId("waiting-reports").waitFor(); await lease.selectOption("b");
    assert.deepEqual([await amount.inputValue(), await date.inputValue(), await last5.count()], ["", "2026-12-22", 0]);
    // A report arrives while typing: asked in place of 「儲存」.
    await page.evaluate(() => { (window as unknown as W).next = (report: (n: number) => unknown, lease: (...a: unknown[]) => unknown) => [lease("b", "乙", { reports: [report(2)] }), lease("c", "丙", { ended: true })]; });
    await amount.fill("300"); await date.fill("2026-12-20"); await answers({ ok: false, error: "errors.paymentReportWaiting" }); await save.click(); await page.getByTestId("waiting-reports").waitFor();
    assert.deepEqual([await save.count(), await alert.count(), await amount.inputValue()], [0, 0, "300"]); await page.getByTestId("other-payment").click();
    // Maybe recorded already: neither answer is the main one; another amount takes the question away.
    const question = { shown: "S", of: { leaseId: "b" }, ask: "ASK", typed: "T", rows: [{ id: "1", report: true, text: "R1" }] };
    await answers({ ok: false, error: "errors.paymentMaybeRecorded" }, question); await save.click(); const asked = page.getByTestId("maybe-recorded"); await asked.waitFor();
    assert.deepEqual([await save.count(), await asked.locator(".pri").count()], [0, 0]); await amount.fill("400"); assert.deepEqual([await asked.count(), await save.count()], [0, 1]);
    // The other amount is refused; back to the first one, the question is there again and the old refusal is not.
    await amount.fill("95000"); await answers({ ok: false, error: "errors.amountTooHigh" }); await save.click(); await alert.waitFor(); await amount.fill("300");
    await asked.waitFor(); assert.deepEqual([await alert.count(), await page.locator("[aria-invalid]").count()], [0, 0]); await page.getByTestId("recorded-other").click(); await answers({ ok: false, error: "errors.paymentMaybeRecorded" }, question); await save.click(); await asked.waitFor();
    await answers({ ok: true }); await page.getByTestId("recorded-same").click(); assert.equal(await page.getByTestId("not-recorded-again").textContent(), "此筆款項已經記錄過，未重複記錄。");
    // A tenant who has left says so; nobody left: nothing to fill in.
    await page.getByRole("button", { name: "再記一筆" }).click(); await lease.selectOption("c");
    await only4(async () => { assert.equal(await page.getByTestId("record-money-balance").textContent(), "已退租・待收 NT$12,000"); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390); });
    // The settlements can't be read: the form stays usable and says so. After the last lease is paid the save is still confirmed, and "nobody owes" isn't claimed.
    const lose = (on: boolean) => page.evaluate(value => { (window as unknown as { lose: (value: boolean) => void }).lose(value); }, on);
    await lose(true); await page.getByTestId("unread-line").waitFor(); assert.deepEqual([await save.count(), await amount.count()], [1, 1]);
    await page.evaluate(() => { (window as unknown as W).next = () => []; }); await amount.fill("12000"); await answers({ ok: true, result: {} }); await save.click(); await page.getByText("已記下此筆款項。").waitFor();
    assert.doesNotMatch(await page.locator(".b4-record").innerText(), /待收/, "paid in full: nothing says that money is still owed");
    assert.equal(await page.getByRole("link", { name: "返回" }).getAttribute("href"), "/m/payments"); await page.getByRole("button", { name: "再記一筆" }).click();
    await page.getByText("目前無法載入，請稍後再試。").waitFor(); assert.deepEqual([await page.getByText("目前沒有待收的租約。").count(), await page.getByRole("link", { name: "再試一次" }).getAttribute("href")], [0, "/m/payments/record?from=x"]);
    await lose(false); await page.getByText("目前沒有待收的租約。").waitFor();
    // MGT-151-AC7: only a 退租結算 is still owed. Not empty: the sentence and the way there, and nothing to fill in.
    const owe = (...rows: object[]) => page.evaluate(next => (window as unknown as { owe: (rows: object[]) => void }).owe(next), rows), topup = page.getByTestId("record-money-topup"), go = page.getByRole("link", { name: "前往退租結算" });
    const row = { leaseId: "d", tenant: "丁", spaceLabel: "102", propertyName: "示範公寓", currency: "TWD", amountMinor: "300000", minorUnit: 2 };
    await owe(row); await topup.waitFor(); assert.match(await topup.innerText(), /這位租客沒有待收的帳單，但退租結算尚應補 NT\$3,000。請到退租結算記錄此筆款項。/);
    assert.deepEqual([await page.locator("optgroup").getAttribute("label"), await page.locator("optgroup option").allTextContents(), await lease.inputValue()], ["退租結算尚有應補", ["丁・102・示範公寓"], "d"]);
    assert.deepEqual([await go.getAttribute("href"), await amount.count(), await save.count()], ["/m/leases/d?tab=settlement", 0, 0]);
    await only4(async () => { assert.equal(await page.locator(".b4-btn.pri").count(), 1); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390); });
    // An open bill as well: the form stays, and the sentence says where the other money belongs.
    await page.evaluate(() => { (window as unknown as W).next = (_: unknown, lease: (...a: unknown[]) => unknown) => [lease("d", "丁")]; (window as unknown as { onRefresh: () => void }).onRefresh(); });
    await save.waitFor(); assert.match(await topup.innerText(), /退租結算另有應補 NT\$3,000。如果收到的是此筆款項，請到退租結算記錄。/); assert.deepEqual([await go.count(), await page.locator("optgroup").count(), await amount.count()], [1, 0, 1]);
    const calls = await page.evaluate(() => (window as unknown as W).calls); await page.close(); return calls;
  };
  const old = await drive(false), now = await drive(true);
  assert.equal(old.length, 16); assert.deepEqual(now, old);
  const saves = now.filter(call => call.name === "save").map(call => call.input);
  const [, , refused, lost, again, proven, lost2, saved] = saves;
  assert.notEqual(refused.requestId, lost.requestId); assert.deepEqual([again, proven], [lost, lost], "without an answer, and until a refusal proves it was never saved: the same request");
  assert.notEqual(lost2.requestId, lost.requestId, "then a new one"); assert.deepEqual(saved, lost2);
});

test("the page: brand_v4 off is the 3.0 page, on is 4.0, with the same reads, in every state", async () => {
  const file = "src/app/m/payments/record/page.tsx", source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const real = createRequire(`${process.cwd()}/${file}`), choice = { leaseId: id(1), tenant: "甲", spaceLabel: "101", propertyName: "示範公寓", currency: "TWD", balanceMinor: 100, paidMinor: 0 };
  const run = async (v4: boolean, view: object, query: object = {}, open: object = { state: "ready", rows: [] }, prepaid = false) => {
    const calls: string[] = []; let gate: { flagKey: string } | null = null;
    const form = (name: string) => function Form(props: object) { return <p>{name + JSON.stringify(props)}</p>; };
    const stubs: Record<string, unknown> = {
      "@/components/v3/m/record-money/form": { RecordMoneyForm: form("V3") }, "@/components/v4/record-money": { ...real("../../../../components/v4/record-money"), RecordMoneyFormV4: form("V4") }, "@/i18n/lanes/brand-v3": real("../../../../i18n/lanes/brand-v3"), "@/i18n/lanes/brand-v3-record-money": real("../../../../i18n/lanes/brand-v3-record-money"),
      "@/server/b074-record-money": { recordMoneyBackHref: (from: unknown) => typeof from === "string" ? from : "/m/payments", recordMoneyChoices: async () => { calls.push("choices"); return view; } }, "@/components/v3/m/money/open-topups": real("../../../../components/v3/m/money/open-topups"), "@/server/open-topups": { openTopups: async () => { calls.push("topups"); return open; } }, "@/server/b074-quick-action-access": {}, "@/server/brand-v3": {}, "@/server/brand-v4": { pageBrandV4: async () => v4 },
      "@/components/link": { __esModule: true, default: (props: object) => <a {...props} /> }, "@/i18n/lanes/brand-v3-prepaid-rent": real("../../../../i18n/lanes/brand-v3-prepaid-rent"), "@/server/prepaid-rent-access": { prepaidLink: async (_: object, to: { from: string }) => prepaid ? `/m/payments/prepaid?from=${encodeURIComponent(to.from)}` : null },
      "@/server/paid-date": { companyToday: async () => { calls.push("today"); return "2026-12-22"; } }, "@/server/page-flag-gate": { withPageFlagGate: (options: { flagKey: string }, page: unknown) => { gate = options; return page; } }, "@/server/repair-rules": { isUuid: (value: string) => /^[0-9a-f-]{36}$/.test(value) } };
    const compiled = { exports: {} as { default: (props: object, session: object) => Promise<React.ReactNode> } };
    new Function("require", "exports", "module", source)((name: string) => stubs[name] ?? assert.fail(name), compiled.exports, compiled);
    assert.equal((gate as { flagKey: string } | null)?.flagKey, "payment_results_v2");
    return { out: renderToStaticMarkup(<>{await compiled.exports.default({ searchParams: Promise.resolve(query) }, { locale: "zh-TW", orgId: "o" })}</>).replaceAll("&quot;", '"').replaceAll("&amp;", "&"), calls };
  };
  for (const [name, view] of [["ready", { state: "ready", choices: [choice] }], ["empty", { state: "ready", choices: [] }], ["forbidden", { state: "forbidden" }], ["unavailable", { state: "unavailable" }]] as const) {
    const old = await run(false, view), now = await run(true, view); assert.deepEqual(now.calls, old.calls, name);
    assert.doesNotMatch(old.out, /b4|V4/, name); assert.match(now.out, new RegExp(`data-testid="record-money-v4" data-state="${name}"`)); assert.equal((now.out.match(/<h1/g) ?? []).length, 1);
    if ("choices" in view) assert.equal(/V4(\{.*?\})<\/p>/.exec(now.out)?.[1], /V3(\{.*?\})<\/p>/.exec(old.out)?.[1], "both forms get the same");
  }
  // MGT-245-AC1: 「記錄預繳租金」 also where nobody owes anything, in both designs; without the right there is no link.
  for (const v4 of [false, true]) {
    const to = 'href="/m/payments/prepaid?from=%2Fm%2Fpayments%2Frecord%3Ffrom%3D%252Fm%252Frent"', ask = (view: object, on: boolean) => run(v4, view, { from: "/m/rent" }, undefined, on);
    for (const view of [{ state: "ready", choices: [choice] }, { state: "ready", choices: [] }]) {
      const { out } = await ask(view, true); assert.ok(out.includes(to), out); assert.match(out, />記錄預繳租金<\/a>/); assert.doesNotMatch((await ask(view, false)).out, /to-prepaid/);
    }
    assert.doesNotMatch((await ask({ state: "forbidden" }, true)).out, /to-prepaid/);
  }
  // Only a 退租結算 is still owed: ready, and the lease that was asked for is chosen, in both designs.
  const row = { leaseId: id(2), tenant: "丁", spaceLabel: "102", propertyName: "示範公寓", currency: "TWD", amountMinor: "300000", minorUnit: 2 }, none = { state: "ready", choices: [] };
  for (const v4 of [false, true]) {
    const { out } = await run(v4, none, { lease: id(2) }, { state: "ready", rows: [row] }); assert.match(out, /data-state="ready"/);
    assert.ok(out.includes(`"topups":${JSON.stringify([row])}`)); assert.ok(out.includes(`"initialLeaseId":"${id(2)}"`)); assert.doesNotMatch(out, /"unread"/);
    // The settlements can't be read: the page doesn't say that nobody owes anything, and the way to try again keeps the address.
    const lost = (await run(v4, none, { from: "/m/leases/x" }, { state: "unavailable" })).out; assert.match(lost, /data-state="unavailable"/); assert.ok(lost.includes('"unread":{"retryHref":"/m/payments/record?from=%2Fm%2Fleases%2Fx"'));
    assert.match((await run(v4, { state: "ready", choices: [choice] }, {}, { state: "unavailable" })).out, /data-state="ready"[\s\S]*"unread":/);
    for (const state of ["off", "forbidden"]) assert.match((await run(v4, none, {}, { state })).out, /data-state="empty"/);
  }
  const refused = await run(true, { state: "forbidden" }), failed = await run(true, { state: "unavailable" }, { from: "/m/leases/x?tab=money", lease: id(1) });
  assert.match(refused.out, /你沒有權限記錄收到的錢。/); assert.doesNotMatch(refused.out, /再試一次/); assert.match(refused.out, /href="\/m\/payments">.*?收款<\/a>/);
  assert.match(failed.out, /目前無法載入，請稍後再試。/); assert.match(failed.out, /href="\/m\/leases\/x\?tab=money">.*?返回<\/a>/); assert.ok(failed.out.includes(`href="/m/payments/record?lease=${id(1)}&from=%2Fm%2Fleases%2Fx%3Ftab%3Dmoney">再試一次`));
});
