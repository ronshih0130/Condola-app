import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Client } from "pg";
import { makeT } from "../i18n";
import { errorText } from "../i18n/errors";
import { MonthCloseChecklist } from "../components/v3/m/month-close";
import { BANK_ADMISSION_SQL_FOR_TEST, BANK_SUMMARY_SQL_FOR_TEST } from "./b3-bank-month";
import { assertMonthCloseReadyOn, closeStatus, monthCloseError, monthCloseReadiness, type CloseChecks } from "./b3-month-close";
import type { tx } from "./db";
import { FlowError, mapDbError, sqlStateForLog } from "./errors";
import type { Session } from "./types";

const clear: CloseChecks = { bank: 0, statements: 0, changed: 0, expenses: 0, reports: 0, totals: [], closedAt: null };
const render = (changes: Partial<CloseChecks>, locale: "zh-TW" | "en" = "zh-TW") =>
  renderToStaticMarkup(createElement(MonthCloseChecklist,
    { month: "2030-11", locale, checks: { ...clear, ...changes }, action: async () => {} }));

test("MGT-26 R1-CLOSE: the selected month can be submitted only after all four checks clear", async () => {
  const page = readFileSync("src/app/m/close/page.tsx", "utf8");
  assert.ok(page.includes("<MonthCloseChecklist"), "R1-CLOSE: missing four-check gate on the month-close form");
  const source = readFileSync("src/server/domain.ts", "utf8");
  const close = source.slice(source.indexOf("export async function closeMonth(")).split("\n}")[0];
  const lock = close.indexOf("await lockOwnerTransferPeriod(client, session.orgId)");
  const gate = close.indexOf("await assertMonthCloseReadyOn(client, session, month)");
  assert.ok(lock >= 0 && lock < gate && gate < close.indexOf("INSERT INTO month_closes"),
    "R1-CLOSE: recheck the selected month under the period lock before inserting");
  const submit = (html: string) => {
    const button = html.match(/<button[^>]*data-testid="close-month-submit"[^>]*>/)?.[0];
    assert.ok(button);
    return button;
  };
  const mismatch = { currency: "TWD", billed: "10000", confirmed: "2000", open: "7999", issues: ["INV-1"] };
  const all = render({ bank: 4, statements: 3, expenses: 2, totals: [mismatch] });
  assert.match(all, /11 月月結：還有 4 件事尚未處理完。/);
  assert.match(all, /完成 11 月月結/);
  assert.match(all, /銀行明細有 4 筆待你查看/); // r16 formal tone (Ron 11/23) over the 11/13 frame wording 要你看
  assert.match(all, /3 份屋主報表尚未做/);
  assert.match(all, /2 筆支出尚未確認/);
  assert.match(all, /應繳和已確認繳款對不起來/);
  assert.match(all, /尚未解釋的差額 NT\$0\.01/);
  assert.ok(all.includes(`/m/bank?month=2030-11`) && (all.match(/>去對帳</g)?.length ?? 0) === 2, "bank and totals both offer 去對帳");
  assert.doesNotMatch(all, /查來源|<details|INV-1|\/m\/rent/);
  assert.equal(all.match(/data-passed="false"/g)?.length, 4);
  for (const path of ["bank", "statements", "expenses"]) assert.ok(all.includes(`/m/${path}?month=2030-11`));
  const stale = render({ changed: 1, statements: 0 });
  assert.match(stale, /11 月月報的期初已變動，請更正並重新交付。/);
  assert.match(submit(stale), /disabled/);
  assert.match(all, /type="hidden"[^>]*name="month" value="2030-11"/);
  for (const item of [{ bank: 23 }, { statements: 2 }, { expenses: 4 }, { totals: [mismatch] },
    { bank: null }, { statements: null }, { expenses: null }, { totals: null }, { reports: 2 }, { reports: null }]) {
    const html = render(item);
    assert.match(html, /還有 1 件事尚未處理完。/);
    assert.match(submit(html), /disabled/);
  }
  assert.match(all, /name="note"/);
  const ready = render({ totals: [{ ...mismatch, open: "8000", issues: [] }] });
  assert.match(ready, /11 月月結：所有項目皆已處理完。/);
  assert.doesNotMatch(ready, /還有 0 件事|0 份屋主報表|0 筆支出|有 0 筆/);
  for (const done of ["銀行明細都已核對", "屋主報表都已完成", "支出都已確認"]) assert.ok(ready.includes(done), done);
  assert.doesNotMatch(ready, /未啟用|去對帳|去做|去確認/, "clear rows show no status and no button");
  // CoS 12/21: the note is saved with the close (month_closes.note) and is optional.
  assert.match(ready, /<div class="close-note"><label for="close-note">備註<span>（選填）<\/span><\/label><input id="close-note" name="note"\/>/);
  // CoS 12/21: a failed read on a check row is neutral; the lock wording stays on the close-submit retry only.
  const failed = render({ bank: "retry" });
  assert.match(failed, /暫時無法讀取，請稍後再試一次。/);
  assert.doesNotMatch(failed, /目前有其他資料正在更新/);
  assert.match(ready, /應繳和已確認繳款對得起來/);
  assert.doesNotMatch(submit(ready), /disabled/);
  // Spec-Change: MGT-200-AC6 adds a fifth check, the payments tenants reported.
  assert.equal(ready.match(/data-passed="true"/g)?.length, 5);
  assert.match(submit(render({ totals: [{ ...mismatch, open: "8000" }] })), /disabled/);
  assert.match(submit(render({ totals: [
    { ...mismatch, issues: [], billed: "9007199254740993", confirmed: "9007199254740992", open: "0" },
    { ...mismatch, issues: [], currency: "USD", open: "8001" },
  ] })), /disabled/);
});

