import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { endedBillRow, endedBillsToPay, type EndedLeaseBill } from "./ended-lease-bills-rules";
import { EndedBillList, EndedBillsFailed, EndedBillsLine } from "../components/v3/tenant/ended-bills";
import { renderB136RentMail, type B136MailContext } from "./b136-rent-mail";

// TEN-64: the open bills of leases that have ended, on 繳款 and 首頁, and the lease in the reminder Email's link.
(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const A = "00000000-0000-4000-8000-0000000000a1", B = "00000000-0000-4000-8000-0000000000b2";
const bill = (over: Partial<EndedLeaseBill> = {}): EndedLeaseBill => ({ leaseId: A, place: "示範大樓 2F A", company: "示範物業", currency: "TWD", balanceMinor: 600_000, pendingMinor: 0, signs: true, ...over });
const text = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<svg[^]*?<\/svg>/g, "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const list = (over: Partial<EndedLeaseBill>, locale: "zh-TW" | "en" = "zh-TW") => text(<EndedBillList bills={[bill(over)]} locale={locale} />);

test("TEN-64-AC2: a signer's row says what is left to pay and what is reported", () => {
  assert.equal(list({}), "|已結束租約的帳單|示範大樓 2F A|待繳 NT$6,000|");
  assert.equal(list({ pendingMinor: 200_000 }), "|已結束租約的帳單|示範大樓 2F A|已回報 NT$2,000・等待示範物業確認；還差 NT$4,000|");
  assert.equal(list({ pendingMinor: 600_000 }), "|已結束租約的帳單|示範大樓 2F A|已回報 NT$6,000・等待示範物業確認|");
  assert.equal(list({}, "en"), "|Bills from ended leases|示範大樓 2F A|NT$6,000 due|");
});

test("TEN-64-AC2, TEN-52-AC3: an occupant's row shows the lease's total only, never that something is reported", () => {
  assert.equal(list({ signs: false }), "|已結束租約的帳單|示範大樓 2F A|待繳 NT$6,000|");
  assert.equal(list({ signs: false, pendingMinor: 200_000 }), "|已結束租約的帳單|示範大樓 2F A|待繳 NT$6,000|");
  assert.equal(list({ signs: false, pendingMinor: 600_000 }), "|已結束租約的帳單|示範大樓 2F A|NT$6,000・等待示範物業確認|");
  assert.equal(list({ signs: false, pendingMinor: 600_000 }, "en"), "|Bills from ended leases|示範大樓 2F A|NT$6,000 · waiting for 示範物業 to confirm|");
  assert.deepEqual(endedBillRow(bill({ signs: false, pendingMinor: 700_000 })), { kind: "waiting", amountMinor: 600_000 });
});

test("TEN-64-AC2: the whole row is the link to the lease's own page", () => {
  const html = renderToStaticMarkup(<EndedBillList bills={[bill(), bill({ leaseId: B, place: "$& B" })]} locale="zh-TW" />);
  assert.deepEqual([...html.matchAll(/<a(?=[^>]*data-testid="ended-bill")[^>]*href="([^"]+)"/g)].map(m => m[1]), [`/t/history/${A}`, `/t/history/${B}`]);
  assert.ok(html.includes("<b>$&amp; B</b>"), "a name stands exactly as it is written");
});

test("TEN-64-AC4: one line beside a running lease, only while something is left to pay", () => {
  const line = (bills: EndedLeaseBill[], locale: "zh-TW" | "en" = "zh-TW") => renderToStaticMarkup(<EndedBillsLine result={{ state: "ready", bills, hasEnded: true }} locale={locale} />);
  assert.match(line([bill({ pendingMinor: 200_000 })]), new RegExp(`href="/t/history/${A}"[^>]*>示範大樓 2F A的租約已結束，還有 NT\\$4,000待繳。</a>`));
  assert.match(line([bill()], "en"), />Your lease at 示範大樓 2F A has ended\. NT\$6,000 is still due\.<\/a>/);
  assert.match(line([bill(), bill({ leaseId: B })]), /href="\/t\/pay\?ended=1"[^>]*>有 2 份已結束的租約還有帳單待繳。<\/a>/);
  assert.match(line([bill(), bill({ leaseId: B })], "en"), />2 ended leases still have bills to pay\.<\/a>/);
  assert.match(line([bill({ pendingMinor: 600_000 }), bill({ leaseId: B })]), new RegExp(`href="/t/history/${B}"`), "a lease where everything is reported isn't counted");
  assert.equal(line([bill({ pendingMinor: 600_000 }), bill({ leaseId: B, pendingMinor: 600_000, signs: false })]), "");
  assert.deepEqual(endedBillsToPay([bill({ signs: false, pendingMinor: 200_000 })]).map(b => b.amountMinor), [600_000], "an occupant's amount is the lease's total");
});

test("TEN-64-AC6: what can't be read says so, with a way to try again", () => {
  for (const node of [<EndedBillsFailed key="a" locale="zh-TW" href="/t/pay" />, <EndedBillsLine key="b" result={{ state: "unavailable" }} locale="zh-TW" />]) {
    assert.equal(text(node), "|目前無法載入，請再試一次。|再試一次|"); assert.match(renderToStaticMarkup(node), /href="\/t\/pay"/);
  }
});

test("TEN-64-AC7: the reminder Email's link names the lease; the text is the same", () => {
  const context: B136MailContext = { kind: "rent_overdue", email: "tenant@example.test", locale: "zh-TW", name: "示範租客", company: "示範物業", companyEmail: "office@example.test", companyPhone: null,
    dueDate: "2026-12-05", periodStart: "2026-12-01", balanceMinor: "600000", currency: "TWD", address: "示範大樓", unitLabel: "2F", roomLabel: "A" };
  for (const locale of ["zh-TW", "en"]) for (const kind of ["rent_due", "rent_overdue"]) {
    const before = renderB136RentMail({ ...context, locale, kind }, "https://example.test")!, after = renderB136RentMail({ ...context, locale, kind, leaseId: A }, "https://example.test")!;
    const url = `https://example.test/t/pay?lease=${A}&via=n`;
    assert.equal(after.path, `/t/pay?lease=${A}&via=n`); assert.ok(after.text.includes(url)); assert.ok(after.html.includes(url.replace("&", "&amp;")));
    assert.equal(after.text.replace(url, "https://example.test/t/pay"), before.text);
    assert.equal(after.html.replaceAll(url.replace("&", "&amp;"), "https://example.test/t/pay"), before.html);
    assert.equal(after.subject, before.subject);
  }
  assert.equal(renderB136RentMail({ ...context, leaseId: "not an id" }, "https://example.test")!.path, "/t/pay");
});
