import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { EndedBillsLine, EndedBills } from "../components/v3/tenant/ended-bills";
import { EndedBillsLineV4, EndedBillsV4, NoBillsV4, OwnReportsV4, PastLeasesV4, PastLeaseV4, PastPaymentsFailed } from "../components/v4/tenant-past";
import { TenantPayV4 } from "../components/v4/tenant-pay";
import { tenantLeaseHistoryCopy } from "../i18n/tenant-lease-history";
import { endedLeaseHome } from "../lib/tenant-pay-home";
import type { TenantPayView } from "./b090-tenant-pay";
import type { EndedLeaseBill, EndedLeaseBills } from "./ended-lease-bills-rules";
import type { Client } from "pg";
import { FlowError } from "./errors";
import { signerFileUI3, type SignerReadDeps } from "./esign/signer-ui";
import { paperContractRead3, type PaperContractView } from "./paper-contract-v3";
import type { Session } from "./types";
import type { TenantEndedLeaseDetail, TenantEndedLeaseSummary } from "./tenant-lease-history";

// Brand 4.0, the leases that have ended (hub wave6 te-past-*): the look only. Reads and amounts are tested where they are made.
(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const A = "00000000-0000-4000-8000-0000000000a1", B = "00000000-0000-4000-8000-0000000000b2", t = tenantLeaseHistoryCopy("zh-TW");
const html = (node: React.ReactElement) => renderToStaticMarkup(<AppRouterContext.Provider value={{ push() {} } as never}>{node}</AppRouterContext.Provider>);
const text = (node: React.ReactElement | string) => (typeof node === "string" ? node : html(node)).replace(/<svg[^]*?<\/svg>/g, "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
const links = (page: string) => [...page.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map(m => m[1].replaceAll("&amp;", "&"));
const bill = (over: Partial<EndedLeaseBill> = {}): EndedLeaseBill => ({ leaseId: A, place: "示範大樓 2F A", company: "示範物業", currency: "TWD", balanceMinor: 600_000, pendingMinor: 0, ...over });
const lease = (over: Partial<TenantEndedLeaseSummary> = {}): TenantEndedLeaseSummary => ({ leaseId: A, status: "ended", startsOn: "2025-10-01", endsOn: "2027-09-30", movedOutOn: null, propertyLabel: "示範大樓", unitLabel: "2F", roomLabel: "A",
  archive: { property: false, unit: false, room: false }, ...over });

test("TEN-64 in 4.0: the same rows, the same words and the same ways as 3.0, for every state", () => {
  const lists: EndedLeaseBill[][] = [[bill()], [bill({ pendingMinor: 200_000 })], [bill({ pendingMinor: 600_000 }), bill({ leaseId: B, place: "$& B" })], [bill({ pendingMinor: 200_000, confirmer: "owner" }), bill({ leaseId: B })]];
  const results: EndedLeaseBills[] = [{ state: "unavailable" }, ...lists.flatMap(bills => [{ state: "ready" as const, bills, hasEnded: true }, { state: "ready" as const, bills, hasEnded: true, unreadable: true }])];
  for (const locale of ["zh-TW", "en"] as const) for (const result of results) {
    for (const [now, then] of [[html(<EndedBillsV4 result={result} locale={locale} href="/t" />), html(<EndedBills result={result} locale={locale} href="/t" />)],
      [html(<EndedBillsLineV4 result={result} locale={locale} />), html(<EndedBillsLine result={result} locale={locale} />)]]) {
      // 4.0 has a comma for the dot, and a space beside a number (Design, 2026-12-26).
      assert.equal(text(now).replace(/，等待|, waiting/, m => m[0] === "，" ? "・等待" : " · waiting").replace(" 待繳。", "待繳。").replace(/([A-Z0-9]) 的租約/, "$1的租約"), text(then)); assert.deepEqual(links(now), links(then));
    }
  }
  assert.match(html(<EndedBillsV4 result={results[1]} locale="zh-TW" href="/t" />), /class="b4-st danger">待繳 NT\$6,000</);
  assert.match(html(<EndedBillsV4 result={{ state: "ready", hasEnded: true, bills: [bill({ pendingMinor: 200_000 })] }} locale="zh-TW" href="/t" />), />已回報 NT\$2,000，等待示範物業確認；還差 NT\$4,000</);
  assert.match(html(<EndedBillsLineV4 result={{ state: "ready", hasEnded: true, bills: [bill()] }} locale="zh-TW" />), />示範大樓 2F A 的租約已結束，還有 NT\$6,000 待繳。</);
  assert.equal(text(<NoBillsV4 locale="zh-TW" />), "|目前沒有資料。|查看已結束合約|");
});

test("已結束合約: the list, its pages, empty and failed", () => {
  const page = (result: Parameters<typeof PastLeasesV4>[0]["result"], later = false) => html(<PastLeasesV4 result={result} later={later} locale="zh-TW" calendar="gregorian" />);
  const two = page({ state: "ready", items: [lease(), lease({ leaseId: B, roomLabel: null, endsOn: null, archive: { property: false, unit: true, room: false } })], nextCursor: B });
  assert.equal(text(two), `|${t.title}|示範大樓 2F A|已結束，2025/10/1–2027/9/30|示範大樓 2F|已結束，2025/10/1–無固定結束日期，已封存|下一頁|`);
  assert.deepEqual(links(two), [`/t/history/${A}`, `/t/history/${B}`, `/t/history?after=${B}`]);
  // The contract's own dates stay; the day somebody moved out is one more fact (Design, wave6 8).
  assert.match(page({ state: "ready", items: [lease({ movedOutOn: "2026-12-10" })], nextCursor: null }), />已結束，2025\/10\/1–2027\/9\/30，2026\/12\/10\u00a0搬離</); assert.doesNotMatch(page({ state: "ready", items: [lease({ movedOutOn: "2027-09-30" })], nextCursor: null }), /搬離/); assert.match(page({ state: "ready", items: [lease({ movedOutOn: "2027-10-15" })], nextCursor: null }), /2027\/10\/15\u00a0搬離</);
  assert.equal(text(page({ state: "ready", items: [], nextCursor: null })), `|${t.empty}|`);
  assert.equal(text(page({ state: "ready", items: [], nextCursor: null }, true)), `|${t.title}|${t.emptyPage}|${t.first}|`);
  assert.equal(text(page({ state: "unavailable" })), `|${t.title}|${t.unavailable}|再試一次|`);
});

type Ready = Extract<TenantPayView, { state: "ready" }>;
const pay = (over: Partial<Ready> = {}): Ready => ({ state: "ready", currency: "TWD", pay: { headline: { kind: "paid", month: "2026-11" }, badge: null, owedMinor: null, restMinor: 0, pendingMinor: 0, waiting: null, canReport: false } as unknown as Ready["pay"],
  today: "2026-12-26", lastLast5: null, redo: null, account: null, olderMonths: false, home: endedLeaseHome(A), history: [{ month: "2026-11", reports: [{ id: "r1", status: "confirmed", by: "own", amountMinor: 600_000, currency: "TWD", paidOn: "2026-11-04" }] }] as unknown as Ready["history"], ...over });
const body = (view: Ready) => <TenantPayV4 view={view} locale="zh-TW" company="示範物業" brand="Condola" owner={{ userId: "u", orgId: "o", leaseId: A }} mode={{ report: false, errorKey: undefined, renderId: B }} action={async () => {}} screenshots={false} place="示範大樓 2F A" />;
const detail = (over: object = {}): TenantEndedLeaseDetail => ({ state: "ready", lease: lease(), pdfAvailability: "available", pdfs: [], ...over }) as TenantEndedLeaseDetail;
const one = (props: Partial<Parameters<typeof PastLeaseV4>[0]>) => html(<PastLeaseV4 result={detail()} owing={false} lead={false} settled={false} page={endedLeaseHome(A)} locale="zh-TW" calendar="gregorian" {...props} />);

test("one ended lease, all paid: the place is the only main heading, then the payments, the settlement, the dates and the files", () => {
  const page = one({ settled: true, children: body(pay()), result: detail({ pdfs: [{ id: B, current: true, uploadedAt: "2025-10-01T03:00:00.000000Z", sizeBytes: 1 }] }) });
  assert.equal(page.match(/<h1/g)?.length, 1); assert.match(page, /<h1[^>]*>示範大樓 2F A<\/h1>/); assert.doesNotMatch(page, /已退租・待收|已繳清/);
  const order = ["示範大樓 2F A", "之前的繳款", "退租結算", "合約期間", t.papers].map(word => text(page).indexOf(word)); assert.ok(order.every((at, i) => at > (order[i - 1] ?? -1)), String(order));
  assert.deepEqual(links(page), ["/t/history", `/t/settlement?lease=${A}`, `/t/history/${A}/signed/${B}`]);
});

test("one ended lease with an open bill: the amount is the heading, the place stands above it with 「已退租・待收」", () => {
  const open = pay({ pay: { headline: { kind: "overdue", month: "2026-12", days: 17 }, badge: null, owedMinor: 850_000, restMinor: 850_000, pendingMinor: 0, waiting: null, canReport: true } as unknown as Ready["pay"] });
  const page = one({ owing: true, lead: true, children: body(open) });
  assert.equal(page.match(/<h1/g)?.length, 1); assert.match(page, /<p class="b4-m" data-testid="past-place">示範大樓 2F A<\/p>/); assert.match(page, /b4-st warn"[^>]*>已退租・待收</);
  assert.match(page, new RegExp(`href="${endedLeaseHome(A)}\\?report=1"`)); assert.match(text(page), /\|回報已繳\|/);
});

test("nothing to pay: a stopped bill and a credit are still said, and the place stays the only main heading", () => {
  const none = (state: string, over: Partial<Ready> = {}) => pay({ pay: { headline: { kind: "none", state }, badge: null, owedMinor: null, restMinor: 0, pendingMinor: 0, waiting: null, canReport: false } as unknown as Ready["pay"], ...over });
  const stopped = none("nonpayable", { stopped: [{ month: "2026-12", kind: "written_off", amountMinor: 850_000 }] as unknown as Ready["stopped"] }), said: string[] = [];
  for (const view of [stopped, none("credit"), none("no_invoice")]) {
    const page = one({ children: body(view) }); assert.equal(page.match(/<h1/g)?.length, 1); assert.match(page, /<h1[^>]*>示範大樓 2F A<\/h1>/);
    said.push(/data-testid="past-bill">([^<]+)</.exec(page)?.[1] ?? "");
  }
  assert.ok(said.every(Boolean)); assert.equal(new Set(said).size, 3, said.join());
  assert.match(text(one({ children: body(stopped) })), /已停止向你收取此筆款項/);
});

test("a file has its day, with the time only beside another file of that day, and a credit its amount", () => {
  const file = (id: string, uploadedAt: string, current = false) => ({ id, current, uploadedAt, sizeBytes: 1 });
  const page = text(one({ creditMinor: { amount: 50_000, currency: "TWD" }, result: detail({ pdfs: [file("a", "2025-10-01T17:05:00.000000Z", true), file("b", "2025-10-01T16:30:00.000000Z"), file("c", "2025-09-30T03:00:00.000000Z")] }) }));
  for (const word of ["2025/10/2 01:05|", "2025/10/2 00:30|", "2025/9/30|", "目前抵扣餘額：NT$500|"]) assert.ok(page.includes(word), `${word}: ${page}`);
  assert.doesNotMatch(page, /Asia|年/);
});

test("TEN-64-AC8: an ended lease asks nobody to send a message; a running one does, with the link", () => {
  const draw = (home: string | undefined, withdraw?: string) => html(<TenantPayV4 view={pay({ home, editEnabled: true, account: { kind: "none" } })} locale="zh-TW" company="示範物業" brand="Condola" owner={{ userId: "u", orgId: "o", leaseId: A }}
    mode={{ report: false, errorKey: undefined, renderId: B, withdraw }} action={async () => {}} change={{ edit: async () => {}, withdraw: async () => {} }} screenshots={false} place="示範大樓 2F A" />);
  const ended = draw(endedLeaseHome(A), "r1"), running = draw(undefined, "r1");
  assert.equal(ended.split("已確認。如需更正，請聯絡示範物業。").length, 3, "under the payments, and as the notice"); assert.doesNotMatch(ended, /訊息|\/t\/messages/);
  assert.equal(running.split("已確認。如需更正，請傳訊息給示範物業。").length, 3); assert.doesNotMatch(running, /請聯絡/); assert.equal(links(running).filter(href => href === "/t/messages").length, 2);
  for (const page of [ended, running]) assert.match(page, /管理方尚未提供匯款帳戶，請直接向管理方確認。/);
});

test("the running lease's 繳款 keeps its heading when all is paid", () => {
  assert.match(html(body(pay({ home: undefined }))), /<h1 class="b4-done b4-h1">[^]*已繳清/);
});

test("nothing readable: each failure says so in its place, and the rest of the page stays", () => {
  assert.equal(text(one({ result: { state: "unavailable" } })), `|${t.back}|${t.title}|${t.unavailable}|再試一次|`);
  assert.match(text(one({ children: <PastPaymentsFailed locale="zh-TW" page={endedLeaseHome(A)} /> })), /目前無法取得付款回報與帳單資料，請稍後再試。\|再試一次[^]*合約期間/);
  assert.ok(text(one({ result: detail({ pdfAvailability: "unavailable" }) })).includes(t.papersUnavailable)); assert.ok(text(one({})).includes(t.noPapers));
});

test("lived there without signing: only reports of their own, 撤回 where one waits, and no bill", () => {
  const report = (id: string, status: string, over: object = {}) => ({ id, status, current: { amountMinor: 425_000, currency: "TWD", paidOn: "2026-11-04" }, original: { state: "ready", amountMinor: 425_000, currency: "TWD", paidOn: "2026-11-04" }, submittedAt: "", confirmedAt: null, rejectionReason: null, ...over });
  const data = { state: "ready", reports: [report("r1", "submitted"), report("r2", "confirmed", { original: { state: "ready", amountMinor: 400_000, currency: "TWD", paidOn: "2026-11-03" } }), report("r3", "rejected", { rejectionReason: "金額不符" }), report("r4", "withdrawn")], nextCursor: B,
    bill: { balanceMinor: 999_900 }, monthlyDue: [], lease: {} } as unknown as Parameters<typeof OwnReportsV4>[0]["data"];
  const page = (props: object = {}) => html(<OwnReportsV4 data={data} leaseId={A} locale="zh-TW" calendar="gregorian" later={false} withdraw renderId={B} action={async () => {}} {...props} />);
  const plain = page(); assert.equal(plain.match(/data-testid="tenant-report-withdraw"/g)?.length, 1); assert.ok(links(plain).includes(`/t/history/${A}?withdraw=r1`)); assert.ok(links(plain).includes(`/t/history/${A}?cursor=${B}`));
  for (const word of ["等待確認", "已確認", "未通過", "已撤回", "未通過原因：金額不符", "原始回報：NT$4,000，2026/11/3"]) assert.ok(text(plain).includes(word), word); assert.doesNotMatch(plain, /9,999/);
  assert.doesNotMatch(page({ withdraw: false }), /tenant-report-withdraw/);
  const asked = page({ asked: data.reports[0], error: "錯誤" }); assert.match(asked, new RegExp(`name="paymentId" value="r1"[^]*name="requestId" value="${B}"[^]*name="endedLease" value="${A}"`)); assert.match(text(asked), /撤回此筆回報？[^]*再試一次/);
});

const paperView = { contract: { id: B, signedOn: "2025-09-20", uploadedAt: "2025-09-20T01:00:00Z", uploadedBy: { id: B, name: null }, files: [{ id: "f1", name: "租約.pdf", mime: "application/pdf", size: 1 }] }, legacy: [] } as PaperContractView;
test("the signed contract: there = its link, read failed = said, gone or never there = no link and no error", () => {
  const files = t.papers, none = t.noPapers, failed = t.papersUnavailable, copy = { id: B, current: true, uploadedAt: "2025-10-01T03:00:00.000000Z", sizeBytes: 1 };
  const online = one({ contract: { state: "ready", online: { caseId: "c", versionId: "v" }, paper: null } });
  assert.match(online, /<a class="b4-lease" href="\/api\/esign\/c\/v\?final=1" download=""[^>]*><b>下載已簽署的租約<\/b>/); assert.ok(!online.includes(files) && !online.includes(none), "it doesn't say that there is no file");
  const paper = one({ contract: { state: "ready", online: null, paper: paperView } });
  assert.match(paper, /已簽約（紙本）/); assert.ok(paper.includes(`/api/paper-contract/${A}/f1`)); assert.ok(!paper.includes(none));
  // An older uploaded copy keeps its place beside either.
  assert.ok(one({ contract: { state: "ready", online: { caseId: "c", versionId: "v" }, paper: null }, result: detail({ pdfs: [copy] }) }).includes(`/t/history/${A}/signed/${B}`));
  const broken = one({ contract: { state: "failed" } });
  assert.match(broken, new RegExp(`role="status">${failed}<`)); assert.ok(links(broken).includes(endedLeaseHome(A)), "a way to try again"); assert.ok(!broken.includes(none)); assert.doesNotMatch(broken, /api\/esign|api\/paper-contract/);
  const half = one({ contract: { state: "failed" }, result: detail({ pdfs: [copy] }) }); assert.ok(half.includes(`/signed/${B}`) && half.includes(failed)); assert.equal(half.split(failed).length, 2);
  // Nothing signed in the app, or a file deleted after its retention: the page as it was, and no promise about how long a file stays.
  for (const contract of [{ state: "none" as const }, undefined]) { const page = one({ contract }); assert.ok(page.includes(none)); assert.doesNotMatch(page, /api\/esign|api\/paper-contract|再試一次/); }
  for (const page of [online, paper, broken, half]) assert.doesNotMatch(page, /隨時|永久|一直|always/);
  assert.match(one({ result: detail({ lease: lease({ movedOutOn: "2026-12-10" }) }) }), /<dt>合約期間<\/dt><dd>2025\/10\/1–2027\/9\/30<\/dd><\/div>\s*<div data-testid="past-moved-out"><dt>搬離日<\/dt><dd>2026\/12\/10</);
  assert.doesNotMatch(one({}), /搬離日/);
  // Somebody who stayed longer: the later day is said, the last bill may cover it. The contract's own last day is said once.
  assert.match(one({ result: detail({ lease: lease({ movedOutOn: "2027-10-15" }) }) }), /<dt>搬離日<\/dt><dd>2027\/10\/15<\/dd>/);
  assert.doesNotMatch(one({ result: detail({ lease: lease({ movedOutOn: "2027-09-30" }) }) }), /搬離/);
});

test("the reads behind it tell a missing file from a failed read", async t => {
  t.mock.method(console, "error", () => {});
  const who = { kind: "tenant", role: null, userId: A, sessionId: A, orgId: A, liveOrgId: A, environment: "live", locale: "zh-TW" } as unknown as Session;
  const online = (over: { version?: object | null; status?: string; fails?: unknown; available?: boolean }) => signerFileUI3(who, B, { enabled: () => true, brand: async () => true, available: async () => over.available ?? true,
    flow: { signerLeaseVersion: async () => { if (over.fails) throw over.fails; return over.version === undefined ? { caseId: "c", versionId: "v" } : over.version; }, signerView: async () => ({ caseId: "c", versionId: "v", versionStatus: over.status ?? "completed" }), tasks: async () => [] } as unknown as SignerReadDeps["flow"] });
  assert.deepEqual(await online({}), { state: "ready", caseId: "c", versionId: "v" }); assert.equal((await online({ status: "superseded" })).state, "ready");
  assert.equal((await online({ version: null })).state, "none", "the signing and its file were deleted after their retention");
  for (const over of [{ status: "sent" }, { version: { caseId: "c", versionId: "v", voidedCompany: "示範物業" } }, { available: false }, { fails: new FlowError("errors.forbidden") }]) assert.equal((await online(over)).state, "none", JSON.stringify(over));
  assert.equal((await online({ fails: new Error("synthetic") })).state, "failed");
  const paper = (answer: () => unknown) => paperContractRead3(who, B, { transaction: async (_user, work) => work({ query: async (sql: string) => sql.startsWith("SET LOCAL") || sql.includes("set_config(") ? { rows: [] } : { rows: [{ result: answer(), upload: null }] } } as unknown as Client) });
  assert.equal((await paper(() => ({ status: "ok", contract: null, legacy: [] }))).state, "ready");
  for (const status of ["disabled", "not_found"]) assert.equal((await paper(() => ({ status }))).state, "none", status);
  assert.equal((await paper(() => ({ status: "changed" }))).state, "failed");
  assert.equal((await paper(() => { throw Object.assign(new Error("synthetic"), { code: "42501" }); })).state, "none"); assert.equal((await paper(() => { throw new Error("synthetic"); })).state, "failed");
});
