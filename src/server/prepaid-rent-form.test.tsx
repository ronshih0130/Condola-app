import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { paidThrough, prepaidCopy } from "../i18n/lanes/brand-v3-prepaid-rent";
import { Mgt180BillsCard } from "../components/v3/m/leases/mgt180-view";
import { LeaseBillsV4 } from "../components/v4/lease";
import { TenantHomeV3, tenantHomeSentence } from "../components/v3/tenant/home";
import { TenantPayV3 } from "../components/v3/tenant/pay";
import { tenantHomeView } from "./b090-tenant-home";
import { tenantHomeFacts, withPaidAhead } from "./b090-tenant-home-rules";
import { tenantPayView } from "./b090-tenant-pay";
import { appReact, launchMountedBrowser, mountedBrowserAvailable } from "./mounted-browser";
import { prepaidBackHref, prepaidHref } from "./prepaid-rent-access";
import type { TenantPaymentHistory } from "./tenant-payment-history";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
// MGT-245, made-up data only. Both designs are one form; both are driven through the same steps and must send the same.
const entry = `import React, { useState } from "react"; import { createRoot } from "react-dom/client"; import { PrepaidRent } from "./src/components/prepaid-rent";
  const q = new URLSearchParams(location.search); let n = 0; crypto.randomUUID = () => "request-" + ++n; window.calls = []; window.answers = []; window.fetch = async () => ({ ok: true, json: async () => ({ late: null }) });
  window.server = (name, input) => { window.calls.push({ name, input }); const answer = window.answers.shift(); return answer === "lost" ? Promise.reject(Error("offline")) : Promise.resolve(answer); };
  const leases = [{ leaseId: "a", tenant: "甲", spaceLabel: "101", propertyName: "示範公寓" }, { leaseId: "b", tenant: "乙", spaceLabel: "102", propertyName: "示範公寓" },
    { leaseId: "none", tenant: "", spaceLabel: "103", propertyName: "示範公寓" }, { leaseId: "long", tenant: "名字很長的示範租客甲、名字很長的示範租客乙", spaceLabel: "十二樓之三靠後陽台的雅房", propertyName: "名稱特別長的示範社區第二期公寓大樓" }];
  const months = ["2027-01", "2027-02", "2027-03"].map((month, i) => ({ month, dueDate: month + "-05", totalMinor: "1000000", dueMinor: String(200000 + 1000000 * (i + 1)), shown: "shown-" + (i + 1) }));
  const form = { state: "ready", leaseId: "a", currency: "TWD", today: "2027-01-03", endDate: "2027-04-20", latest: "2027-03", blocked: null, voided: ["2026-10", "2026-11"], open: [{ month: "2026-12", balanceMinor: "200000" }], months, electricity: true };
  function App() { const [read, setRead] = useState(form), [leaseId, setLease] = useState("a"); window.show = (next, id = "a") => { setLease(id); setRead(next && { ...form, ...next }); };
    return <div className="b4"><div className="b4-region"><section className="b4-record"><PrepaidRent locale={q.get("l") ?? "zh-TW"} v4={q.has("v4")} leases={leases} read={read} leaseId={leaseId} cancelHref="/m/rent" from="/m/payments/prepaid?from=x" panel /></section></div></div>; }
  createRoot(document.getElementById("root")).render(<App />);`;
type W = { calls: { name: string; input: Record<string, unknown> }[]; answers: unknown[]; went?: string; refreshed?: number; show: (next: object | null, id?: string) => void };

