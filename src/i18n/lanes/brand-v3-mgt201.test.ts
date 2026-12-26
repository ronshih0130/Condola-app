import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ImportedLeaseTermsForm } from "../../components/v3/m/leases/mgt201-form";
import { mgt180TermsEdit } from "../../components/v3/m/leases/mgt180-rules";
import { FullBillsPage } from "../../components/v3/m/money/full-bills";
import { BillsV4 } from "../../components/v4/bills";
import type { BillKept, ImportedLeaseFacts, ImportedLeaseForm, ImportedTerms, PaperBill } from "../../lib/imported-lease-terms";
import { fullBillRequest, fullBillView, type FullBillRow } from "../../server/j32-full-bill-view";
import { monthList, problemText, termsEffects, toldText } from "./brand-v3-mgt201";

const facts: ImportedLeaseFacts = { rentMinor: 1200000, depositMinor: 2400000, startDate: "2025-05-01", endDate: "2027-04-30", dueDay: 5, version: "v", currency: "TWD",
  depositReason: null, today: "2026-12-22", entryMonth: "2026-10", rentMonths: ["2026-10", "2026-11"], billed: true, billedMonth: "2026-11",
  leftOn: null, plannedMoveOut: null, entryDay: "2026-10-20", depositHeld: true, depositDecides: false, otherLease: false, blocked: null };
const effects = (over: Partial<ImportedLeaseFacts>, next: Partial<ImportedTerms>, fullBill = true) => termsEffects({ facts: { ...facts, ...over }, fullBill }, { ...facts, ...next });

test("MGT-201-AC4: the form names what a save does, and only that", () => {
  assert.deepEqual(effects({}, {}), []);
  assert.deepEqual(effects({}, { dueDay: 10 }), ["新繳租日從 12 月的帳單開始適用。已開立的帳單不會更動。"]);
  assert.deepEqual(effects({ leftOn: "2026-11-20" }, { rentMinor: 1300000 }), ["這份租約之後不會再開立帳單，修改只會更新租約內容。"]);
  // Whole last month, older bills off, or a tenant who has left: no sentence about bills after the end date.
  assert.deepEqual(effects({}, { endDate: "2026-11-30" }, false), []);
  assert.deepEqual(effects({}, { endDate: "2026-11-15" }, false), ["11 月的帳單已依整月開立，不會更動。"]);
  assert.deepEqual(effects({ leftOn: "2027-01-15" }, { endDate: "2027-01-31" }), []);
  assert.deepEqual(effects({ plannedMoveOut: "2027-02-15" }, { endDate: "2027-02-28" }), []);
  // A month before the move-out without a bill can still get one, so "no more bills" isn't said.
  assert.deepEqual(effects({ leftOn: "2026-12-20", rentMonths: ["2026-10", "2026-12"] }, { rentMinor: 1300000 }),
    ["11 月尚未在租多啦開立帳單，如有開立，也會適用。如租金已在其他地方收取，請勿開立。"]);
  const later = { billed: false, rentMonths: [], depositDecides: true };
  assert.deepEqual(effects(later, { startDate: "2027-01-01" }), ["押金會列入第一張帳單。"]);
  assert.deepEqual(effects(later, { startDate: "2027-01-01" }, false), []);
  assert.deepEqual(effects({ ...later, otherLease: true }, { startDate: "2027-01-01" }), []);
  assert.deepEqual(effects({}, { depositMinor: 2000000 }), ["修改押金不會產生或更動帳單。如退還差額給租客，目前尚無法在租多啦記錄。"]);
  assert.deepEqual(effects({ billed: false, rentMonths: [], depositHeld: false, depositDecides: true, startDate: "2027-01-01" }, { startDate: "2026-01-01" }),
    ["起租日早於匯入日，因此押金改為待確認，不會列入帳單。"]);
});

test("MGT-201: months of another year show their year", () => {
  assert.equal(monthList(["2026-11", "2026-12"], "2026"), "11、12");
  assert.equal(monthList(["2026-11", "2026-12", "2027-01"], "2027"), "2026 年 11、12 月、1");
});