test("MGT-26 R1-CLOSE: a closed month replaces the checklist with its local close time", () => {
  const closed = { closedAt: "2025-12-01 08:09" };
  const zh = render(closed);
  assert.match(zh, /<h1>11 月已月結。<\/h1><p>11 月的金額已固定；要修改只能更正並重新交付。<\/p>/);
  assert.doesNotMatch(zh, /還有 0 件事|close-month-submit|name="note"|data-check=/);
  const en = render(closed, "en");
  assert.match(en, /2030-11 is closed\./);
});

const retry = "目前有其他資料正在更新，請稍後再試一次。";
test("MGT-26 R1-CLOSE: raw and wrapped lock/statement timeouts map to retry and retain SQLSTATE", () => {
  for (const code of ["55P03", "57014"]) {
    const pg = Object.assign(new Error("synthetic"), { code });
    for (const error of [pg, mapDbError(pg, "caller")]) {
      const result = monthCloseError(error);
      assert.ok(result instanceof FlowError);
      assert.equal(result.key, "errors.monthCloseRetry");
      assert.equal(sqlStateForLog(result), code);
    }
  }
  const duplicate = new FlowError("errors.paymentState");
  assert.equal(monthCloseError(duplicate), duplicate);
  assert.equal(errorText(makeT("zh-TW"), "errors.monthCloseRetry"), retry);
  assert.equal(errorText(makeT("en"), "errors.monthCloseRetry"),
    "Other data is being updated right now. Please try again in a moment.");
});