test("both designs, the same steps: rows, refusals, the question, the confirmation and a lost answer", { timeout: 240_000 }, async t => {
  if (!await mountedBrowserAvailable()) return t.skip("no browser");
  const { build } = await import("esbuild");
  const js = (await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" }, logLevel: "silent",
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "nav", namespace: "stub" })); b.onResolve({ filter: /prepaid-rent-actions$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onResolve({ filter: /recording-question-actions$|j32-full-bill-actions$/ }, () => ({ path: "none", namespace: "stub" })); b.onResolve({ filter: /components\/link$/ }, () => ({ path: "link", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ resolveDir: process.cwd(), contents: args.path === "nav" ? "export const useRouter = () => ({ push: to => { window.went = to; }, refresh: () => { window.refreshed = (window.refreshed ?? 0) + 1; } }); export const unstable_rethrow = () => {};"
        : args.path === "link" ? "export default 'a';" : args.path === "none" ? "export const recordingQuestionAction = 0, sameAsRecordedAction = 0, generateFullBillsAction = 0;"
        : 'export const checkPrepaidAction = i => window.server("check", i), savePrepaidAction = i => window.server("save", i), samePrepaidAction = i => window.server("same", i);' }));
    } }] })).outputFiles[0].text;
  const css = ["v4/tokens", "v4/components", "v4/shell", "v3/record-money"].map(name => readFileSync(`public/brand/${name}.css`, "utf8")).join("\n");
  const browser = await launchMountedBrowser(); t.after(() => browser.close());
  const open = async (query: string) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    await page.route("**/*", route => { const { pathname } = new URL(route.request().url());
      return route.fulfill(pathname === "/" ? { contentType: "text/html", body: `<html data-brand="v2" data-brand-v3 ${query.includes("v4") ? "data-brand-v4" : ""}><style>${css}</style><body><div id="root"></div><script src="/app.js"></script></body></html>` }
        : pathname === "/app.js" ? { contentType: "text/javascript; charset=utf-8", body: js } : { contentType: "text/css", body: pathname.startsWith("/brand/v3/") ? readFileSync(`public${pathname}`, "utf8") : "" }); });
    await page.goto(`http://127.0.0.1/?${query}`); await page.getByTestId("prepaid-form").waitFor(); return page;
  };
  const drive = async (v4: boolean) => {
    const page = await open(v4 ? "v4" : ""), answers = (...list: unknown[]) => page.evaluate(next => { (window as unknown as W).answers = next; }, list);
    const show = (next: object | null, id?: string) => page.evaluate(([a, b]) => (window as unknown as W).show(a as object | null, b as string | undefined), [next, id] as const);
    const until = page.getByLabel("繳到哪個月（必填）"), amount = page.getByLabel("金額（必填）"), date = page.getByLabel("收到日期（必填）"), last5 = page.getByLabel("帳號末五碼"), next = page.getByRole("button", { name: "下一步" }), confirm = page.getByRole("button", { name: "產生帳單並記錄" });
    const wide = async (name: string) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, name), dialog = page.getByRole("dialog");
    assert.deepEqual(await until.locator("option").allTextContents(), ["請選擇", "2027 年 1 月", "2027 年 2 月", "2027 年 3 月"]);
    assert.equal(await page.getByTestId("prepaid-latest").innerText(), "租約到 2027/4/20 為止，最多可選到 2027 年 3 月。"); assert.equal(await page.getByTestId("prepaid-rows").count(), 0); assert.equal(await date.inputValue(), "2027-01-03");
    await until.selectOption("2027-02");
    assert.equal(await page.getByTestId("prepaid-voided").innerText(), "2026 年 10 月、2026 年 11 月的帳單已作廢，不包含在內。");
    assert.deepEqual((await page.locator("[data-row]").allInnerTexts()).map(row => row.replace(/\s+/g, " ")), ["2026 年 12 月帳單 還差 NT$2,000", "2027 年 1 月帳單 將產生 NT$10,000", "2027 年 2 月帳單 將產生 NT$10,000", "合計 NT$22,000"]);
    await amount.fill("30000"); await last5.fill("12345"); await wide("form");
    // Every refusal says its sentence, keeps what was typed, and the corrected try is a new request.
    for (const [answer, line, field] of [[{ ok: false, error: "high" }, "金額超過到 2027 年 2 月為止的 NT$22,000。請確認金額，或選擇較晚的月份。", amount], [{ ok: false, error: "low" }, "此金額不夠繳到所選的月份。請確認金額，或選擇較早的月份。", amount],
      [{ ok: false, error: "flow", key: "errors.paidFuture" }, "收到日期不能晚於今天。請確認日期。", date], [{ ok: false, error: "failed" }, "未產生帳單，也未記錄此筆款項。請再試一次。", null]] as const) {
      await answers(answer); await next.click(); await page.getByText(line).waitFor(); assert.equal(await page.getByRole("alert").count(), 1); assert.equal(await amount.inputValue(), "30000");
      assert.equal(await page.locator("[aria-invalid]").count(), field ? 1 : 0); if (field) assert.equal(await field.getAttribute("aria-invalid"), "true");
    }
    // Cents never leave the page: the sentence stands under the field, not in the browser's own words.
    const before = await page.evaluate(() => (window as unknown as W).calls.length);
    await amount.fill("21999.5"); await next.click(); await page.getByText("請輸入整數金額。").waitFor(); assert.equal(await amount.getAttribute("aria-invalid"), "true");
    assert.equal(await page.evaluate(() => (window as unknown as W).calls.length), before); await amount.fill("30000");
    await answers({ ok: false, error: "changed" }); await next.click(); await page.getByText("帳單內容已更新。請核對後，再按「下一步」。").waitFor(); assert.equal(await page.evaluate(() => document.activeElement?.textContent), "帳單內容已更新。請核對後，再按「下一步」。"); assert.deepEqual([await until.inputValue(), await amount.inputValue(), await last5.inputValue()], ["2027-02", "30000", "12345"]);
    // It stands directly above the bills it speaks of, and they are in view with it.
    assert.equal(await page.getByTestId("prepaid-changed").evaluate(el => el.nextElementSibling?.getAttribute("data-testid")), "prepaid-rows"); assert.equal(await page.getByRole("alert").count(), 1);
    for (const at of [await page.getByTestId("prepaid-changed").boundingBox(), await page.locator('[data-row="total"]').boundingBox()]) assert.ok(at && at.y >= 0 && at.y + at.height <= 800, JSON.stringify(at)); assert.equal(await page.evaluate(() => (window as unknown as W).refreshed), 1);
    // The question; another amount takes it away. 「是另一筆」 goes on with what was seen.
    const question = { of: { leaseId: "a", amountMajor: 21000, paidOn: "2027-01-03" }, shown: "q", ask: "QUESTION", typed: "TYPED", rows: [{ id: "p", report: false, text: "ROW" }] };
    await amount.fill("21000"); await answers({ ok: false, error: "question", question }); await next.click(); await page.getByText("QUESTION").waitFor(); assert.equal(await next.count(), 0);
    await amount.fill("20000"); assert.equal(await page.getByText("QUESTION").count(), 0); await amount.fill("21000"); await page.getByTestId("recorded-other").click();
    await answers({ ok: true, step: "check", bills: 2, rests: [{ month: "2027-02", restMinor: "100000" }] }); await next.click(); await dialog.waitFor(); const said = await dialog.innerText();
    for (const line of ["記錄預繳租金？", "將為甲（示範公寓 101）產生 2 份帳單，最後一份是 2027 年 2 月，並記錄收到 NT$21,000。收到日期：2027/1/3。", "2027 年 2 月帳單還差 NT$1,000。", "記錄後，這些帳單無法作廢。租客提前搬離、需要退還租金時，請聯絡租多啦。", "尚未列入帳單的電費，會在登記後列入 2027 年 3 月或之後的帳單。租客搬離時，請在退租結算處理。"]) assert.ok(said.includes(line), line);
    // AC10: on a phone both buttons stand in view as the sheet opens.
    for (const button of await dialog.getByRole("button").all()) { const at = await button.boundingBox(); assert.ok(at && at.y >= 0 && at.y + at.height <= 800, JSON.stringify(at)); }
    await wide("confirmation"); await dialog.getByRole("button", { name: "取消" }).click(); await dialog.waitFor({ state: "detached" }); assert.equal(await amount.inputValue(), "21000");
    await answers({ ok: true, step: "check", bills: 2, rests: [] }); await next.click(); await dialog.waitFor(); assert.equal(await page.getByTestId("prepaid-rest").count(), 0);
    // No answer: nobody knows, so nothing can be left or changed, and the same request is sent again until something proves it.
    const retry = page.getByRole("button", { name: "再試一次" });
    await answers("lost"); await confirm.click(); await page.getByText("無法確認是否已完成。請按「再試一次」，不會重複記錄。").waitFor(); assert.equal(await dialog.getByRole("button", { name: "取消" }).isDisabled(), true);
    await page.keyboard.press("Escape"); assert.equal(await dialog.count(), 1);
    for (const answer of [{ ok: false, error: "unknown" }, { ok: false, error: "failed" }]) { await answers(answer); await retry.click(); await page.waitForFunction(() => !(window as unknown as W).answers.length); await page.getByText("無法確認是否已完成。").waitFor(); }
    await answers({ ok: true, step: "saved", bills: 2, paymentId: "p", reportMonth: "2027-02", reportStart: null }); await retry.click();
    assert.equal(await page.getByTestId("prepaid-done").innerText(), "已產生 2 份帳單，並記錄收到 NT$21,000。"); assert.match(await page.getByTestId("payment-month-saved").innerText(), /計入 2 月的報表/);
    assert.equal(await page.getByRole("link", { name: "返回" }).getAttribute("href"), "/m/rent"); await wide("done");

    // Why nothing can be made: in place of the form, the list stays, except for rent that goes to the owner.
    for (const [no, line, link] of [[{ why: "moveOut" }, "此份租約已登記搬離日或收到退租通知，無法預先產生帳單。", null], [{ why: "report", paymentId: "r" }, "此份租約有待確認的回報，請先處理。", "/m/payments?tab=yours&confirm=r"],
      [{ why: "between", month: "2026-11" }, "2026 年 11 月沒有帳單，請先處理該月份，再記錄預繳租金。", null], [{ why: "noMonth", endDate: "2027-01-20" }, "此份租約到 2027/1/20 為止，沒有可以預繳的完整月份。租客續住時，請先更新租約。", "/m/leases/b"],
      [{ why: "month", month: "2027-01", reason: "voided_month" }, "2027 年 1 月帳單目前無法產生。本月帳單已作廢或轉呆帳，此次不會重新產生。", null], [{ why: "month", month: "2027-01", reason: "check_deposit", item: { type: "deposit_pending" } }, "2027 年 1 月帳單目前無法產生。押金待確認。", null],
      [{ why: "month", month: "2027-01", reason: "check_other", item: { type: "other_pending", label: "停車費" } }, "2027 年 1 月帳單目前無法產生。停車費金額待確認。", null],
      [{ why: "credit", amountMinor: "80000", currency: "TWD" }, "此份租約有 NT$800 的抵扣尚未使用，無法在此記錄預繳租金。請聯絡租多啦。", null],
      [{ why: "month", month: "2027-01", reason: "check_electricity", item: { type: "electricity_pending" } }, "2027 年 1 月帳單目前無法產生。電費資料已更改，待確認。", null], [{ why: "month", month: "2027-01", reason: "check_other", item: { type: "other_pending", label: null } }, "2027 年 1 月帳單目前無法產生。其他費用金額待確認。", null],
      [{ why: "owner" }, "此頁只用於匯給公司的租金。此份租約的租金直接匯給屋主，請在每個月的帳單產生後，再到「記錄收到的錢」記錄該月租金。", null]] as const) {
      await show({ state: "no", leaseId: "b", ...no }, "b"); const box = page.getByTestId("prepaid-not"); await page.getByText(line, { exact: true }).waitFor(); assert.equal(await box.getAttribute("data-why"), no.why);
      assert.deepEqual([await box.getByRole("link").count(), await amount.count(), await next.count(), await page.getByLabel("租客").count()], [link ? 1 : 0, 0, 0, no.why === "owner" ? 0 : 1], no.why); if (link) assert.equal(await box.getByRole("link").getAttribute("href"), link); await wide(no.why);
    }
    await show({ latest: null, blocked: { month: "2027-04", reason: "voided_month" } }); assert.match(await page.getByTestId("prepaid-blocked").innerText(), /^2027 年 4 月帳單目前無法產生。/); assert.equal(await amount.inputValue(), "", "nothing typed is kept from another lease");
    await page.getByLabel("租客").selectOption("b"); assert.equal(await page.evaluate(() => (window as unknown as W).went), "/m/payments/prepaid?from=x&lease=b");
    await until.selectOption("2027-01"); await amount.fill("12000"); await page.getByLabel("方式").selectOption("cash"); assert.equal(await last5.count(), 0);
    await answers({ ok: false, error: "question", question: { ...question, shown: "q2" } }, { ok: true, step: "same" }); await next.click(); await page.getByTestId("recorded-same").click(); await page.getByText("此筆款項已經記錄過，未重複記錄。").waitFor();
    const calls = await page.evaluate(() => (window as unknown as W).calls); await page.close(); return calls;
  };
  const old = await drive(false), now = await drive(true); assert.deepEqual(now, old);
  const saves = now.filter(call => call.name === "save").map(call => call.input), checks = now.filter(call => call.name === "check").map(call => call.input);
  assert.equal(saves.length, 4); for (const again of saves.slice(1)) assert.deepEqual(again, saves[0], "always the same request"); assert.deepEqual(saves[0], checks[7]);
  assert.deepEqual(saves[0], { leaseId: "a", until: "2027-02", amountMajor: 21000, paidOn: "2027-01-03", method: "bank_transfer", last5: "12345", reference: "", requestId: saves[0].requestId, shown: "shown-2", recordedShown: "q" });
  assert.equal(new Set(checks.slice(0, 6).map(input => input.requestId)).size, 6); assert.deepEqual([checks[8].last5, checks[8].method, now.at(-1)?.name, now.at(-1)?.input.recordedShown], ["", "cash", "same", "q2"]);

  // English: the same page with the story's sentences.
  const page = await open("v4&l=en"); await page.getByLabel("Paid up to (required)").selectOption("2027-01"); assert.equal(await page.getByTestId("prepaid-voided").innerText(), "The October 2026, November 2026 bill was voided and isn't included.");
  assert.doesNotMatch((await page.locator(".b4-record").innerText()).replace(/甲|乙|示範公寓/g, "").replace(/名字很長的示範租客、名字很長的示範租客・.*/, ""), /[\u4e00-\u9fff]/); await page.close();
  // The confirmation names whose bills they are, as chosen now, and the last month. A long name wraps, and both buttons stay in view.
  const long = "名字很長的示範租客甲、名字很長的示範租客乙（名稱特別長的示範社區第二期公寓大樓 十二樓之三靠後陽台的雅房）";
  for (const [query, id, month, bills, line] of [
    ["v4", "b", "2027-01", 1, "將為乙（示範公寓 102）產生 2027 年 1 月帳單，並記錄收到 NT$12,000。收到日期：2027/1/3。"], ["", "none", "2027-01", 1, "將為示範公寓 103產生 2027 年 1 月帳單，並記錄收到 NT$12,000。收到日期：2027/1/3。"],
    ["v4", "long", "2027-03", 3, `將為${long}產生 3 份帳單，最後一份是 2027 年 3 月，並記錄收到 NT$12,000。收到日期：2027/1/3。`], ["", "long", "2027-03", 3, `將為${long}產生 3 份帳單，最後一份是 2027 年 3 月，並記錄收到 NT$12,000。收到日期：2027/1/3。`],
    ["v4&l=en", "b", "2027-01", 1, "The January 2027 bill will be created for 乙 (示範公寓 102), and a payment of NT$12,000 will be recorded. Date received: 2027/1/3."],
    ["v4&l=en", "none", "2027-03", 3, "3 bills will be created for 示範公寓 103, the last one for March 2027, and a payment of NT$12,000 will be recorded. Date received: 2027/1/3."]] as const) {
    const en = query.includes("en"), form = await open(query), dialog = form.getByRole("dialog");
    await form.evaluate(([of, n]) => { const w = window as unknown as W; w.show({}, of); w.answers = [{ ok: true, step: "check", bills: n, rests: [] }]; }, [id, bills] as const);
    await form.getByLabel(en ? "Paid up to (required)" : "繳到哪個月（必填）").selectOption(month); await form.getByLabel(en ? "Amount (required)" : "金額（必填）").fill("12000"); await form.getByLabel(en ? "Last five digits" : "帳號末五碼").fill("12345");
    await form.getByRole("button", { name: en ? "Next" : "下一步", exact: true }).click(); await dialog.waitFor(); assert.ok((await dialog.innerText()).includes(line), await dialog.innerText());
    assert.equal(await form.evaluate(() => document.documentElement.scrollWidth), 390, line);
    for (const button of await dialog.getByRole("button").all()) { const at = await button.boundingBox(); assert.ok(at && at.x >= 0 && at.x + at.width <= 390 && at.y >= 0 && at.y + at.height <= 800, JSON.stringify(at)); }
    await form.close();
  }
});

