import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import { leaseOpenHref } from "../lib/lease-open";
import { OwnerSettlementList, sentSettlementHref } from "../components/v3/topup/entry";
import { SentSettlementNone, SentSettlementView } from "../components/v3/topup/sent";
import { sentSettlement, sentSettlementOf } from "./sent-settlement";
import type { Session } from "./types";

// TEN-48-AC1…AC5, OWN-22-AC1…AC5: what the tenant and the owner read, from the answer app.b011_view gives them. Who may
// read it at all: deposit-settlement-s1c.integration.test.ts.
(globalThis as { React?: typeof React }).React = React;
const LEASE = "10000000-0000-4000-8000-0000000000a1", ID = "10000000-0000-4000-8000-0000000000b1", FILE = "10000000-0000-4000-8000-0000000000f1", FIRM = "範例物業";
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
    const html = render(<SentSettlementView view={sentSettlementOf(corrected, FIRM, kind === "owner" ? "信義路 2 樓" : null)} kind={kind} locale="zh-TW" messagesHref={kind === "tenant" ? "/t/messages" : undefined} />), body = text(html);
    has(body, ["退租結算・版本 2", "三方同一版", "牆面修補 已更正客廳牆面兩處破洞原本 NT$3,000佐證 1−NT$2,500", "11 月電費尾款沒有附佐證−NT$1,240",
      "實收押金NT$36,000", "扣款合計−NT$3,740", "應退給租客NT$32,260", "已退NT$32,260・12/2",
      "更正紀錄", "版本 2・已更正11/30 15:20「牆面修補」NT$3,000 → NT$2,500「清潔費」已刪除", "版本 111/30 10:05查看收合", "扣款合計−NT$4,740應退給租客NT$31,260"]);
    assert.ok(html.includes(`leaseId=${LEASE}&amp;settlementId=${ID}&amp;versionNo=2&amp;lineId=b1&amp;evidenceId=${FILE}`) && html.includes("versionNo=1&amp;lineId=a1"), "both versions open their own file");
    // Read only, and nothing the company keeps to itself.
    assert.doesNotMatch(html, /<button|<form|<input|private-name|charge-id|屋主退還|直接匯/);
    assert.equal(html.includes('href="/t/messages"'), kind === "tenant");
    has(body, kind === "tenant" ? ["如有疑問，請傳訊息給範例物業。在訊息提問"] : ["退租結算・信義路 2 樓", "此份結算僅供查看。如有疑問，請聯絡範例物業。"]);
  }
});

test("TEN-48-AC4: nothing deducted; and no deposit recorded isn't called a refund", () => {
  const back = sentSettlementOf(answer([version(1, "2026-11-30T02:05:00Z", "0", [])], { refundDueMinor: "3600000", remainingRefundMinor: "3600000" }), FIRM);
  const body = text(render(<SentSettlementView view={back} kind="tenant" locale="zh-TW" />));
  has(body, ["押金會全額退還", "範例物業沒有列扣款，應退押金為 NT$36,000。", "扣款合計NT$0應退給租客NT$36,000", "已退NT$0", "如有疑問，請聯絡範例物業。"]);
  assert.ok(!body.includes("訊息") && !body.includes("更正紀錄"), "a lease that has ended has no conversation");
  has(text(render(<SentSettlementView view={back} kind="owner" locale="zh-TW" />)), ["押金會全額退還範例物業沒有列扣款，應退押金為 NT$36,000。"]);
  const nothing = sentSettlementOf(answer([version(1, "2026-11-30T02:05:00Z", "0", [], [], "0")], { depositMinor: "0" }), FIRM);
  for (const [kind, href, end] of [["tenant", "/t/messages", "如果你付過押金，請傳訊息給範例物業。"], ["tenant", undefined, "如果你付過押金，請聯絡範例物業。"], ["owner", undefined, "如有疑問，請聯絡範例物業。"]] as const) {
    const said = text(render(<SentSettlementView view={nothing} kind={kind} locale="zh-TW" messagesHref={href} />));
    has(said, [`範例物業沒有收到押金的紀錄，也沒有列扣款。${end}`]); assert.ok(!said.includes("全額退還"));
    assert.equal(said.split("範例物業").length, 3, "said once"); assert.equal(said.includes("在訊息提問"), Boolean(href));
  }
});