test("MGT-26 R1-CLOSE: both retry and stale banners retain the selected month", () => {
  assert.equal(errorText(makeT("zh-TW"), "errors.monthClosePending"), "本月尚有未完成的項目，請重新整理後確認。");
  assert.equal(errorText(makeT("en"), "errors.monthClosePending"), "This month still has open items. Refresh and check again.");
  const page = readFileSync("src/app/m/close/page.tsx", "utf8");
  assert.doesNotMatch(page, /params.error !== "errors.monthClosePending"/);
  assert.match(page, /<ErrorBanner t=\{t\} error=\{params.error\}/);
  const action = readFileSync("src/server/auth-actions.ts", "utf8").split("export async function actionCloseMonth")[1].split("\n}")[0];
  // CoS 12/21: every bounce (pending, retry, an unfinished month, any other error) keeps a validated ?month=.
  assert.match(action, /\/\^\\d\{4\}-\(0\[1-9\]\|1\[0-2\]\)\$\/\.test\(month\) \? `\/m\/close\?month=\$\{month\}` : "\/m\/close"/);
  assert.equal(action.match(/bounce\(/g)?.length, 1, "a single bounce path, so no error drops the month");
});

const org = "00000000-0000-4000-8000-000000000001";
const session: Session = {
  orgId: org, liveOrgId: org, userId: "00000000-0000-4000-8000-000000000002",
  sessionId: "00000000-0000-4000-8000-000000000003", role: "accountant", kind: "staff",
  environment: "live", locale: "en", calendar: "gregorian", leaseId: null, email: "", name: "Synthetic",
};

test("MGT-26 R1-CLOSE: the v3 lock path reports contention even if no further reads can run", async () => {
  for (const code of ["55P03", "57014"]) {
    let failed = false;
    const client = { query: async (sql: string) => {
      assert.equal(failed, false, "no additional query after a failed lock");
      if (sql.includes("current_user")) return { rows: [{ role: "authenticated" }] };
      if (sql.includes("brand_v3")) return { rows: [{ v2: true, v3: true }] };
      if (sql.includes("FOR UPDATE NOWAIT")) {
        failed = true;
        throw Object.assign(new Error("synthetic contention"), { code });
      }
      return { rowCount: 1 };
    } } as unknown as Client;
    await assert.rejects(assertMonthCloseReadyOn(client, session, "2025-11"),
      error => error instanceof FlowError && error.key === "errors.monthCloseRetry" && sqlStateForLog(error) === code);
    assert.equal(failed, true);
  }
});

function preview(feature: string, mode: "off" | "lookup-error" | "timeout") {
  const reads: string[] = [];
  const transaction: typeof tx = async (_, fn) => fn({ query: async (sql: string, args: string[]) => {
    if (/^(SET LOCAL|SAVEPOINT|RELEASE|ROLLBACK TO)/.test(sql)) return { rows: [] };
    const flag = (key: string) => {
      if (key !== feature) return true;
      if (mode === "lookup-error") throw new Error("synthetic lookup failure");
      return mode !== "off";
    };
    if (sql.includes("brand_v3")) return { rows: [{ v2: true, v3: flag("brand_v3") }] };
    if (sql.includes("public.org_members")) return { rowCount: 1 };
    if (sql.includes("month_closes")) return { rows: [{ closedAt: null, notEnded: false, earlier: null }] };
    if (sql === BANK_ADMISSION_SQL_FOR_TEST) return { rows: [{ valid_session: true, valid_scope: true, enabled: flag("bank_matching") }] };
    if (sql.includes("platform_settings")) return { rows: [{ value: { enabled: true, allowed_org_ids: [org] },
      feature_flags: { [args[1]]: flag(args[1]) } }] };
    if (sql.includes("p.source = 'tenant_portal'")) return { rows: [{ count: 0 }] };
    if (sql.includes("public.expenses")) return { rows: [{ count: 0 }] };
    if (sql.includes("public.invoices")) return { rows: [] };
    const line = sql === BANK_SUMMARY_SQL_FOR_TEST ? "bank" : "statements";
    reads.push(line);
    if (mode === "timeout" && line === (feature === "bank_matching" ? "bank" : "statements")) {
      throw Object.assign(new Error("synthetic timeout"), { code: "57014" });
    }
    return { rows: [line === "bank" ? { all: 0, review: 0, matched: 0, ignored: 0 } : { statements: 0, changed: 0 }] };
  } } as unknown as Client);
  return { reads, result: monthCloseReadiness(session, "2025-11", transaction) };
}

test("MGT-26 R1-CLOSE: failed brand lookup renders the legacy page", async () => {
  assert.equal(await preview("brand_v3", "lookup-error").result, null);
});

for (const feature of ["bank_matching", "owner_net_ledger", "monthly_report_delivery"]) {
  test(`MGT-26 R1-CLOSE: ${feature} disabled passes without a source read, unavailable blocks only its line`, async () => {
    const line = feature === "bank_matching" ? "bank" : "statements";
    const off = preview(feature, "off");
    const checks = await off.result;
    assert.ok(checks);
    assert.equal(off.reads.includes(line), false);
    assert.equal(closeStatus(checks).enabled, true);
    assert.match(render(checks), /未啟用/);
    assert.match(render(checks, "en"), /Not enabled/);
    for (const mode of ["lookup-error", "timeout"] as const) {
      const failed = preview(feature, mode);
      const result = await failed.result;
      assert.ok(result);
      assert.equal(failed.reads.includes(line), mode === "timeout");
      assert.equal(closeStatus(result).passed[line], false);
      assert.equal(closeStatus(result).pending, 1);
      assert.equal(closeStatus(result).enabled, false);
      assert.ok(render(result).includes("暫時無法讀取，請稍後再試一次。"), "CoS 12/21: neutral read-failure line");
      assert.ok(!render(result).includes(retry), "the lock wording stays on the close-submit retry only");
      assert.doesNotMatch(render(result), /未啟用/);
    }
  });
}

// Spec-Change: MGT-193-AC2 replaces 「尚未開始」: a month can be closed only after it has ended.
test("MGT-193-AC2: an unfinished month shows the button disabled with the reason", () => {
  const submit = (html: string) => html.match(/<button[^>]*data-testid="close-month-submit"[^>]*>/)?.[0] ?? "";
  const open = render({ notEnded: true });
  assert.match(open, /11 月尚未結束，月底之後才能月結。/);
  assert.match(submit(open), /disabled/);
  assert.equal(closeStatus({ ...clear, notEnded: true }).enabled, false);
  assert.match(render({ notEnded: true }, "en"), /2030-11 isn&#x27;t over yet\. You can close it after the month ends\./);
  const ended = render({ notEnded: false, earlier: null });
  assert.doesNotMatch(ended, /role="note"/);
  assert.doesNotMatch(submit(ended), /disabled/);
});

test("MGT-193-AC2: an earlier open month comes first, alone, with its link", () => {
  for (const notEnded of [false, true]) {
    const html = render({ earlier: "2030-09", notEnded });
    assert.match(html, /請先完成 9 月月結。/);
    assert.match(html, /<a href="\/m\/close\?month=2030-09">前往 9 月月結<\/a>/);
    assert.match(html, /<button[^>]*data-testid="close-month-submit"[^>]*disabled/);
    assert.equal(html.match(/role="note"/g)?.length, 1);
    assert.doesNotMatch(html, /尚未結束/);
  }
  assert.match(render({ earlier: "2029-03" }), /請先完成 2029 年 3 月月結。.*前往 2029 年 3 月月結/);
  assert.equal(closeStatus({ ...clear, earlier: "2030-09" }).enabled, false);
  assert.match(render({ earlier: "2030-09" }, "en"), /Close 2030-09 first\..*Go to 2030-09/);
});

test("R1-CLOSE (Design 12/21): a feature that is off keeps its title and shows 未啟用 in place of the button; totals never read 未啟用", () => {
  for (const [key, title] of [["bank", "銀行明細"], ["statements", "屋主報表"]] as const) {
    const html = render({ [key]: "off" });
    const line = html.match(new RegExp(`<li data-check="${key}"[^]*?</li>`))?.[0] ?? "";
    assert.match(line, new RegExp(`<strong>${title}</strong>`));
    assert.match(line, /<span class="close-status" data-status="off">未啟用<\/span>/);
    assert.doesNotMatch(line, /<p>|class="btn"/, "no reason sentence and no 去… button");
  }
  for (const totals of [[], null, [{ currency: "TWD", billed: "1", confirmed: "0", open: "0", issues: [] }]]) {
    const line = render({ bank: "off", statements: "off", totals }).match(/<li data-check="totals"[^]*?<\/li>/)?.[0] ?? "";
    assert.ok(line && !line.includes("未啟用"), "the totals row never reads 未啟用");
  }
});

test("R1-CLOSE buttons use the Brand 3.0 navy primary and kit outline, never the v2 brand blue", () => {
  const css = readFileSync("public/brand/v3/month-close.css", "utf8");
  assert.doesNotMatch(css, /--c-brand-ink/, "the v2 brand blue (#1F4FD1) must not colour v3 close buttons");
  assert.match(css, /\.v3-close \.btn\.pri \{ background: var\(--c-primary\); border-color: var\(--c-primary\); color: var\(--c-on-primary\); \}/);
  assert.match(css, /border: 1\.5px solid var\(--c-border-strong\);/);
  assert.match(css, /\.v3-close \.btn:disabled \{ opacity: \.55;/);
});

test("R1-CLOSE month switch is the /m/payments 「‹ {月} ›」 control: no native month input, arrows only for existing months", async () => {
  const { CloseMonthSwitch } = await import("../components/v3/m/month-close");
  const html = (month: string, today: string) => renderToStaticMarkup(createElement(CloseMonthSwitch, { month, today, title: "月結", locale: "zh-TW" }));
  const mid = html("2026-11", "2026-12");
  assert.doesNotMatch(mid, /type="month"/);
  assert.match(mid, /<span>11 月<\/span>/);
  assert.match(mid, /href="\/m\/close\?month=2026-10"[^>]*>‹<\/a>/);
  assert.match(mid, /href="\/m\/close\?month=2026-12"[^>]*>›<\/a>/);
  const current = html("2026-12", "2026-12");
  assert.doesNotMatch(current, /month=2027-01/, "no › into a month that has not started");
  assert.match(current, /<span class="v3-close-month-gap" aria-hidden="true"><\/span><\/nav>/, "the hidden side keeps its place");
  assert.match(html("2027-01", "2026-12"), /<span>1 月<\/span>/, "a typed future ?month= still renders its label");
});

test("R1-CLOSE (Design 12/21): a non-zero difference fully covered by open bills shows the explained line; zero shows none", () => {
  const explained = render({ totals: [{ currency: "TWD", billed: "10000", confirmed: "5000", open: "5000", issues: [] }] });
  assert.match(explained, /應繳和已確認繳款對得起來/);
  assert.match(explained, /差額 NT\$[0-9,.]+ 都有對應的未繳帳單/);
  const zero = render({ totals: [{ currency: "TWD", billed: "10000", confirmed: "10000", open: "0", issues: [] }] });
  assert.doesNotMatch(zero, /都有對應的未繳帳單|尚未解釋的差額/);
});

test("MGT-26: with bank_matching off, nothing on the page leads to the old bank import page", () => {
  const totals = [{ currency: "TWD", billed: "10000", confirmed: "0", open: "0", issues: ["INV-1"] }];
  const line = (html: string) => html.match(/<li data-check="totals"[^]*?<\/li>/)?.[0] ?? "";
  const off = render({ bank: "off", totals });
  assert.match(line(off), /應繳和已確認繳款對不起來/);
  assert.doesNotMatch(off, /\/m\/bank/);
  assert.match(line(off), /href="\/m\/payments\?month=2030-11&amp;tab=all&amp;close=2030-11"[^>]*>去對帳/, "the month's bills instead");
  for (const bank of [0, 4]) assert.match(line(render({ bank, totals })), /href="\/m\/bank\?month=2030-11">去對帳/);
});

test("MGT-193-AC2: an electricity credit is shown apart from the unpaid bills, never netted out of sight", () => {
  const total = (billed: string, confirmed: string, open: string) => ({ totals: [{ currency: "TWD", billed, confirmed, open, issues: [], credit: "20000" }] });
  const only = render(total("1020000", "1040000", "-20000"));
  assert.match(only, /應繳和已確認繳款對得起來/);
  assert.match(only, /電費更正後，租客有 NT\$200 抵扣餘額。/);
  assert.doesNotMatch(only, /都有對應的未繳帳單/, "nothing is unpaid");
  // NT$5,400 is still unpaid: the credit doesn't make it read NT$5,200.
  const both = render(total("1020000", "500000", "520000"));
  assert.match(both, /差額 NT\$5,400 都有對應的未繳帳單/);
  assert.match(both, /電費更正後，租客有 NT\$200 抵扣餘額。/);
  // Another tenant owes exactly as much: the net is zero, both still show.
  const net = render(total("1040000", "1040000", "0"));
  assert.match(net, /差額 NT\$200 都有對應的未繳帳單/);
  assert.match(net, /租客有 NT\$200 抵扣餘額/);
  assert.match(render(total("1020000", "1040000", "-20000"), "en"), /After an electricity correction, tenants have a credit of NT\$200\./);
});

test("MGT-200-AC6: reported payments nobody has answered block the close, say how many and link to them", () => {
  const line = (html: string) => html.match(/<li data-check="reports"[^]*?<\/li>/)?.[0] ?? "";
  const waiting = render({ reports: 3, reportsMonth: "2030-10" });
  assert.match(waiting, /還有 1 件事尚未處理完。/);
  assert.match(waiting, /<button[^>]*data-testid="close-month-submit"[^>]*disabled/);
  assert.match(line(waiting), /<strong>租客回報的繳款有 3 筆待你確認<\/strong><p>尚未確認的不會算進月報。未收到款項時，請選「不通過」。<\/p>/);
  // 收款 groups by the bill's month: the oldest report's month opens, and the closing month comes along for the way back.
  assert.match(line(waiting), /href="\/m\/payments\?month=2030-10&amp;tab=yours&amp;close=2030-11"[^>]*>去確認<\/a>/);
  assert.match(line(render({ reports: 1 })), /href="\/m\/payments\?month=2030-11&amp;tab=yours&amp;close=2030-11"/);
  const clean = render({});
  assert.match(line(clean), /租客回報的繳款都已處理/);
  assert.doesNotMatch(line(clean), /<p>|class="btn"/);
  assert.match(line(render({ reports: null })), /<strong>租客回報的繳款<\/strong><p role="alert">/);
  const en = line(render({ reports: 2 }, "en"));
  assert.match(en, /Tenant-reported payments to confirm · 2/);
  assert.match(en, />Review payments<\/a>/);
});
