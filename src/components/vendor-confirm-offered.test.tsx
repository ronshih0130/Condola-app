import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { makeT, type Locale } from "@/i18n";
import { bookedAs, repairCostBooking } from "@/server/repair-cost-rules";
import { reportedCostStands, type ReportedCost } from "@/server/vendor-repair-rules";

// Spec-Change: MGT-218-AC1 and AC4, a reported cost waits until it is booked, whoever pays and whatever amount is saved: "check". It was "book" only
// for 屋主 or nobody with the reported amount, "payer" or "amount" otherwise, and "done" on a repair closed with 租客, 管理公司 or 分攤.
test("a reported cost waits until it is booked: not for an expense, a cancelled repair, or one closed with 0", () => {
  const stands = (cost: string | null, over: { status?: string; hasExpense?: boolean } = {}, reported: string | null = "180000") =>
    reportedCostStands({ status: "resolved", hasExpense: false, cost, ...over }, reported);
  for (const status of ["in_progress", "resolved", "closed"]) for (const cost of ["180000", "200000", null]) assert.equal(stands(cost, { status }), "check", `${status} ${cost}`);
  // An empty amount isn't 0, and 0 still stands on the card until the repair is closed.
  assert.deepEqual([stands("0"), stands("0", { status: "closed" })], ["check", "done"]);
  assert.deepEqual([stands("180000", { hasExpense: true }), stands("180000", { status: "cancelled" }), stands(null, {}, null)], ["done", "done", "done"]);
});

test("one rule says who is booked and how much, and what the pages then say", () => {
  for (const payer of ["owner", "tenant", "manager"]) assert.deepEqual(repairCostBooking(payer, 180000, "1000"), { billTo: payer, amount: 180000 });
  assert.deepEqual([repairCostBooking("split", 180000, "1,000"), repairCostBooking("split", 180000, "1799.99")], [{ billTo: "owner", amount: 100000 }, { billTo: "owner", amount: 179999 }]);
  for (const part of ["", "0", "1800", "1801", "-5", "1e2", "abc"]) assert.throws(() => repairCostBooking("split", 180000, part), { key: "errors.ownerPart" }, part);
  for (const nobody of ["undecided", "", "someone"]) assert.throws(() => repairCostBooking(nobody, 180000, ""), { key: "errors.expensePayer" }, nobody);
  const as = (payer: string, billTo: string, amount = "180000", status = "posted") => bookedAs({ payer, cost: "180000" }, { status, billTo, amount });
  assert.deepEqual([as("owner", "owner"), as("tenant", "tenant"), as("manager", "manager"), as("split", "owner", "100000")], ["owner", "tenant", "manager", "split"]);
  // Before MGT-218: booked for 屋主 and the payer changed on the repair only, or booked whole as 分攤. A draft isn't booked.
  assert.deepEqual([as("tenant", "owner"), as("split", "owner"), as("split", "split"), as("owner", "owner", "180000", "draft"), bookedAs({ payer: "owner", cost: null }, null)], ["owner", "owner", null, null, null]);
});

(globalThis as typeof globalThis & { React?: typeof React }).React = React;
/** The real card, without the server's actions. */
function loadCard() {
  const file = resolve("src/components/vendor-dispatch.tsx"), load = createRequire(file), exports: Record<string, unknown> = {};
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
  new Function("require", "exports", outputText)((name: string) => name === "@/server/actions" || name === "@/server/vendor-link-actions"
    ? new Proxy({}, { get: () => () => undefined }) : load(name), exports);
  return (exports as typeof import("./vendor-dispatch")).VendorDispatch;
}