// Spec-Change: MGT-202-AC5b — 退租結算 doesn't free the room, so the sentence names the move-out date.
test("MGT-201-AC7: the move-out date is only named when it can be recorded here", () => {
  const problem = { field: "endDate", why: "beforeToday" } as const;
  assert.equal(problemText(problem, facts, false, "", ""), "到期日不能早於今天。");
  assert.equal(problemText(problem, facts, true, "", ""), "到期日不能早於今天。租客已搬離時，請登記搬離日。");
});

test("MGT-201-AC6: the owner is named only when their page shows the change", () => {
  const joined = { tenant: true, owner: true }, notices = true, owner = "屋主也會收到通知，只包含月租、起租日和到期日。";
  assert.ok(toldText({ facts, joined, notices }, { ...facts, rentMinor: 1 }).endsWith(owner));
  assert.ok(!toldText({ facts, joined, notices }, { ...facts, dueDay: 6, depositMinor: 1 }).includes("屋主"));
  assert.ok(!toldText({ facts, joined, notices }, { ...facts, startDate: "2027-01-01" }).includes("屋主"), "not started yet");
  assert.equal(toldText({ facts, joined, notices: false }, { ...facts, rentMinor: 1 }), "系統不會通知租客，請自行告知。");
});

test("MGT-201-AC1: an admin's correction opens 「修改」 on an active imported lease", () => {
  const lease = { status: "active", signed: false, esign: "imported" };
  assert.deepEqual(mgt180TermsEdit(lease), { edit: false, locked: true });
  assert.deepEqual(mgt180TermsEdit({ ...lease, correction: { facts, policy: { regionalEnabled: false, ruleId: null, maxMonths: null, enforcement: null }, paper: false, fullBill: true, notices: true, joined: { tenant: false, owner: false } } }), { edit: true, locked: false });
});

const own: Extract<PaperBill, { state: "own" }> = {
  state: "own", invoiceId: "first", month: "2027-01", totalMinor: 6600000, dueOn: "2027-01-12", depositPaidMinor: 0, basis: null,
};
const paper = (bill: PaperBill | null, next: Partial<ImportedTerms>, over: Partial<ImportedLeaseFacts> = {}) => {
  const current = { ...facts, rentMinor: 2200000, depositMinor: 4400000, startDate: "2027-01-01", billedMonth: "2027-01", rentMonths: ["2027-01"],
    paperLease: { bill }, ...over };
  return termsEffects({ facts: current, fullBill: true }, { ...current, ...next });
};

test("MGT-201-AC9: both forms use the new intro, and a paper lease always locks the start date", () => {
  const show = (over: Partial<ImportedLeaseFacts>, paperFile: boolean) => {
    const form: ImportedLeaseForm = { facts: { ...facts, ...over }, policy: { regionalEnabled: false, ruleId: null, maxMonths: null, enforcement: null },
      paper: paperFile, fullBill: true, notices: true, joined: { tenant: true, owner: true } };
    return renderToStaticMarkup(React.createElement(ImportedLeaseTermsForm, { leaseId: "test-lease", form, moveOutOn: false, idempotencyKey: "test-request",
      action: async () => ({ state: "saved" as const, depositWarn: false }) }));
  };
  const imported = show({ billed: false }, false), noBill = show({ billed: false, paperLease: { bill: null } }, true);
  const billedPaper = show({ paperLease: { bill: own } }, true);
  for (const html of [imported, noBill, billedPaper]) assert.match(html, /請在此更正填錯的租約資料，並依雙方已簽署的租約填寫。/);
  const importedStart = imported.match(/<input[^>]+id="mgt201-start"[^>]*>/)?.[0];
  assert.ok(importedStart);
  assert.doesNotMatch(importedStart, /disabled/);
  for (const html of [noBill, billedPaper]) {
    assert.match(html, /id="mgt201-start" disabled="" aria-describedby="mgt201-start-locked"/);
    assert.match(html, /請確認修改後的內容與已上傳的租約檔案一致。/);
  }
  assert.match(noBill, /起租日目前無法在此更正。如有錯誤，請聯絡租多啦。/);
  assert.match(billedPaper, /已開立的帳單是依起租日計算的，因此無法更改。/);
  assert.equal(problemText({ field: "startDate", why: "paperLease" }, facts, false, "", ""), "起租日目前無法在此更正。如有錯誤，請聯絡租多啦。");
});

