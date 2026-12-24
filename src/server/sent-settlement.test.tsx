import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { OwnerSettlementList } from "../components/v3/topup/entry";
import { SentSettlementView } from "../components/v3/topup/sent";
import { sentSettlement, sentSettlementOf } from "./sent-settlement";
import type { Session } from "./types";

// TEN-48-AC1…AC5, OWN-22-AC1…AC5: what the tenant and the owner read, from the answer app.b011_view gives them. Who may
// read it at all: deposit-settlement-s1c.integration.test.ts.
(globalThis as { React?: typeof React }).React = React;
const LEASE = "10000000-0000-4000-8000-0000000000a1", ID = "10000000-0000-4000-8000-0000000000b1", FILE = "10000000-0000-4000-8000-0000000000f1";
const line = (lineId: string, category: string, amountMinor: string, more: object = {}) => ({ lineId, seq: 1, category, amountMinor, note: null, priorAmountMinor: null, copiedFromLineId: null, sourceLeaseChargeId: "charge-id", evidence: [], ...more });
const evidence = { evidenceId: FILE, assetId: FILE, originLineId: FILE, kind: "settlement_upload", fileName: "private-name.jpg", mime: "image/jpeg", size: 9, createdAt: "2026-11-30T00:00:00Z" };
const version = (versionNo: number, sentAt: string, total: string, lines: object[], removed: object[] = [], deposit = "3600000") => ({ versionNo, receiptSourceRevision: "1", sentAt, depositMinor: deposit, totalMinor: total, refundDueMinor: "0", topupDueMinor: "0", lines, removed });
const answer = (versions: object[], position: object = {}, more: object = {}) => ({ settlementId: ID, leaseId: LEASE, status: "confirmed", currency: "TWD", minorUnit: 2, sentVersion: versions.length, revision: null, agreedDepositMinor: null, versions,
  position: { versionNo: versions.length, depositMinor: "3600000", totalMinor: "0", refundDueMinor: "0", topupDueMinor: "0", refundedMinor: "0", toppedUpMinor: "0", remainingRefundMinor: "0", remainingTopupMinor: "0", ...position },
  refunds: [], topups: [], draft: null, canEdit: false, ...more }) as unknown as Parameters<typeof sentSettlementOf>[0];
const corrected = answer([
  version(1, "2026-11-30T02:05:00Z", "474000", [line("a1", "牆面修補", "300000", { note: "客廳牆面兩處破洞", evidence: [evidence] }), line("a2", "11 月電費尾款", "124000"), line("a3", "清潔費", "50000")]),
  version(2, "2026-11-30T07:20:00Z", "374000", [line("b1", "牆面修補", "250000", { note: "客廳牆面兩處破洞", copiedFromLineId: "a1", evidence: [evidence] }), line("b2", "11 月電費尾款", "124000", { copiedFromLineId: "a2" })],
    [{ lineId: "b3", copiedFromLineId: "a3", category: "清潔費", priorAmountMinor: "50000", removedAt: "2026-11-30T07:00:00Z" }]),
], { totalMinor: "374000", refundDueMinor: "3226000", refundedMinor: "3226000" }, { refunds: [{ amountMinor: "3226000", paidOn: "2026-12-02" }] });
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
const render = (node: React.ReactElement) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");
const has = (body: string, words: string[]) => { for (const w of words) assert.ok(body.includes(w), `${w} | ${body}`); };

test("TEN-48-AC1/AC2, OWN-22-AC1/AC3: deductions, what was corrected, what goes back, what was refunded, every version", () => {
  for (const kind of ["tenant", "owner"] as const) {
    const html = render(<SentSettlementView view={sentSettlementOf(corrected, kind === "owner" ? "信義路 2 樓" : null)} kind={kind} locale="zh-TW" messagesHref={kind === "tenant" ? "/t/messages" : undefined} />), body = text(html);
    has(body, ["退租結算・版本 2", "三方同一版", "牆面修補 已更正客廳牆面兩處破洞原本 NT$3,000佐證 1−NT$2,500", "11 月電費尾款沒有附佐證−NT$1,240",
      "實收押金NT$36,000", "扣款合計NT$3,740", "應退給租客NT$32,260", "已退NT$32,260・12/2",
      "更正紀錄", "版本 2・已更正11/30 15:20「牆面修補」NT$3,000 → NT$2,500「清潔費」已刪除", "版本 111/30 10:05查看"]);
    assert.ok(html.includes(`leaseId=${LEASE}&amp;settlementId=${ID}&amp;versionNo=2&amp;lineId=b1&amp;evidenceId=${FILE}`) && html.includes("versionNo=1&amp;lineId=a1"), "both versions open their own file");
    // Read only, and nothing the company keeps to itself.
    assert.doesNotMatch(html, /<button|<form|<input|private-name|charge-id|屋主退還|直接匯/);
    assert.equal(html.includes('href="/t/messages"'), kind === "tenant");
    has(body, kind === "tenant" ? ["有疑問可以在訊息問管理方。在訊息提問"] : ["退租結算・信義路 2 樓", "這份明細不能在這裡改"]);
  }
});

