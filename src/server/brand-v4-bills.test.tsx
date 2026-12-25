// Brand 4.0 帳單預覽 (hub wave5 `c-bills*`): the same view, sums and sentences as the 3.0 page, what needs a person first. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FullBillsPage, fullBillsSummary } from "../components/v3/m/money/full-bills";
import { BillsFailedV4, BillsLoadingV4, BillsV4 } from "../components/v4/bills";
import { fullBillView, parseFullBillRow } from "./j32-full-bill-preview";
import type { FullBillView } from "./j32-full-bill-view";

(globalThis as { React?: typeof React }).React = React;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, NT = (n: number) => String(n * 100);
type Part = { kind: string; state: string; amountMinor: string | null; reasonCode: string | null; periodStart: string | null; periodEnd: string | null; calculation: Record<string, unknown> | null };
const part = (kind: string, state: string, amount: number | null, extra: Partial<Part> = {}): Part => ({ kind, state, amountMinor: amount === null ? null : NT(amount), reasonCode: null, periodStart: null, periodEnd: null, calculation: null, ...extra });
const raw = (n: number, place: string, tenant: string, parts: Part[], extra: Record<string, unknown> = {}) => ({ leaseId: id(n), place, tenant, state: "ready", reason: null, currency: "TWD", periodStart: "2030-12-01", periodEnd: "2030-12-31",
  firstBill: false, moveInDate: null, moveOutDate: null, pastEndDate: false, parts, totalMinor: parts.reduce((sum, p) => sum + BigInt(p.amountMinor ?? 0), BigInt(0)).toString(), digest: "a".repeat(64), ...extra });
const rent = (amount: number) => part("rent", "ready", amount, { periodStart: "2030-12-01", periodEnd: "2030-12-31", calculation: { basis: "full_month", monthlyMinor: NT(amount), days: 31, denominator: 30 } });
const none = (kind: string) => part(kind, "not_applicable", null), rest = [none("deposit"), none("other")];
const power = part("electricity", "ready", 800, { periodStart: "2030-11-01", periodEnd: "2030-11-30", calculation: { kwh: 160, unitPriceMinor: "500" } });
const READY = [raw(1, "測試公寓 2F", "測試租客一", [rent(18000), none("electricity"), ...rest]), raw(2, "測試公寓 3C", "測試租客二", [rent(9000), power, ...rest])];
const NEXT = raw(3, "測試公寓 4A", "測試租客三", [rent(9200), part("electricity", "deferred", null, { reasonCode: "not_registered" }), ...rest]);
const REFUSED = { ...raw(4, "測試套房 609", "測試租客四", []), state: "unsupported", reason: "move_out_unconfirmed", totalMinor: null, digest: null, pastEndDate: true };
const view = (rows: unknown[]): FullBillView => fullBillView({ state: "ready", month: "2030-12", rows: rows.map(parseFullBillRow) });
const action = async () => ({ outcomes: [], totals: { generated: 0, failed: 0 } });
const page = (v: FullBillView, props: Partial<React.ComponentProps<typeof BillsV4>> = {}) => renderToStaticMarkup(<BillsV4 view={v} locale="zh-TW" action={action} current="2030-12" {...props} />);
const strip = (html: string) => html.replace(/<[^>]+>/g, "");
const cards = (html: string) => [...html.matchAll(/<li data-testid="bills-card" data-lease="([^"]+)"/g)].map(match => match[1]);

test("a month that can be made: the lead, one solid button, every bill as on the 3.0 page, and how it is worked out below the list", () => {
  const v = view(READY), html = page(v), text = strip(html);
  assert.match(text, /12 月帳單尚未產生：2 份租約，應繳 NT\$27,800。/);
  assert.equal(html.match(/b4-btn pri/g)?.length, 1); assert.match(html, /data-testid="bills-generate">產生 12 月帳單</);
  assert.doesNotMatch(html, /data-testid="bills-todo"|<input/);
  assert.match(html, /data-testid="bills-hint">產生前請先核對。</); assert.match(html, /data-testid="bills-how">電費依上一期度數計算。.*收整月租金。</);
  assert.ok(html.indexOf('data-testid="bills-how"') > html.lastIndexOf('data-testid="bills-total"'));
  const old = renderToStaticMarkup(<FullBillsPage view={v} locale="zh-TW" action={action} />);
  for (const say of ["NT$18,000", "NT$9,000", "NT$800", "NT$9,800", "NT$27,800", fullBillsSummary(v, "zh-TW").lead]) { assert.ok(strip(old).includes(say), say); assert.ok(text.includes(say), say); }
  assert.doesNotMatch(text, /NT\$0/);
});