test("MGT-201-AC10: the replacement takes effect in that bill's month and shows the amount and deadline", () => {
  const changed = { rentMinor: 2000000, depositMinor: 4000000 };
  const sentence = "2027 年 1 月的帳單會作廢，並以新的金額重新開立：NT$66,000 → NT$60,000，繳款期限為 2027-01-12。";
  assert.deepEqual(paper(own, { ...changed, dueDay: 10 }), [sentence, "新租金從 2027 年 1 月的帳單開始適用。", "新繳租日從 2027 年 2 月的帳單開始適用。"]);
  // No bill follows when the lease ends, or the tenant leaves, by the end of that month.
  for (const over of [{ endDate: "2027-01-31" }, { plannedMoveOut: "2027-01-20" }]) {
    assert.deepEqual(paper(own, { ...changed, dueDay: 10 }, over), [sentence, "新租金從 2027 年 1 月的帳單開始適用。"]);
  }
  assert.ok(paper(own, { ...changed, dueDay: 10 }, { plannedMoveOut: "2027-02-01" }).includes("新繳租日從 2027 年 2 月的帳單開始適用。"));
  assert.deepEqual(paper(own, { depositMinor: 3800000 }), [sentence]);
  assert.deepEqual(paper(own, { rentMinor: 1600000 }, { leftOn: "2027-01-31" }), [sentence, "新租金從 2027 年 1 月的帳單開始適用。"]);
  assert.deepEqual(paper({ ...own, totalMinor: 5600000, depositPaidMinor: 1000000 }, changed), [
    "2027 年 1 月的帳單會作廢，並以新的金額重新開立：NT$56,000 → NT$50,000，繳款期限為 2027-01-12。",
    "新租金從 2027 年 1 月的帳單開始適用。",
  ]);
  assert.deepEqual(paper({ ...own, totalMinor: 6600000 }, { depositMinor: 4600000 }), [
    "2027 年 1 月的帳單會作廢，並以新的金額重新開立：NT$66,000 → NT$68,000，繳款期限為 2027-01-12。",
  ]);
});

test("MGT-201-AC10: a prorated replacement in the last month makes no whole-month promise", () => {
  const bill = { ...own, totalMinor: 5573300, basis: { version: "monthly-30-v1", startDate: "2027-01-16", endDate: "2027-04-30",
    currency: "TWD", monthlyRentMinor: 2200000, rentFrequency: "monthly", prorateFirstPeriod: true,
    actor: "00000000-0000-4000-8000-000000000001", capturedAt: "2027-01-01T00:00:00Z" } };
  assert.deepEqual(paper(bill, { rentMinor: 2000000, depositMinor: 4000000, endDate: "2027-01-30" }, { startDate: "2027-01-16" }), [
    "2027 年 1 月的帳單會作廢，並以新的金額重新開立：NT$55,733 → NT$50,000，繳款期限為 2027-01-12。",
    "新租金從 2027 年 1 月的帳單開始適用。",
  ]);
});

