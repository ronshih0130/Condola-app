import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CloseChecks } from "./b3-month-close";

test("MGT-26 R1-CLOSE: the selected month can be submitted only after all four checks clear", async () => {
  const page = readFileSync("src/app/m/close/page.tsx", "utf8");
  assert.ok(page.includes("<MonthCloseChecklist"), "R1-CLOSE: missing four-check gate on the month-close form");
  const source = readFileSync("src/server/domain.ts", "utf8");
  const close = source.slice(source.indexOf("export async function closeMonth(")).split("\n}")[0];
  const lock = close.indexOf("await lockOwnerTransferPeriod(client, session.orgId)");
  const gate = close.indexOf("await assertMonthCloseReadyOn(client, session, month)");
  assert.ok(lock >= 0 && lock < gate && gate < close.indexOf("INSERT INTO month_closes"),
    "R1-CLOSE: recheck the selected month under the period lock before inserting");
  const { MonthCloseChecklist } = await import("../components/v3/m/month-close");
  const clear: CloseChecks = { bank: 0, statements: 0, changed: 0, expenses: 0, totals: [], closed: false };
  const render = (changes: Partial<CloseChecks>) => renderToStaticMarkup(createElement(MonthCloseChecklist,
    { month: "2030-11", locale: "zh-TW", checks: { ...clear, ...changes }, action: async () => {} }));
  const submit = (html: string) => {
    const button = html.match(/<button[^>]*data-testid="close-month-submit"[^>]*>/)?.[0];
    assert.ok(button);
    return button;
  };
  const mismatch = { currency: "TWD", billed: "10000", confirmed: "2000", open: "7999", issues: ["INV-1"] };
  const all = render({ bank: 4, statements: 3, expenses: 2, totals: [mismatch] });
  assert.match(all, /11 月月結：還有 4 件事沒處理完。/);
  assert.match(all, /完成 11 月月結/);
  assert.match(all, /銀行明細有 4 筆待你查看/);
  assert.match(all, /3 份屋主報表尚未製作/);
  assert.match(all, /2 筆支出尚未確認/);
  assert.match(all, /尚未解釋的差額/);
  assert.match(all, /NT\$79\.99/);
  assert.match(all, /INV-1/);
  assert.equal(all.match(/data-passed="false"/g)?.length, 4);
  for (const path of ["bank", "statements", "expenses", "rent"]) assert.ok(all.includes(`/m/${path}?month=2030-11`));
  const stale = render({ changed: 1, statements: 0 });
  assert.match(stale, /11 月月報的期初已變動，請更正並重新交付。/);
  assert.match(submit(stale), /disabled/);
  assert.match(all, /type="hidden"[^>]*name="month" value="2030-11"/);
  for (const item of [{ bank: 23 }, { statements: 2 }, { expenses: 4 }, { totals: [mismatch] },
    { bank: null }, { statements: null }, { expenses: null }, { totals: null }]) {
    const html = render(item);
    assert.match(html, /還有 1 件事沒處理完。/);
    assert.match(submit(html), /disabled/);
  }
  assert.match(submit(render({ closed: true })), /disabled/);
  const ready = render({ totals: [{ ...mismatch, open: "8000", issues: [] }] });
  assert.match(ready, /11 月月結：還有 0 件事沒處理完。/);
  assert.match(ready, /應繳和已確認繳款對得起來/);
  assert.doesNotMatch(submit(ready), /disabled/);
  assert.equal(ready.match(/data-passed="true"/g)?.length, 4);
  assert.match(submit(render({ totals: [{ ...mismatch, open: "8000" }] })), /disabled/);
  assert.match(submit(render({ totals: [
    { ...mismatch, issues: [], billed: "9007199254740993", confirmed: "9007199254740992", open: "0" },
    { ...mismatch, issues: [], currency: "USD", open: "8001" },
  ] })), /disabled/);
});