test("the words: every sentence has both languages, with the same places to fill in", () => {
  const zh = prepaidCopy("zh-TW"), en = prepaidCopy("en"), places = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const key of Object.keys(zh) as (keyof typeof zh)[]) assert.deepEqual(places(en[key]), places(zh[key]), key);
});

test("AC11: only a month later than the next one names its year, in both designs' sentence", () => {
  const paid = (month: string, today: string) => tenantHomeSentence(withPaidAhead({ kind: "paid", month }, today), "TWD", "zh-TW", "陳", "公司");
  assert.equal(paid("2027-06", "2027-01-03"), "帳單已繳清至 2027 年 6 月。"); assert.equal(paid("2027-02", "2027-01-03"), "2 月已繳清。"); assert.equal(paid("2027-01", "2026-12-28"), "1 月已繳清。");
  assert.equal(paid("2027-12", "2026-12-28"), "帳單已繳清至 2027 年 12 月。"); assert.equal(paid("2027-02", "2026-12-28"), "帳單已繳清至 2027 年 2 月。"); assert.equal(paid("2026-12", "2026-12-28"), "12 月已繳清。");
  assert.equal(paidThrough("en", "2027-06"), "Your bills are paid through June 2027.");
  const due = { kind: "due", month: "2027-06", amountMinor: 1, dueOn: "2027-06-05" } as const; assert.equal(withPaidAhead(due, "2027-01-03"), due);
});