test("MGT-201-AC10: kept bills give the reason alongside the ordinary rent and deposit effects", () => {
  const reasons: Record<BillKept, string> = { paid: "已收到款項", reported: "有租客回報的繳款", deducted: "已用押金扣抵", statement: "已列入屋主報表",
    closed: "所屬月份已月結", charges: "含有電費或其他費用", preview: "是在「帳單預覽」產生的" };
  const future = "新租金從 2027 年 2 月的帳單開始適用。已開立的帳單不會更動。";
  const refund = "修改押金不會產生或更動帳單。如退還差額給租客，目前尚無法在租多啦記錄。";
  for (const why of Object.keys(reasons) as BillKept[]) {
    const bill = { state: "kept", month: "2027-01", why } as const;
    const kept = `2027 年 1 月的帳單${reasons[why]}，因此不會重新開立，金額維持不變。如需調整，請聯絡租多啦。`;
    assert.deepEqual(paper(bill, { rentMinor: 2000000 }), [kept, future]);
    assert.deepEqual(paper(bill, { depositMinor: 4000000 }), [kept, refund]);
  }
  const several = { state: "several" } as const;
  assert.deepEqual(paper(several, { rentMinor: 2000000, depositMinor: 4000000 }), [
    "此租約已開立多張帳單，因此都不會重新開立，金額維持不變。如需調整，請聯絡租多啦。", future, refund,
  ]);
  for (const bill of [own, several, { state: "kept", month: "2027-01", why: "paid" }] as const) {
    assert.deepEqual(paper(bill, { dueDay: 10 }), ["新繳租日從 2027 年 2 月的帳單開始適用。已開立的帳單不會更動。"]);
    assert.deepEqual(paper(bill, { endDate: "2027-05-31" }), ["修改到期日不會停止開立帳單，最後一個月也以整月計算。"]);
  }
  assert.deepEqual(paper(null, { rentMinor: 2000000 }, { paperLease: undefined }), [future]);
});

test("MGT-201-AC10: 3.0 and 4.0 show reissued rows without offering to generate or open them", () => {
  const ready: FullBillRow = { leaseId: "ready", place: "測試房間 A", tenant: null, state: "ready", reason: null, currency: "TWD",
    periodStart: null, periodEnd: null, firstBill: false, moveInDate: null, moveOutDate: null, pastEndDate: false, endDate: null,
    parts: [{ kind: "rent", state: "ready", amountMinor: "2000000", reasonCode: null, periodStart: null, periodEnd: null, calculation: null }],
    totalMinor: "2000000", digest: "ready-digest" };
  const made: FullBillRow = { ...ready, leaseId: "made", state: "generated", digest: null, parts: [{ ...ready.parts[0], state: "already_issued" }] };
  const voided: FullBillRow = { ...ready, leaseId: "voided", place: "測試房間 B", state: "unsupported", reason: "voided_month", parts: [], totalMinor: null, digest: null };
  const reissued = { ...voided, leaseId: "reissued", place: "測試房間 C", reissued: true };
  const view = fullBillView({ state: "ready", month: "2027-01", rows: [ready, made, voided, reissued] });
  assert.deepEqual(fullBillRequest(view).rows, [{ leaseId: "ready", digest: "ready-digest" }]);
  const copy = {
    "zh-TW": { reissued: "本月帳單已在更正租約時重新開立，請到「收款」查看。", voided: "本月帳單已作廢或轉呆帳，此次不會重新產生。",
      count: "1 月帳單已產生 1 份，1 份未產生。", subtotal: "1 份未產生" },
    en: { reissued: "This month&#x27;s bill was issued again when the lease was corrected. You can see it under Payments.",
      voided: "This month&#x27;s bill was voided or written off and won&#x27;t be generated again.", count: "Month 1: 1 bills generated, 1 not generated.", subtotal: "1 not generated" },
  };
  for (const Page of [FullBillsPage, BillsV4]) {
    for (const locale of ["zh-TW", "en"] as const) {
      const html = renderToStaticMarkup(React.createElement(Page, { view, locale }));
      const row = html.match(/<(tbody|li)[^>]*data-lease="reissued"[^>]*>[\s\S]*?<\/\1>/)?.[0];
      assert.ok(row);
      assert.ok(row.includes(copy[locale].reissued));
      assert.doesNotMatch(row, /<button|<input|bills-breakdown/);
      assert.ok(html.includes(copy[locale].voided));
      assert.ok(html.includes(copy[locale].count));
      assert.ok(html.match(/data-sum="left"[\s\S]*?<\/(tr|li)>/)?.[0].includes(copy[locale].subtotal));
    }
  }
});
