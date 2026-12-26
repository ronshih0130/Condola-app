// Brand 4.0 支出: the list and one expense. Rows, rules and forms are 3.0's; what may be done is the same, 修改 and 作廢 only open first. Synthetic data only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { EMPTY_ACTIONS } from "../lib/empty-cta";
import { ExpensesV4, ExpenseV4 } from "../components/v4/expenses";
import { monthCloseCopy } from "../i18n/lanes/brand-v3-close";
import { brandV4ExpensesCopy } from "../i18n/lanes/brand-v4-expenses";
import { can } from "./perms";
import { correctionText } from "./expense-correction-view";
import type { ExpenseDetail } from "./expenses";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, count = (text: string, part: string) => text.split(part).length - 1;
const session = { kind: "staff", role: "admin", orgId: id(1), liveOrgId: id(1), userId: id(2), sessionId: id(3), name: "測試", email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null } as Session;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={{ push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never}>{node}</AppRouterContext.Provider>);
const row = (more: Partial<ExpenseDetail> = {}): ExpenseDetail => ({ id: id(10), property_id: id(4), property_name: "測試套房", unit_id: id(5), unit_label: "408", category: "repair", description: "更換水龍頭", currency: "TWD", amount_minor: "120000", incurred_on: "2026-12-20",
  status: "draft", bill_to: "owner", vendor_name: "示範水電行", receipt_name: null, ticket_id: id(6), ticket_number: "1036", included: false, repair_payer: "owner", repair_cost: "120000", on_issued: false, month_closed: false, ...more });
const posted = row({ id: id(11), description: "", category: "cleaning", unit_label: null, status: "posted", included: true, ticket_id: null, ticket_number: null, vendor_name: null, incurred_on: "2025-11-30", amount_minor: "250000", repair_payer: null, repair_cost: null });
const list = (more: Partial<React.ComponentProps<typeof ExpensesV4>> = {}) => html(<ExpensesV4 session={session} rows={[row(), posted]} choices={{ properties: [{ id: id(4), name: "測試套房" }], units: [{ id: id(5), label: "408", property_name: "測試套房" }] }} filter={{}} panel={false}
  newHref="/m/expenses/new" left={null} said={() => null} reported={() => false} action={() => "編輯"} today="2026-12-22" {...more} />);
const phone = (text: string) => text.slice(text.indexOf("b4-exp-months"));