test("AC11: the tenant's first page and 「繳款」 say the same about a month paid ahead", async () => {
  const session = { kind: "tenant", locale: "zh-TW" } as Session, common = { locale: "zh-TW" as const, company: "A" };
  for (const [month, words] of [["2027-06", "帳單已繳清至 2027 年 6 月。"], ["2027-02", "2 月已繳清。"]]) {
    const today = "2027-01-03", bill = { state: "paid", currency: "TWD", paidMinor: 1_000_000, balanceMinor: 0, overdue: false } as const;
    const facts = tenantHomeFacts([{ status: "paid", balance: 0, dueOn: `${month}-05`, periodStart: `${month}-01` }], today, 0);
    const read = async () => ({ state: "ready" as const, bill, facts, redo: false, pay: { today, lastLast5: null, months: [], olderMonths: false, ownPending: [], billMonths: [] } });
    const history = async (): Promise<TenantPaymentHistory> => ({ state: "ready", lease: { id: "l", status: "active", currency: "TWD", canReport: true, legacyPayeeVisible: false },
      bill: { ...bill, pending: false, lines: [] }, monthlyDue: [], reports: [], nextCursor: null, turn: { waiting: null, reReport: false } });
    const deps = { read, history, repairs: async () => [], switches: async () => ({ edit: false, ownerConfirms: false }) };
    const home = await tenantHomeView(session, "l", { ...deps, today: () => today }), pay = await tenantPayView(session, "l", deps);
    assert.ok(home.state === "ready" && pay.state === "ready"); assert.deepEqual(pay.pay.headline, home.headline);
    for (const html of [renderToStaticMarkup(<TenantHomeV3 {...common} view={home} name="T" />), renderToStaticMarkup(<TenantPayV3 {...common} view={pay} place="B" brand="C" />)]) assert.ok(html.includes(words), html);
  }
});