// Spec-Change: MGT-218-AC1 to AC3, the payer is chosen beside the button. The reasons in its place (「已儲存的費用負擔是…」, 「如要依已儲存的內容記帳…」) are gone;
// the one about the amount stays for a saved 0 only.
test("the vendor card: the saved payer and amount, what each choice means, and the button, only for staff who could press it", () => {
  const VendorDispatch = loadCard();
  const show = (cost: ReportedCost, { locale = "zh-TW" as Locale, canConfirm = true, savedPayer = "undecided", savedCost = "180000" as string | null, draftId = null as string | null } = {}) => {
    const html = renderToStaticMarkup(<VendorDispatch t={makeT(locale)} locale={locale} calendar="gregorian" ticketId="synthetic-ticket" canDispatch={false} canConfirm={canConfirm} currency="TWD"
      selectedVendorId="" vendors={[]} draftId={draftId} job={{ jobId: "synthetic-job", vendorName: "Synthetic vendor", phone: "", window: "", expiresAt: "2026-11-01", link: "", linkOpen: false,
        reported: true, reportedCost: "180000", cost, savedPayer, savedCost, confirmed: false, revoked: false, expenseId: null }} />).replaceAll("&#x27;", "'");
    assert.match(html, /data-testid="vendor-reported"[^>]*>[^<]*1,800/);
    const text = (id: string) => new RegExp(`data-testid="${id}"[^>]*>([^<]*)<`).exec(html)?.[1];
    return { html, button: text("vendor-confirm"), note: text("repair-cost-note"), saved: text("repair-cost-saved"), why: text("vendor-confirm-why"),
      chosen: /<option value="(\w+)" selected=""/.exec(html)?.[1], part: html.includes('name="ownerPart"'), seen: ["seenPayer", "seenCost"].map(name => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1]) };
  };
  const tenant = "這筆費用不會計入屋主報表，也不會自動加入租客帳單，請另行向租客收取。";
  for (const [savedPayer, button, note, part] of [["owner", "確認並記入屋主支出", "", false], ["manager", "確認費用", "這筆費用不會計入屋主報表。", false], ["tenant", "確認費用", tenant, false],
    ["split", "確認費用", "", true], ["undecided", "確認費用", "請先選擇費用由誰負擔。", false]] as const) {
    const card = show("check", { savedPayer });
    assert.deepEqual([card.chosen, card.button, card.note, card.part, card.seen, card.saved], [savedPayer, button, note, part, [savedPayer, "180000"], undefined], savedPayer);
    assert.ok(card.html.includes("<h4>核對費用</h4>"));
  }
  assert.deepEqual([show("check", { savedPayer: "manager", locale: "en" }).note, show("check", { savedPayer: "split", locale: "en" }).html.includes("Amount the owner pays"), show("check", { locale: "en" }).button],
    ["This cost won't be in the owner's statement.", true, "Confirm cost"]);
  // Another amount saved: that one is named beside the button and booked. None saved: what the vendor reported.
  assert.deepEqual([show("check", { savedCost: "200000" }).saved, show("check", { savedCost: "200000" }).seen[1], show("check", { savedCost: null }).seen[1]], ["實際費用 NT$2,000", "200000", "180000"]);
  // 0 can't be an expense.
  const zero = show("check", { savedCost: "0" });
  assert.deepEqual([zero.button, zero.why], [undefined, "已儲存的實際費用 NT$0 與廠商回報的 NT$1,800 不同，因此不能在此記入屋主支出。"]);
  assert.deepEqual([show("done", { savedPayer: "tenant" }).button, show("check", { canConfirm: false }).button], [undefined, undefined]);
  // A draft is booked on its own page.
  const draft = show("done", { draftId: "synthetic-draft" });
  assert.equal(draft.button, undefined);
  assert.match(draft.html, /data-testid="vendor-draft">已連結支出 <a href="\/m\/expenses\/synthetic-draft">查看支出<\/a>/);
});

test("the vendor card says who pays only while what the button booked still counts", () => {
  const VendorDispatch = loadCard();
  for (const linkOpen of [true, false]) for (const expenseId of ["synthetic-expense", null]) {
    const html = renderToStaticMarkup(<VendorDispatch t={makeT("zh-TW")} locale="zh-TW" calendar="gregorian" ticketId="synthetic-ticket" canDispatch={false} canConfirm currency="TWD"
      selectedVendorId="" vendors={[]} bookedLine={expenseId ? "已記入屋主支出" : null} job={{ jobId: "synthetic-job", vendorName: "Synthetic vendor", phone: "", window: "", expiresAt: "2026-11-01", link: "", linkOpen,
        reported: true, reportedCost: "180000", cost: expenseId ? "done" : "check", savedPayer: "owner", savedCost: "180000", confirmed: true, revoked: false, expenseId }} />);
    const status = /data-testid="vendor-job-status">([^<]*)</.exec(html)?.[1];
    assert.equal(status, expenseId ? "已記入屋主支出" : makeT("zh-TW")(linkOpen ? "i_vendor_status_open" : "i_vendor_status_expired", { when: "2026年11月1日" }));
    // Spec-Change: MGT-218-AC5, once its expense is voided the cost can be confirmed again: the button is there, was not.
    assert.deepEqual([html.split("已記入屋主支出").length - 1, html.includes('data-testid="vendor-confirm"')], [expenseId ? 2 : 0, !expenseId]);
  }
});