test("the list: what is not confirmed, then what was bought by month; an amount that doesn't count says so", () => {
  const text = list(), small = phone(text);
  assert.match(text, /<h1[^>]*>1 筆支出尚未確認<\/h1>/); assert.match(small, /12 月<\/h2>.*更換水龍頭.*測試套房，408.*12\/20，.*草稿.*不計入屋主報表.*NT\$1,200/);
  assert.match(small, /2025 年 11 月<\/h2>.*<b>清潔<\/b>.*2025\/11\/30/); assert.equal(count(small, ">計入屋主報表"), 0, "only what doesn't count says so"); assert.equal(count(small, "不計入屋主報表"), 1);
  assert.match(text, /修繕 #1036/); assert.match(list({ rows: [posted] }), /<h1[^>]*>支出紀錄<\/h1>/);
  assert.match(list({ said: () => "已更正為 NT$600" }), /已更正為 NT\$600/);
});
test("the filter: closed on the phone, says what is shown, keeps the choice and can be cleared", () => {
  assert.doesNotMatch(list(), /<dialog/); assert.match(list(), /href="\/m\/expenses\?filter=1"/);
  const filter = { property: id(4), status: "draft" }, some = list({ filter, panel: true });
  assert.match(some, /測試套房，草稿/); assert.match(some, /href="\/m\/expenses"[^>]*>清除篩選/); assert.match(some, /<dialog/); assert.equal(count(some, `<option value="${id(4)}" selected="">`), 2);
  const none = list({ filter, rows: [] }); assert.match(none, /找不到符合的結果/); assert.doesNotMatch(none, /這段期間沒有支出/);
  // A company without a property needs one before its first expense; whoever may do nothing is told who can.
  const first = list({ rows: [], empty: { primary: EMPTY_ACTIONS.property, links: [EMPTY_ACTIONS.expense], showAdminHint: false } });
  assert.match(first, /<a[^>]*b4-btn pri[^>]*href="\/m\/properties\/new"|<a[^>]*href="\/m\/properties\/new"[^>]*b4-btn pri/); assert.equal(first.match(/b4-btn pri/g)?.length, 1);
  assert.doesNotMatch(list({ rows: [], empty: { primary: null, links: [], showAdminHint: true } }), /b4-btn pri/);
  const empty = list({ rows: [] }); assert.match(empty, /這段期間沒有支出/); assert.doesNotMatch(empty, /找不到|清除篩選/);
});

const one = (more: Partial<ExpenseDetail> = {}, props: Partial<React.ComponentProps<typeof ExpenseV4>> = {}) => { const item = row(more); return html(<ExpenseV4 session={session} row={item} view={null} left={null}
  said={correctionText({ amount: item.amount_minor, owner: item.bill_to === "owner", bill: false, currency: "TWD" }, undefined, "zh-TW")} reportedHeld={false} ownerBears changes={[]} reported={false} canApprove={item.status === "draft" && !item.month_closed}
  payer={item.repair_payer ?? "owner"} differs={null} errorSays={null} notices={[]} form={<b>編輯表單</b>} {...props} />); };
test("a draft: amount, who pays and its repair, then one solid button", () => {
  const text = one(); assert.match(text, /<h1[^>]*>更換水龍頭<\/h1>.*NT\$1,200/); assert.match(text, /費用負擔<\/dt><dd><span[^>]*>屋主/); assert.match(text, /\/m\/tickets\/[^"]+"[^>]*>修繕 #1036/);
  assert.match(text, /name="seenPayer" value="owner"/); assert.equal(count(text, "b4-btn pri"), 1); assert.match(text, /b4-btn pri[^>]*data-testid="expense-approve"/); assert.doesNotMatch(text, /編輯表單|作廢原因/);
  assert.match(one({}, { view: "edit" }), /修改支出.*編輯表單/); assert.match(one({}, { view: "void" }), /<dialog.*作廢原因.*required=""/);
});
test("who pays isn't decided, or the repair says another amount: the way there comes first", () => {
  const open = one({ repair_payer: "undecided" }); assert.match(open, /尚未決定這筆修繕費用由誰負擔/); assert.doesNotMatch(open, /expense-approve"/); assert.match(open, /b4-btn" href="\/m\/tickets\//);
  const other = one({}, { differs: "150000" }); assert.match(other, /這筆草稿是 NT\$1,200，報修儲存的實際費用是 NT\$1,500/); assert.match(other, /b4-btn pri wide"[^>]*data-testid="expense-edit"[^>]*>[^<]*<\/a><div class="b4-row"><form/); assert.match(other, /b4-lk" type="submit" data-testid="expense-approve"/);
  assert.match(one({ repair_payer: "split" }), /name="ownerPart"/);
});
test("closed, voided, on an issued report: only what the 3.0 page allows", () => {
  for (const more of [{ month_closed: true }, { status: "void" }]) for (const view of [null, "edit", "void"] as const) { const text = one(more, { view, canApprove: false }); assert.doesNotMatch(text, /expense-approve"|expense-edit"|expense-void|編輯表單/); }
  assert.match(one({ month_closed: true, status: "posted" }), /這個月份已月結，不能再修改、核准或作廢。/); assert.doesNotMatch(one({ status: "void" }, { canApprove: false }), /已月結/);
  const issued = one({ on_issued: true, status: "posted" }, { view: "void" }); assert.match(issued, /expense-edit"/); assert.doesNotMatch(issued, /expense-void/); assert.match(one({ on_issued: true, status: "posted" }, { view: "edit" }), /目前無法作廢。請保留原本的金額/);
  assert.match(issued, /data-testid="expense-issued">[^<]*目前無法作廢/); assert.doesNotMatch(one(), /expense-issued/); assert.doesNotMatch(one({ on_issued: true, status: "posted", month_closed: true }), /expense-issued/);
  const said = { ...correctionText({ amount: "120000", owner: true, bill: false, currency: "TWD" }, { reported: ["2026-12"], older: [], steps: [], differences: [] }, "zh-TW") };
  assert.match(one({ on_issued: true, status: "posted" }, { reported: true, said }), /12 月的屋主報表.*\/correct"/);
});
test("a cost in an issued report: open money, the facts, the report and its ways on, the history; a closed month leaves only 更正", () => {
  const said = { ...correctionText({ amount: "120000", owner: true, bill: false, currency: "TWD" }, { reported: ["2026-12"], older: [], steps: [], differences: [] }, "zh-TW"),
    settle: [{ text: "待向屋主收取 NT$600", button: "記錄已收取", ask: "確認？", amount: "NT$600", ids: ["d"] }], settled: ["12/20 已收回 NT$100"], history: ["12/19 更正"] };
  const on = { on_issued: true, status: "posted" } as const, order = (text: string, ...parts: string[]) => { const at = parts.map(part => text.indexOf(part)); assert.ok(at.every(n => n >= 0), JSON.stringify(at)); assert.deepEqual(at, [...at].sort((a, b) => a - b), parts.join()); };
  const open = one(on, { reported: true, said }); order(open, 'data-testid="expense-amount"', "expense-status", "待向屋主收取", "記錄已收取", "expense-summary", "12 月的屋主報表", 'data-testid="expense-correct"', 'data-testid="expense-edit"', "12/19 更正");
  const closed = one({ ...on, month_closed: true }, { reported: true, said }); assert.match(closed, /expense-correct"/); assert.doesNotMatch(closed, /expense-edit"/);
  const looks = one(on, { reported: true, said, session: { ...session, role: "manager" } }); assert.match(looks, /待向屋主收取/); assert.equal(looks.includes("記錄已收取"), can({ ...session, role: "manager" }, "stmt.generate"));
  const older = one(on, { reported: true, said: { ...said, settle: [], older: "較早的報表。" } }); assert.match(older, /較早的報表。/); assert.doesNotMatch(older, /expense-correct"/);
});
test("the words for what isn't confirmed are those of 月結", () => {
  assert.equal(brandV4ExpensesCopy("zh-TW").waiting(3), monthCloseCopy("zh-TW").expenses.replace("{n}", "3"));
});
test("what was saved and what went wrong are both said", () => {
  // Once the repair and the draft agree, going back in the browser shows no old error: the rule of 3.0, in both looks.
  assert.equal(count(readFileSync("src/app/m/expenses/[id]/page.tsx", "utf8"), 'query.error === "errors.repairCostDiffers" ? undefined : query.error'), 2);
  assert.match(one({}, { notices: [<p key="n">已儲存這筆支出。</p>] }), /role="status"><p>已儲存這筆支出。/); assert.match(one({}, { errorSays: "請先選擇費用由誰負擔。" }), /role="alert"[^>]*><p>請先選擇費用由誰負擔。/);
});
test("without the switch the pages are today's: the 4.0 line only returns early, after the permission check", () => {
  for (const file of ["src/app/m/expenses/page.tsx", "src/app/m/expenses/[id]/page.tsx"]) { const text = readFileSync(file, "utf8"); assert.equal(count(text, "await pageBrandV4(session.orgId)) return"), 1); assert.ok(text.indexOf("requireCurrentConsent(") < text.indexOf("await pageBrandV4")); }
  const text = readFileSync("src/app/m/expenses/page.tsx", "utf8"); assert.ok(text.indexOf("if (denied) redirect") < text.indexOf("await pageBrandV4"));
});