test("the way back: only inside the manager's pages, and to 「記錄收到的錢」, never to the page itself", () => {
  assert.equal(prepaidBackHref("/m/payments/record?from=%2Fm%2Frent"), "/m/payments/record?from=%2Fm%2Frent"); assert.equal(prepaidBackHref("/m/leases/x?tab=pay"), "/m/leases/x?tab=pay");
  for (const bad of ["https://example.com", "//example.com", "/m/payments/prepaid?lease=x", "/m\\x", "/m/payments/record?x=\\y", undefined, ["a"]]) assert.equal(prepaidBackHref(bad), "/m/payments", String(bad));
  assert.equal(prepaidHref({ lease: "l", from: "/m/leases/l?tab=pay" }), "/m/payments/prepaid?lease=l&from=%2Fm%2Fleases%2Fl%3Ftab%3Dpay");
});

test("the lease's 「繳款」: the link where it leads somewhere, also without a bill", () => {
  for (const Card of [Mgt180BillsCard, LeaseBillsV4]) {
    const html = (prepaid?: string | null) => renderToStaticMarkup(<Card id="l" bills={[]} payRecord signingComplete signingLink={false} prepaid={prepaid} />);
    assert.match(html("/m/payments/prepaid?lease=l"), /href="\/m\/payments\/prepaid\?lease=l"[^>]*>記錄預繳租金<\/a>/); assert.doesNotMatch(html(null), /prepaid/); assert.doesNotMatch(html(), /prepaid/);
  }
});