test("MGT-151-AC1/AC2: more deducted than the deposit, with what was paid since", () => {
  const view = sentSettlementOf(answer([version(1, "2026-11-18T02:05:00Z", "2700000", [line("a1", "修繕", "2700000")], [], "2400000")],
    { depositMinor: "2400000", totalMinor: "2700000", topupDueMinor: "300000", toppedUpMinor: "100000", remainingTopupMinor: "200000" }, { topups: [{ amountMinor: "100000", receivedOn: "2026-11-20" }] }), FIRM);
  for (const kind of ["tenant", "owner"] as const) {
    const body = text(render(<SentSettlementView view={view} kind={kind} locale="zh-TW" />));
    has(body, ["退租結算", "實收押金NT$24,000", "扣款合計−NT$27,000", "租客應補NT$3,000", "應補 NT$3,000・已補 NT$1,000", "11/20NT$1,000"]);
    assert.ok(!body.includes("應退給租客") && !body.includes("已退") && !body.includes("租客已補"));
  }
});

test("MGT-236-AC14: a voided entry is crossed out for the tenant and the owner; its reason and name never reach the page", () => {
  const view = sentSettlementOf(answer([version(1, "2026-11-18T02:05:00Z", "2700000", [line("a1", "修繕", "2700000")], [], "2400000")],
    { depositMinor: "2400000", totalMinor: "2700000", topupDueMinor: "300000", remainingTopupMinor: "300000" }, { topups: [{ amountMinor: "3000000", receivedOn: "2026-11-20", voided: true }] }), FIRM);
  assert.deepEqual(view.topups, [{ amountMinor: "3000000", on: "2026-11-20", voided: true }]);
  for (const [locale, mark] of [["zh-TW", "已作廢"], ["en", "Voided"]] as const) for (const kind of ["tenant", "owner"] as const) {
    const html = render(<SentSettlementView view={view} kind={kind} locale={locale} />);
    assert.ok(html.includes(`<s class="num">NT$30,000</s> ${mark}`)); assert.ok(text(html).includes("NT$3,000")); assert.doesNotMatch(text(html), /原因|Reason/);
  }
  assert.throws(() => sentSettlementOf(answer([version(1, "2026-11-18T02:05:00Z", "0", [])], {}, { topups: [{ amountMinor: "1", receivedOn: "2026-11-20", voided: { reason: "x" } }] }), FIRM));
});

test("MGT-151: what the tenant paid on top goes back too, in rows that add up; what is still owed stays said", () => {
  const shown = (versions: object[], position: object, topup: string, refunds: object[] = []) => {
    const [tenant, owner] = (["tenant", "owner"] as const).map(kind => text(render(<SentSettlementView kind={kind} locale="zh-TW"
    view={sentSettlementOf(answer(versions, position, { refunds, topups: [{ amountMinor: topup, receivedOn: "2026-11-20" }] }), FIRM)} />)));
    assert.equal(tenant.split("如有疑問")[0], owner.split("此份結算")[0], "the same for both"); return tenant;
  };
  const first = version(1, "2026-11-18T02:05:00Z", "2700000", [line("a1", "修繕", "2700000")], [], "2400000");
  const over = shown([first], { depositMinor: "2400000", totalMinor: "2700000", topupDueMinor: "300000", toppedUpMinor: "350000", remainingRefundMinor: "50000" }, "350000");
  has(over, ["實收押金NT$24,000扣款合計−NT$27,000租客已補NT$3,50011/20NT$3,500應退給租客NT$500已退NT$0"]); assert.ok(!over.includes("應補"));
  const lower = shown([first, version(2, "2026-11-25T02:05:00Z", "2000000", [line("b1", "修繕", "2000000", { copiedFromLineId: "a1" })], [], "2400000")],
    { depositMinor: "2400000", totalMinor: "2000000", refundDueMinor: "400000", toppedUpMinor: "300000", remainingRefundMinor: "700000" }, "300000");
  has(lower, ["扣款合計−NT$20,000租客已補NT$3,00011/20NT$3,000應退給租客NT$7,000已退NT$0"]); assert.ok(!lower.split("更正紀錄")[0].includes("應補"));
  // The same with a part refunded already.
  const part = shown([first, version(2, "2026-11-25T02:05:00Z", "2000000", [line("b1", "修繕", "2000000", { copiedFromLineId: "a1" })], [], "2400000")],
    { depositMinor: "2400000", totalMinor: "2000000", refundDueMinor: "400000", toppedUpMinor: "300000", refundedMinor: "400000", remainingRefundMinor: "300000" }, "300000", [{ amountMinor: "400000", paidOn: "2026-11-26" }]);
  has(part, ["實收押金NT$24,000扣款合計−NT$20,000租客已補NT$3,00011/20NT$3,000應退給租客NT$7,000已退NT$4,000・11/26"]);
  // The whole deposit was refunded, then a correction added a deduction and the tenant pays it back, in part or in full.
  const again = (total: string, paid: string, remaining: string) => text(render(<SentSettlementView kind="tenant" locale="zh-TW" view={sentSettlementOf(answer([version(1, "2026-11-18T02:05:00Z", total, [line("a1", "修繕", total)], [], "1000000")],
    { depositMinor: "1000000", totalMinor: total, refundDueMinor: String(Math.max(0, 1000000 - Number(total))), topupDueMinor: String(Math.max(0, Number(total) - 1000000)), refundedMinor: "1000000", toppedUpMinor: paid, remainingTopupMinor: remaining },
    { refunds: [{ amountMinor: "1000000", paidOn: "2026-11-19" }], topups: paid === "0" ? [] : [{ amountMinor: paid, receivedOn: "2026-11-20" }] }), FIRM)} />));
  has(again("300000", "0", "300000"), ["應退給租客NT$7,000已退NT$10,000・11/19應補 NT$3,000・已補 NT$0"]);
  has(again("300000", "100000", "200000"), ["租客已補NT$1,00011/20NT$1,000應退給租客NT$8,000已退NT$10,000・11/19應補 NT$3,000・已補 NT$1,000"]);
  const settled = again("300000", "300000", "0"); has(settled, ["租客已補NT$3,00011/20NT$3,000應退給租客NT$10,000已退NT$10,000・11/19"]); assert.ok(!settled.includes("應補"));
  has(again("1200000", "1100000", "100000"), ["應退給租客NT$9,000已退NT$10,000・11/19應補 NT$12,000・已補 NT$11,000"]);
  has(again("1200000", "100000", "1100000"), ["租客應補NT$2,000已退NT$10,000・11/19應補 NT$12,000・已補 NT$1,000"]);
});