test("TEN-48-AC4: nothing deducted; and no deposit recorded isn't called a refund", () => {
  const back = sentSettlementOf(answer([version(1, "2026-11-30T02:05:00Z", "0", [])], { refundDueMinor: "3600000", remainingRefundMinor: "3600000" }));
  const body = text(render(<SentSettlementView view={back} kind="tenant" locale="zh-TW" />));
  has(body, ["押金會全額退還", "管理方沒有列扣款。押金 NT$36,000 會退還給你。", "應退給租客NT$36,000", "已退NT$0", "有疑問請聯絡管理方。"]);
  assert.ok(!body.includes("訊息") && !body.includes("更正紀錄"), "a lease that has ended has no conversation");
  has(text(render(<SentSettlementView view={back} kind="owner" locale="zh-TW" />)), ["沒有要扣的款項"]);
  const nothing = sentSettlementOf(answer([version(1, "2026-11-30T02:05:00Z", "0", [], [], "0")], { depositMinor: "0" }));
  for (const kind of ["tenant", "owner"] as const) {
    const said = text(render(<SentSettlementView view={nothing} kind={kind} locale="zh-TW" />));
    has(said, ["沒有收到押金，也沒有要扣的款項。"]); assert.ok(!said.includes("全額退還"));
  }
});

test("MGT-151-AC1/AC2: more deducted than the deposit, with what was paid since", () => {
  const view = sentSettlementOf(answer([version(1, "2026-11-18T02:05:00Z", "2700000", [line("a1", "修繕", "2700000")], [], "2400000")],
    { depositMinor: "2400000", totalMinor: "2700000", topupDueMinor: "300000", toppedUpMinor: "100000", remainingTopupMinor: "200000" }, { topups: [{ amountMinor: "100000", receivedOn: "2026-11-20" }] }));
  for (const kind of ["tenant", "owner"] as const) {
    const body = text(render(<SentSettlementView view={view} kind={kind} locale="zh-TW" />));
    has(body, ["退租結算", "實收押金NT$24,000", "扣款合計NT$27,000", "租客應補NT$3,000", "應補 NT$3,000・已補 NT$1,000", "11/20NT$1,000"]);
    assert.ok(!body.includes("應退給租客") && !body.includes("已退"));
  }
});

test("a malformed answer is an error, never a guess; brand_v3 OFF and other sessions never reach the database", async () => {
  for (const broken of [answer([], {}), { ...corrected, minorUnit: "2" }, answer([version(1, "x", "0", [])]), answer([version(1, "2026-11-30T02:05:00Z", "0", [line("a", "x", "1.5")])])])
    assert.throws(() => sentSettlementOf(broken as never));
  const session = (kind: string) => ({ kind, role: null, orgId: ID, liveOrgId: ID, sessionId: ID, userId: ID, environment: "live" }) as unknown as Session;
  const transaction = (async () => { throw new Error("no transaction expected"); }) as never;
  assert.deepEqual(await sentSettlement(session("tenant"), LEASE, { v3: async () => false, transaction }), { state: "none" });
  for (const kind of ["staff", "vendor"]) assert.deepEqual(await sentSettlement(session(kind), LEASE, { v3: async () => true, transaction }), { state: "forbidden" });
});

test("OWN-22: the owner's way in is a card with one line per settlement, and no card without one", () => {
  const session = { locale: "zh-TW", calendar: "gregorian" } as const;
  assert.equal(render(<OwnerSettlementList rows={[]} session={session} />), "");
  const html = render(<OwnerSettlementList rows={[{ leaseId: LEASE, place: "信義路 2 樓", versionNo: 2, sentAt: "2026-11-29T17:20:00Z" }]} session={session} />);
  assert.ok(html.includes(`href="/o/leases/${LEASE}/settlement"`)); has(text(html), ["退租結算信義路 2 樓版本 2・2026年11月30日"]);
});