test("the page: every state in both designs; without the right it leaves, and a failed read can be tried again", async () => {
  const file = "src/app/m/payments/prepaid/page.tsx", real = createRequire(`${process.cwd()}/${file}`), lease = "00000000-0000-4000-8000-000000000001";
  const source = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const run = async (v4: boolean, list: object, read: object, query: object = { lease, from: "/m/rent" }) => {
    const reads: string[] = [], at = (name: string) => real("../../../../" + name);
    const stubs: Record<string, unknown> = { "next/navigation": { redirect: (to: string) => { throw Error("to " + to); } }, "@/components/prepaid-rent": { PrepaidRent: (props: object) => <p>{"FORM" + JSON.stringify(props)}</p> }, "@/components/v4/record-money": at("components/v4/record-money"),
      "@/i18n/lanes/brand-v3": at("i18n/lanes/brand-v3"), "@/i18n/lanes/brand-v3-prepaid-rent": at("i18n/lanes/brand-v3-prepaid-rent"), "@/server/brand-v4": { pageBrandV4: async () => v4 }, "@/server/page-flag-gate": { withPageFlagGate: (_: object, page: unknown) => page },
      "@/server/payment-panel-links": { reportPanelOn: async () => true }, "@/server/prepaid-rent": { prepaidLeases: async () => list, readPrepaid: async (_: object, id: string) => { reads.push(id); return read; } },
      "@/server/prepaid-rent-access": { prepaidBackHref, prepaidHref }, "@/server/repair-rules": { isUuid: (value: string) => /^[0-9a-f-]{36}$/i.test(value) } };
    const compiled = { exports: {} as { default: (props: object, session: object) => Promise<React.ReactNode> } };
    new Function("require", "exports", "module", "React", source)((name: string) => name === "react" ? React : stubs[name] ?? assert.fail(name), compiled.exports, compiled, React);
    return { out: renderToStaticMarkup(<>{await compiled.exports.default({ searchParams: Promise.resolve(query) }, { locale: "zh-TW", orgId: "o" })}</>).replaceAll("&quot;", '"').replaceAll("&amp;", "&"), reads };
  };
  const list = { state: "ready", leases: [] }, back = "%2Fm%2Frent";
  for (const v4 of [false, true]) {
    const frame = (state: string) => `data-testid="prepaid-v${v4 ? 4 : 3}" data-state="${state}"`;
    for (const [read, state] of [[{ state: "ready" }, "ready"], [{ state: "no", why: "owner" }, "owner"]] as const) {
      const { out } = await run(v4, list, read); assert.ok(out.includes(frame(state)), out); assert.ok(out.includes("記錄預繳租金") && out.includes(prepaidCopy("zh-TW").lead)); assert.ok(out.includes('"cancelHref":"/m/rent"') && out.includes(`"from":"/m/payments/prepaid?from=${back}"`));
    }
    for (const query of [{}, { lease: "x" }, { lease: [lease] }]) { const { out, reads } = await run(v4, list, {}, query); assert.ok(out.includes(frame("choose"))); assert.deepEqual(reads, [], "no lease is planned before one is chosen"); }
    for (const [a, b] of [[{ state: "unavailable" }, { state: "ready" }], [list, { state: "unavailable" }]]) {
      const { out } = await run(v4, a, b); assert.ok(out.includes(frame("unavailable")) && !out.includes("FORM")); assert.ok(out.includes(`href="/m/payments/prepaid?lease=${lease}&from=${back}"`));
    }
    for (const [a, b] of [[{ state: "forbidden" }, { state: "ready" }], [list, { state: "forbidden" }]]) await assert.rejects(run(v4, a, b), /to \/m\/noperm\?need=stmt\.generate/);
  }
});