test("TEN-48-AC2, OWN-22-AC3: a correction says everything it changed: a new deduction, the deposit, a text or a file", () => {
  const view = sentSettlementOf(answer([
    version(1, "2026-11-30T02:05:00Z", "350000", [line("a1", "牆面修補", "300000", { evidence: [evidence] }), line("a2", "清潔", "50000")]),
    version(2, "2026-11-30T07:20:00Z", "400000", [line("b1", "牆面修補", "300000", { copiedFromLineId: "a1" }), line("b2", "清潔費", "50000", { copiedFromLineId: "a2" }), line("b3", "電費", "50000")], [], "3500000"),
    version(3, "2026-12-01T07:20:00Z", "400000", [line("c1", "牆面修補", "300000", { copiedFromLineId: "b1" }), line("c2", "清潔費", "50000", { copiedFromLineId: "b2" }), line("c3", "電費", "50000", { copiedFromLineId: "b3" })], [], "3500000"),
  ], { depositMinor: "3500000", totalMinor: "400000", refundDueMinor: "3100000", remainingRefundMinor: "3100000" }), FIRM);
  const body = text(render(<SentSettlementView view={view} kind="owner" locale="zh-TW" />));
  has(body, ["版本 2・已更正11/30 15:20「實收押金」NT$36,000 → NT$35,000「清潔」 → 「清潔費」「牆面修補」的說明或佐證已更正「電費」已新增，NT$500查看"]);
  assert.deepEqual(view.versions.map(v => [v.versionNo, v.added.length, v.priorDepositMinor, v.lines.filter(l => l.corrected).length]), [[3, 0, null, 0], [2, 1, "3600000", 2], [1, 0, null, 0]]);
});

test("a malformed answer is an error, never a guess; brand_v3 OFF and other sessions never reach the database", async () => {
  for (const broken of [answer([], {}), { ...corrected, minorUnit: "2" }, answer([version(1, "x", "0", [])]), answer([version(1, "2026-11-30T02:05:00Z", "0", [line("a", "x", "1.5")])])])
    assert.throws(() => sentSettlementOf(broken as never, FIRM));
  const session = (kind: string) => ({ kind, role: null, orgId: ID, liveOrgId: ID, sessionId: ID, userId: ID, environment: "live" }) as unknown as Session;
  const transaction = (async () => { throw new Error("no transaction expected"); }) as never;
  assert.deepEqual(await sentSettlement(session("tenant"), LEASE, { v3: async () => false, transaction }), { state: "off" });
  for (const kind of ["staff", "vendor"]) assert.deepEqual(await sentSettlement(session(kind), LEASE, { v3: async () => true, transaction }), { state: "forbidden" });
});

