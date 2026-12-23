import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MoveInInvoicePreview } from "../components/move-in-invoice-preview";
import { DepositView, type ReceiptView } from "../components/v3/deposit/deposit";
import { ConfirmedLine } from "../components/v3/m/money/confirmed-line";
import { TenantBillDetails } from "../components/v3/tenant/home";
import { BillFacts } from "../components/v4/tenant-bill";
import type { TenantBillDetail } from "./b090-tenant-bill-detail";
import { confirmedPayment, type ConfirmedPayment } from "./mgt195-after-confirm";
import type { MoveInPreview } from "./move-in-preview";
import type { Session } from "./types";

// MGT-224: the adopted sentences, each in its place and only there.
(globalThis as { React?: typeof React }).React = React;
const id = "11111111-1111-4111-8111-111111111111";
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const partly = { agreedMinor: 2400000, paidMinor: 1400000, dueMinor: 1000000 };

test("MGT-224-AC1/AC2: the preview says why the deposit isn't on the bill, or how the rest is worked out", () => {
  const view = (deposit: typeof partly | null, locale: "zh-TW" | "en" = "zh-TW") => text(renderToStaticMarkup(<MoveInInvoicePreview locale={locale} calendar="gregorian"
    preview={{ kind: "estimate", currency: "TWD", totalMinor: 2200000, lines: [], calculation: null, deposit } as unknown as MoveInPreview} />));
  assert.match(view(partly), /\|押金 NT\$24,000，簽約前已付 NT\$14,000，這張帳單應繳 NT\$10,000。\|/);
  assert.match(view(partly, "en"), /\|Security deposit NT\$24,000: NT\$14,000 was paid before signing, NT\$10,000 is due on this bill\.\|/);
  const all = { agreedMinor: 2400000, paidMinor: 2400000, dueMinor: 0 };
  assert.match(view(all), /\|押金 NT\$24,000 已收，不列入這張帳單。\|/);
  assert.match(view(all, "en"), /\|The security deposit of NT\$24,000 was received, so it isn&#x27;t on this bill\.\|/);
  assert.doesNotMatch(view(null), /簽約前|已收/);
});

test("MGT-224-AC2: the tenant reads the same sentence under the bill, in both designs", () => {
  const detail = (rest: boolean): TenantBillDetail => ({ month: "2027-01", dueOn: "2027-01-05", overdueDays: 0, balanceMinor: 2200000, pendingMinor: 0, totalMinor: 2200000,
    rows: [{ month: "2027-01", key: "rent", amountMinor: 1200000 }, { month: "2027-01", key: "deposit", amountMinor: 1000000 }],
    ...(rest ? { depositRest: { paidMinor: 1400000, restMinor: 1000000 } } : {}) });
  for (const View of [TenantBillDetails, BillFacts]) {
    assert.match(text(renderToStaticMarkup(<View detail={detail(true)} currency="TWD" locale="zh-TW" />)), /押金 NT\$24,000，簽約前已付 NT\$14,000，這張帳單應繳 NT\$10,000。/, View.name);
    assert.doesNotMatch(text(renderToStaticMarkup(<View detail={detail(false)} currency="TWD" locale="zh-TW" />)), /簽約前/, View.name);
  }
});

test("MGT-224-AC3: after confirming a bill with only the rest, its own sentence", async () => {
  const payment = (await confirmedPayment({ kind: "staff", role: "manager", orgId: id, userId: id, sessionId: id, liveOrgId: id, environment: "live", locale: "zh-TW" } as unknown as Session, id, {
    transaction: (async () => ({ leaseId: id, tenant: "王小明", amountMinor: "2200000", currency: "TWD", months: ["2027-01"], deposit: "1000000" })) as never,
    receipts: (async () => ({ status: "ready", amountMinor: "1400000", lease: { state: "active" },
      billDeposit: { recordedMinor: "0", unrecordedMinor: "1000000", openMinor: "0", rest: true } })) as never })) as ConfirmedPayment;
  assert.deepEqual(payment.deposit, { amountMinor: "1000000", recordedMinor: "0", rest: true, canRecord: true }, "14,000 recorded earlier doesn't hide the 10,000");
  assert.match(text(renderToStaticMarkup(<ConfirmedLine payment={payment} locale="zh-TW" />)), /\|這張帳單包含其餘押金 NT\$10,000，尚未記錄收到。\|記錄收到押金\|/);
  assert.match(text(renderToStaticMarkup(<ConfirmedLine payment={payment} locale="en" />)),
    /\|This bill includes the rest of the security deposit, NT\$10,000, which hasn&#x27;t been recorded as received\.\|/);
});

test("MGT-224-AC5: the 押金 tab says what is open on no bill, and nothing at zero", () => {
  const view: ReceiptView = { status: "ready", amountMinor: "1000000", agreedMinor: "2400000", currency: "TWD", sourceRevision: "1", receipts: [],
    lease: { address: "民生 3F", tenant: "王小明", start: "2027-01-01", state: "active", minorUnit: 2 } };
  const tab = (extra: Partial<ReceiptView>) => text(renderToStaticMarkup(<DepositView leaseId={id} initial={{ ...view, ...extra } as never} />));
  const open = tab({ billDeposit: { openMinor: "1400000" } });
  assert.match(open, /\|押金還差 NT\$14,000，不會自動列入帳單。收到後，請在此處記錄。\|/); assert.doesNotMatch(open, /少收可以先存/);
  assert.doesNotMatch(tab({ billDeposit: { openMinor: "0" } }), /不會自動/); assert.match(tab({ billDeposit: { openMinor: "0" } }), /少收可以先存/);
  const both = tab({ billDeposit: { openMinor: "1400000" }, paidDepositBill: { month: "2027-01", amountMinor: "1000000" } });
  assert.match(both, /1 月帳單包含押金 NT\$10,000，已確認繳款。請記錄收到押金。/); assert.match(both, /押金還差 NT\$14,000，不會自動/);
});
