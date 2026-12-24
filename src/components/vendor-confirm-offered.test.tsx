import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { makeT, type Locale } from "@/i18n";
import { reportedCostStands, type ReportedCost } from "@/server/vendor-repair-rules";

test("a reported cost: the button books it only while the repair says nothing else, and nothing waits on a closed repair that staff settled", () => {
  const stands = (payer: string, cost: string | null, over: { status?: string; hasExpense?: boolean } = {}, reported: string | null = "180000") =>
    reportedCostStands({ status: "resolved", hasExpense: false, payer, cost, ...over }, reported);
  for (const status of ["in_progress", "resolved", "closed"]) for (const payer of ["owner", "undecided"]) {
    assert.deepEqual([stands(payer, "180000", { status }), stands(payer, null, { status })], ["book", "book"]);
  }
  for (const payer of ["owner", "undecided"]) assert.deepEqual([stands(payer, "200000"), stands(payer, "0")], ["amount", "amount"]);
  // Both differ: only the payer's reason.
  for (const payer of ["tenant", "manager", "split"]) assert.deepEqual([stands(payer, "180000"), stands(payer, null), stands(payer, "200000")], ["payer", "payer", "payer"]);
  // Closed: settled with an amount and a payer other than 屋主. An owner's cost that is booked nowhere still waits.
  for (const payer of ["tenant", "manager", "split"]) assert.deepEqual([stands(payer, "150000", { status: "closed" }), stands(payer, "180000", { status: "closed" })], ["done", "done"]);
  assert.deepEqual([stands("owner", "200000", { status: "closed" }), stands("undecided", "200000", { status: "closed" }), stands("tenant", null, { status: "closed" })], ["amount", "amount", "payer"]);
  // A saved 0: nothing to book, whoever pays. An empty amount isn't 0.
  for (const payer of ["owner", "undecided", "tenant"]) assert.deepEqual([stands(payer, "0", { status: "closed" }), stands(payer, null, { status: "closed" }) === "done"], ["done", false]);
  assert.deepEqual([stands("owner", "180000", { hasExpense: true }), stands("tenant", "180000", { hasExpense: true }), stands("owner", "180000", { status: "cancelled" }), stands("owner", null, {}, null)],
    ["done", "done", "done", "done"]);
});

/** The real card, without the server's actions. */
function loadCard() {
  const file = resolve("src/components/vendor-dispatch.tsx"), load = createRequire(file), exports: Record<string, unknown> = {};
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
  new Function("require", "exports", outputText)((name: string) => name === "@/server/actions" || name === "@/server/vendor-link-actions"
    ? new Proxy({}, { get: () => () => undefined }) : load(name), exports);
  return (exports as typeof import("./vendor-dispatch")).VendorDispatch;
}

test("the vendor card: the button, or in its place the reason and the two ways out, only for staff who could press it", () => {
  const VendorDispatch = loadCard();
  const show = (cost: ReportedCost, { locale = "zh-TW" as Locale, canConfirm = true, savedPayer = "undecided", savedCost = "200000" } = {}) => {
    const html = renderToStaticMarkup(<VendorDispatch t={makeT(locale)} locale={locale} calendar="gregorian" ticketId="synthetic-ticket" canDispatch={false} canConfirm={canConfirm} currency="TWD"
      selectedVendorId="" vendors={[]} job={{ jobId: "synthetic-job", vendorName: "Synthetic vendor", phone: "", window: "", expiresAt: "2026-11-01", link: "", linkOpen: false,
        reported: true, reportedCost: "180000", cost, savedPayer, savedCost, confirmed: false, revoked: false, expenseId: null }} />);
    assert.match(html, /data-testid="vendor-reported"[^>]*>[^<]*1,800/);
    const why = /data-testid="vendor-confirm-why">(.*?)<\/div>/.exec(html)?.[1];
    return [html.includes('data-testid="vendor-confirm"'), why ? [...why.matchAll(/<p>(.*?)<\/p>/g)].map(line => line[1].replaceAll("&quot;", '"').replaceAll("&#x27;", "'")) : null];
  };
  assert.deepEqual(show("book"), [true, null]);
  assert.deepEqual(show("done", { savedPayer: "tenant" }), [false, null]);
  const zh = "如要依已儲存的內容記帳，請勾選「記入支出草稿」後儲存；如由屋主負擔廠商回報的 NT$1,800，請改回後儲存。";
  const en = "To book it as saved, please tick \"Save an expense draft\" and save. If the owner pays the NT$1,800 the vendor reported, change it back and save.";
  assert.deepEqual(show("payer", { savedPayer: "tenant" }), [false, ["已儲存的費用負擔是「租客」，因此不能在此記入屋主支出。", zh]]);
  assert.deepEqual(show("amount"), [false, ["已儲存的實際費用 NT$2,000 與廠商回報的 NT$1,800 不同，因此不能在此記入屋主支出。", zh]]);
  assert.deepEqual(show("payer", { savedPayer: "manager", locale: "en" }), [false, ["The saved payer is \"Property management company\", so this cost can't be booked as an owner expense here.", en]]);
  assert.deepEqual(show("amount", { locale: "en" }), [false, ["The saved final cost, NT$2,000, differs from the NT$1,800 the vendor reported, so it can't be booked as an owner expense here.", en]]);
  // 0 can't be an expense draft, so the ways out don't stand there.
  assert.deepEqual(show("amount", { savedCost: "0" }), [false, ["已儲存的實際費用 NT$0 與廠商回報的 NT$1,800 不同，因此不能在此記入屋主支出。"]]);
  // Without the right to add expenses there is no 「記入支出草稿」 either.
  for (const cost of ["book", "payer", "amount"] as const) assert.deepEqual(show(cost, { savedPayer: "tenant", canConfirm: false }), [false, null]);
  // The sentences name what the form shows.
  for (const locale of ["zh-TW", "en"] as const) assert.ok(makeT(locale)("i_vendor_confirm_ways").includes(makeT(locale)("i_repair_post_expense")));
});

test("the vendor card says 「已記入屋主支出」 only while what the button booked still counts", () => {
  const VendorDispatch = loadCard();
  for (const linkOpen of [true, false]) for (const expenseId of ["synthetic-expense", null]) {
    const html = renderToStaticMarkup(<VendorDispatch t={makeT("zh-TW")} locale="zh-TW" calendar="gregorian" ticketId="synthetic-ticket" canDispatch={false} canConfirm currency="TWD"
      selectedVendorId="" vendors={[]} job={{ jobId: "synthetic-job", vendorName: "Synthetic vendor", phone: "", window: "", expiresAt: "2026-11-01", link: "", linkOpen,
        reported: true, reportedCost: "180000", cost: expenseId ? "done" : "book", savedPayer: "owner", savedCost: "180000", confirmed: true, revoked: false, expenseId }} />);
    const status = /data-testid="vendor-job-status">([^<]*)</.exec(html)?.[1];
    assert.equal(status, expenseId ? "已記入屋主支出" : makeT("zh-TW")(linkOpen ? "i_vendor_status_open" : "i_vendor_status_expired", { when: "2026年11月1日" }));
    assert.deepEqual([html.split("已記入屋主支出").length - 1, html.includes('data-testid="vendor-confirm"')], [expenseId ? 2 : 0, false]);
  }
});
