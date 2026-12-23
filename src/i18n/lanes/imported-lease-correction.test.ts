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
