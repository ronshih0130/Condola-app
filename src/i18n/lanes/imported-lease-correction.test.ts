import assert from "node:assert/strict";
import test from "node:test";
import { correctionNoticeText, type CorrectionNotice } from "./imported-lease-correction";

const notice = (over: Partial<CorrectionNotice> = {}): CorrectionNotice => ({ persona: "tenant", company: "好房$&代管", place: "大安公寓 5F", currency: "TWD",
  changes: [{ field: "rent", from: 1200000, to: 1350000 }, { field: "endDate", from: "2027-04-30", to: "2027-05-31" }, { field: "dueDay", from: 5, to: 10 }],
  applies: "from", month: "2027-01", ...over });

test("MGT-201-AC6: the tenant's notice names every change, when it counts and whom to ask", () => {
  assert.deepEqual(correctionNoticeText(notice(), "2026", "zh-TW"), { title: "租約內容已更正", lines: ["好房$&代管更正了大安公寓 5F的租約：",
    "月租由 NT$12,000 改為 NT$13,500", "到期日由 2027-04-30 改為 2027-05-31", "每月繳租日由 5 日 改為 10 日",
    "新租金和繳租日從 2027 年 1 月的帳單開始適用。", "如與你簽署的租約不同，請聯絡好房$&代管。"] });
  assert.deepEqual(correctionNoticeText(notice(), "2027", "en").lines.slice(-2),
    ["The new rent and due day applies from the January bill.", "If this differs from the lease you signed, please contact 好房$&代管."]);
  assert.ok(correctionNoticeText(notice({ applies: "first", month: null }), "2026", "zh-TW").lines.includes("新租金和繳租日從第一張帳單開始適用。"));
  assert.equal(correctionNoticeText(notice({ applies: "none", month: null }), "2026", "zh-TW").lines.length, 5);
  const deposit = correctionNoticeText(notice({ changes: [{ field: "deposit", from: 2400000, to: 2000000 }], applies: null, month: null }), "2026", "zh-TW").lines;
  assert.deepEqual(deposit.slice(1), ["押金由 NT$24,000 改為 NT$20,000", "如與你簽署的租約不同，請聯絡好房$&代管。"]);
});

test("MGT-201-AC6: the owner's notice has no line about bills", () => {
  const lines = correctionNoticeText(notice({ persona: "owner", changes: [{ field: "rent", from: 1200000, to: 1350000 }] }), "2026", "zh-TW").lines;
  assert.deepEqual(lines.slice(1), ["月租由 NT$12,000 改為 NT$13,500", "如有疑問，請聯絡好房$&代管。"]);
});

test("MGT-201-AC10: only the tenant sees the replacement amount and deadline, after the bill timing", () => {
  const bill = { month: "2027-01", totalMinor: 6000000, dueOn: "2027-01-12", dueDayFrom: "2027-02" };
  const tenant = notice({ bill });
  assert.deepEqual(correctionNoticeText(tenant, "2026", "zh-TW").lines.slice(-4), [
    "新租金從 2027 年 1 月的帳單開始適用。",
    "新繳租日從 2027 年 2 月的帳單開始適用。",
    "2027 年 1 月的帳單已重新開立，應繳 NT$60,000，請在 2027-01-12 前繳款。原本的帳單已作廢。",
    "如與你簽署的租約不同，請聯絡好房$&代管。",
  ]);
  assert.deepEqual(correctionNoticeText(tenant, "2026", "en").lines.slice(-4), [
    "The new rent applies from the January 2027 bill.",
    "The new due day applies from the February 2027 bill.",
    "Your January 2027 bill was issued again: NT$60,000, due 2027-01-12. The earlier bill was voided.",
    "If this differs from the lease you signed, please contact 好房$&代管.",
  ]);
  // No bill follows: the line about the due day would name a month without a bill.
  assert.deepEqual(correctionNoticeText(notice({ bill: { ...bill, dueDayFrom: null } }), "2026", "zh-TW").lines.slice(-3), [
    "新租金從 2027 年 1 月的帳單開始適用。",
    "2027 年 1 月的帳單已重新開立，應繳 NT$60,000，請在 2027-01-12 前繳款。原本的帳單已作廢。",
    "如與你簽署的租約不同，請聯絡好房$&代管。",
  ]);
  const owner = notice({ persona: "owner", changes: [{ field: "rent", from: 2200000, to: 2000000 }] });
  for (const locale of ["zh-TW", "en"] as const) {
    assert.deepEqual(correctionNoticeText({ ...owner, bill }, "2026", locale), correctionNoticeText(owner, "2026", locale));
  }
  const deposit = notice({ bill: { ...bill, dueDayFrom: null }, changes: [{ field: "deposit", from: 4400000, to: 4000000 }], applies: null, month: null });
  assert.deepEqual(correctionNoticeText(deposit, "2027", "zh-TW").lines.slice(1, -1), [
    "押金由 NT$44,000 改為 NT$40,000",
    "1 月的帳單已重新開立，應繳 NT$60,000，請在 2027-01-12 前繳款。原本的帳單已作廢。",
  ]);
});