test("what needs a person stands above the button: the refused lease outside the list and every sum, the item left off", () => {
  const v = view([...READY, NEXT, REFUSED]); v.rows[3].endDate = "2030-10-31";
  const html = page(v, { moveOut: { act: true }, mayCorrect: true });
  assert.deepEqual(cards(html), [id(1), id(2), id(3)]); assert.match(strip(html), /3 份租約，應繳 NT\$37,000。/);
  const todo = html.slice(html.indexOf('data-testid="bills-todo"'), html.indexOf('data-testid="bills-generate"'));
  assert.ok(todo.length > 0 && html.indexOf('data-testid="bills-todo"') < html.indexOf('data-testid="bills-generate"'));
  assert.match(todo, new RegExp(`data-testid="bills-refused" data-lease="${id(4)}"`)); assert.match(todo, new RegExp(`href="/m/leases/${id(4)}\\?edit=moveout#lease-terms"`));
  assert.match(strip(todo), /1 份租約有項目未列入此次帳單。測試公寓 4A 測試租客三：電費度數尚未登記，下期列入。/); assert.match(todo, /href="\/m\/rent\/utilities"/); assert.match(todo, new RegExp(`data-testid="bills-to-lease" href="/m/leases/${id(3)}"`), "one lease: its own link");
  assert.equal(strip(todo).match(/尚未登記搬離日|尚未確認退租|尚未記錄退租/g)?.length, 1, "one lease says it once"); assert.match(strip(html), /電費 下期列入/);
  assert.doesNotMatch(page(v, { moveOut: { act: false } }), /edit=moveout/, "who can't record the date gets no link to it");
});

test("what nobody has to do anything about stands at the end of the list, plain and with 「—」, outside every sum and not above the button", () => {
  const over = (n: number, reason: string) => ({ ...raw(n, `測試套房 ${n}`, "測試租客", []), state: "unsupported", reason, totalMinor: null, digest: null });
  const html = page(view([over(5, "deducted_from_deposit"), over(6, "voided_month"), ...READY]));
  assert.doesNotMatch(html, /data-testid="bills-todo"|b4-st danger/); assert.deepEqual(cards(html), [id(1), id(2), id(5), id(6)]); assert.match(strip(html), /2 份租約，應繳 NT\$27,800。/);
  const last = html.slice(html.indexOf(`data-testid="bills-card" data-lease="${id(5)}"`), html.lastIndexOf('data-testid="bills-total"'));
  assert.doesNotMatch(last, /<button|<a /); assert.match(strip(last), /已用押金扣抵—/); assert.match(strip(last), /本月帳單已作廢或轉呆帳，此次不會重新產生。—/);
});

test("many leases without a reading fold under their number; what has to be corrected stays in sight", () => {
  const next = (n: number) => ({ ...NEXT, leaseId: id(n) }), days = { ...NEXT, leaseId: id(30), place: "測試公寓 9F", parts: [rent(9200), part("electricity", "pending_confirmation", null, { reasonCode: "electricity_correct_first", periodStart: "2030-11-01", periodEnd: "2030-11-30", calculation: { runId: id(40) } }), ...rest] };
  const few = page(view([10, 11, 12].map(next))), many = page(view([...[10, 11, 12, 13].map(next), days]), { mayCorrect: true });
  assert.doesNotMatch(few, /<details/); assert.equal(few.match(/bills-excluded-line/g)?.length, 3);
  const fold = many.slice(many.indexOf("<details"), many.indexOf("</details>")); assert.match(fold, /<summary>電費度數尚未登記，下期列入：4 份租約<\/summary>/); assert.equal(fold.match(/bills-excluded-line/g)?.length, 4);
  for (const n of [10, 11, 12, 13]) assert.match(fold, new RegExp(`href="/m/leases/${id(n)}"`), "each name leads to its lease"); assert.match(many, new RegExp(`href="/m/leases/${id(30)}"`)); assert.doesNotMatch(many, /bills-to-lease|href="\/m\/leases"/);
  assert.match(strip(many), /5 份租約有項目未列入此次帳單。/); assert.match(many.slice(0, many.indexOf("<details")), /測試公寓 9F[\s\S]*bills-correct-electricity/);
});