test("OWN-22: the owner's way in is a card with one line per settlement, and no card without one", () => {
  const session = { locale: "zh-TW", calendar: "gregorian" } as const;
  assert.equal(render(<OwnerSettlementList rows={[]} session={session} />), "");
  const html = render(<OwnerSettlementList rows={[{ leaseId: LEASE, place: "信義路 2 樓", leftOn: "2026-11-30" }]} session={session} />);
  assert.ok(html.includes(`href="/o/leases/${LEASE}/settlement"`)); has(text(html), ["退租結算信義路 2 樓2026年11月30日 搬離"]); assert.ok(!html.includes("看全部"));
  const many = render(<OwnerSettlementList rows={Array.from({ length: 7 }, (_, i) => ({ leaseId: `${LEASE.slice(0, -1)}${i}`, place: `${i} 樓`, leftOn: "2026-11-30" }))} session={session} />);
  const [first, rest] = many.split("<details");
  assert.equal(first.split("<li").length - 1, 5); assert.equal(rest.split("<li").length - 1, 2, "no older one gets lost"); has(text(rest), ["看全部"]);
  assert.match(text(render(<SentSettlementNone firm={FIRM} locale="zh-TW" />)), /^退租結算尚無退租結算。範例物業送出結算後，會顯示在此處。$/);
});

// The tenant's page: the lease in the address is the one shown, whichever is chosen; only a running one has a conversation.
test("TEN-48: the page shows the lease its address names, and asks its own company", async () => {
  const req = createRequire(import.meta.url), OTHER = LEASE.replace(/1$/, "2"), COMPANY = ID.replace(/1$/, "9");
  const code = ts.transpileModule(readFileSync("src/app/t/settlement/page.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const open = async (query: { lease?: string | string[]; opened?: string }, state: { chosen?: string | null; running?: { lease_id: string; org_id: string }[]; kind?: string; v3?: boolean } = {}) => {
    const went = (to: string) => { throw new Error(to); }, running = state.running ?? [{ lease_id: LEASE, org_id: ID }];
    const session = { kind: state.kind ?? "tenant", orgId: ID, leaseId: state.chosen ?? null };
    const mocks: Record<string, unknown> = {
      "next/navigation": { notFound: () => went("404") }, "@/components/v3/topup/page": { TopupPage: "topup-page" }, "@/components/v3/topup/entry": { sentSettlementHref },
      "@/lib/lease-open": { leaseOpenHref, openLeaseCompany: (s: typeof session, l: { lease_id: string; org_id: string }, page: string) => { if (l.org_id !== s.orgId && l.lease_id !== s.leaseId) went(`open ${page}`); } },
      "@/lib/tenant-lease": { selectedLease: async () => ({ session, lease: running[0] ?? null }) }, "@/server/queries": { tenantLeases: async () => running },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => state.v3 ?? true }, "@/server/consent-gate": { requireCurrentConsent: async () => null },
      "@/server/repair-rules": req("./repair-rules"), "@/server/session": { getSession: async () => session },
    };
    const exports: { default?: (p: object) => Promise<React.ReactElement<{ children: React.ReactElement<{ leaseId: string; messagesHref?: string }>[] }>> } = {};
    new Function("require", "exports", code)((name: string) => mocks[name] ?? req(name), exports);
    try { const { leaseId, messagesHref } = (await exports.default!({ searchParams: Promise.resolve(query) })).props.children[1].props; return [leaseId, messagesHref]; }
    catch (error) { return (error as Error).message; }
  };
  assert.deepEqual(await open({ lease: LEASE }, { chosen: LEASE }), [LEASE, "/t/messages"]);
  // Another lease is chosen: the message goes to the company of this one.
  assert.deepEqual(await open({ lease: LEASE }, { chosen: OTHER }), [LEASE, leaseOpenHref(LEASE, "/t/messages")]);
  assert.deepEqual(await open({ lease: OTHER }, { chosen: LEASE }), [OTHER, undefined], "a lease that has ended has no conversation");
  assert.equal(await open({ lease: LEASE }, { running: [{ lease_id: LEASE, org_id: COMPANY }] }), `open ${sentSettlementHref(LEASE)}`);
  assert.deepEqual(await open({}, { chosen: LEASE }), [LEASE, "/t/messages"]);
  for (const bad of [open({ lease: "x" }), open({ lease: [LEASE, OTHER] }), open({}, { running: [] }), open({ lease: LEASE }, { kind: "owner" }), open({ lease: LEASE }, { v3: false })]) assert.equal(await bad, "404");
});