test("the first bill of a lease whose deposit isn't confirmed: the warning of 3.0, and 待確認 instead of an amount", () => {
  const v = fullBillView({ state: "ready", month: "2030-12", rows: READY.map(parseFullBillRow), heldCount: 1, held: [{ leaseId: id(1), place: "測試公寓 2F", tenant: "測試租客一", start: "2030-12-01", pending: true }] });
  const html = page(v), text = strip(html);
  assert.match(text, /1 份租約的押金或租金可能先前已收取，請先核對。/); assert.match(html, new RegExp(`href="/m/leases/${id(1)}\\?tab=deposit"`)); assert.match(text, /押金 待確認/); assert.match(text, /：2030\/12\/1 起租。/); assert.match(html, /<wbr\/><span class="b4-bills-nb num">・押金/, "the dot goes with what follows it");
});

test("some failed: they come first with their reason and 「—」, the button says 再試一次; all made: only the way to 收款", () => {
  const v = view(READY), made = { ...v.rows[0], state: "generated" as const, digest: null };
  const part: FullBillView = { ...v, mode: "part", rows: [made, v.rows[1]], entries: v.entries.slice(1), failures: { [id(2)]: "rejected_conflict" }, counted: fullBillView({ state: "ready", month: "2030-12", rows: [made] }).counted };
  const html = page(part);
  assert.deepEqual(cards(html), [id(2), id(1)]); assert.match(strip(html), /未產生 狀態已變更，請重新整理。/); assert.match(html, /data-testid="bills-generate">再試一次</); assert.match(strip(html), /請查看原因後再試一次。/);
  assert.deepEqual([...html.matchAll(/data-testid="bills-total" data-sum="([a-z]+)"/g)].map(match => match[1]).slice(0, 3), ["made", "left", "all"]);
  const done = page(view([{ ...READY[0], state: "generated", digest: null, parts: [part1(18000), none("electricity"), ...rest] }]));
  assert.match(strip(done), /12 月帳單已產生：1 份租約，應繳 NT\$18,000。/); assert.match(done, /href="\/m\/payments\?month=2030-12&amp;tab=all"/); assert.doesNotMatch(done, /bills-generate|b4-btn pri|bills-how/);
});
const part1 = (amount: number) => part("rent", "already_issued", amount);

test("without the posting switch there is no button; no lease, loading and a read failure keep the frame of the page", () => {
  assert.doesNotMatch(page(view(READY), { action: undefined }), /bills-generate|<form/);
  const empty = page(view([]), { addLease: true });
  assert.match(strip(empty), /12 月沒有要產生的帳單/); assert.match(empty, /href="\/m\/leases\/new"/); assert.doesNotMatch(empty, /NT\$|bills-generate/); assert.doesNotMatch(page(view([])), /leases\/new/);
  const failed = renderToStaticMarkup(<BillsFailedV4 locale="zh-TW" retryHref="/m/payments/bills?month=2030-12" />);
  assert.match(failed, /role="alert"/); assert.match(failed, /href="\/m\/payments\/bills\?month=2030-12">再試一次</);
  assert.match(renderToStaticMarkup(<BillsLoadingV4 locale="zh-TW" />), /aria-busy="true" aria-label="帳單預覽"/);
  for (const html of [empty, failed]) assert.match(html, /class="b4"/);
});

test("the month's arrows go where 3.0's go: to the next month, and from there back, never to an earlier one", () => {
  const to = (current?: string) => [...page(view(READY), { current }).matchAll(/href="\/m\/payments\/bills\?month=([0-9-]+)"/g)].map(match => match[1]);
  assert.deepEqual([to("2030-12"), to("2030-11"), to(undefined)], [["2031-01"], ["2030-11"], []]);
});
