import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { brandV3TenantPayCopy } from "../i18n/lanes/brand-v3-tenant-pay";
import { billMonths, payHistoryLines, payMonthFacts, tenantPayState, type PayMonthFacts, type PayMonthRow, type PayReport } from "./b090-tenant-pay-rules";
import type { TenantPayView } from "./b090-tenant-pay";
import type { TenantHomeBill, TenantHomeFacts } from "./b090-tenant-home-rules";
import { changeTenantReport, reportChangeArgs, reportChangeOutcome, tenantReportEditEnabledForOrg } from "./b117-report-change";
import { dbCodeOf, retryPaymentRowBusy } from "./domain";
import { FlowError } from "./errors";
import type { Session } from "./types";
import { buildStoredConsent } from "./consent";
import { TenantPayState, TenantPayV3 } from "../components/v3/tenant/pay";
import { readDraft, reportDraftKey, writeDraft } from "../components/v3/tenant/pay-client";

// B-117 R8-REPORT-EDIT. Stories: hub 07-brand/brand-3.0-1113/stories.md TEN-53-AC8, TEN-53-AC9a–c, Round 10 batch 2
// (Q35–Q40); screens RT-PAY-EDIT, RT-PAY-WD, R10-PAY-WD-TEN, R10-PAY-MULTI, R10-PAY-EDIT-CAP. CEO 2026-11-21 16:55 PST: Q5
// sender-only accepted; Q6 brand_v3 + the tenant_report_edit item flag.

type Ready = Extract<TenantPayView, { state: "ready" }>;
const bill = (over: Partial<TenantHomeBill> = {}): TenantHomeBill => ({ state: "due", overdue: false, balanceMinor: 1_850_000, paidMinor: 0, currency: "TWD", ...over });
const facts = (pending: number): TenantHomeFacts => ({ pendingMinor: pending, nextDue: { month: "2026-11", dueOn: "2026-11-05" }, overdue: null, paidMonth: null });
const rep = (id: string, status: PayReport["status"], paidOn: string, amountMinor: number): PayReport => ({ id, status, paidOn, amountMinor, currency: "TWD", rejectionReason: null });
const own = (id: string, amountMinor: number) => ({ id, amountMinor, currency: "TWD", paidOn: "2026-11-02", last5: "12345", reference: "分兩次" });
function month(ym: string, all: PayReport[]): PayMonthFacts {
  const live = all.filter(r => r.status !== "withdrawn" && r.status !== "replaced");
  const counted = all.filter(r => r.status === "submitted" || r.status === "confirmed");
  return { month: ym, count: all.length, countedMinor: counted.reduce((n, r) => n + r.amountMinor, 0), anySubmitted: all.some(r => r.status === "submitted"),
    anyConfirmed: all.some(r => r.status === "confirmed"), newestStatus: all[0].status, newestAmountMinor: all[0].amountMinor, currency: "TWD",
    newestRejectedReason: null, reports: all, newestLiveStatus: live[0]?.status ?? null, newestLiveAmountMinor: live[0]?.amountMinor ?? null };
}
const ready = (pending: number, over: Partial<Ready> = {}): Ready => ({
  state: "ready", currency: "TWD", pay: tenantPayState(bill(), facts(pending), true), today: "2026-11-15", lastLast5: null, redo: null, account: null,
  history: [], olderMonths: false, ownPending: [], editEnabled: true, ...over,
});
const html = (view: Ready) => renderToStaticMarkup(<TenantPayV3 view={view} locale="zh-TW" place="信義路四段 120 號 2 樓" company="安居物業" brand="租多啦" />);
const noop = async () => {};
const owner = { userId: "user-a", orgId: "org-1", leaseId: "lease-1" };
const stateHtml = (view: Ready, mode: Partial<{ edit: string; withdraw: string; errorKey: string }>) => renderToStaticMarkup(<TenantPayState view={view} locale="zh-TW"
  place="P" company="安居物業" brand="租多啦" owner={owner} action={noop} legacy={<p>legacy</p>} change={{ edit: noop, withdraw: noop }}
  mode={{ report: false, errorKey: mode.errorKey, renderId: "00000000-0000-4000-8000-0000000000ff", edit: mode.edit, withdraw: mode.withdraw }} />);

test("TEN-53-AC9a: the reader accepts withdrawn/replaced rows (no more \"unavailable\"), still refuses unknown statuses", () => {
  const row = (over: Partial<PayMonthRow> = {}): PayMonthRow => ({ ym: "2026-11", n: 2, currencies: 1, counted: "0", any_submitted: false, any_confirmed: false,
    newest_status: "withdrawn", newest_amount: "1850000", currency: "TWD", newest_reason: null, newest_live_status: null, newest_live_amount: null, ...over });
  const r = { id: "w", status: "withdrawn", amount: "1850000", currency: "TWD", paid_on: "2026-11-15", rejected_reason: null, ym: "2026-11" };
  const out = payMonthFacts([row()], [r, { ...r, id: "x", status: "replaced", paid_on: "2026-11-14" }]);
  assert.ok(out, "a withdrawn report no longer blanks 繳款");
  assert.deepEqual(out![0].reports.map(x => x.status), ["withdrawn", "replaced"]);
  assert.equal(out![0].newestLiveStatus, null);
  assert.deepEqual(payMonthFacts([row({ newest_live_status: "rejected", newest_live_amount: "1000" })], [])![0].newestLiveStatus, "rejected");
  for (const bad of [row({ newest_status: "deleted" }), row({ newest_live_status: "withdrawn", newest_live_amount: "1" }), row({ newest_status: "confirmed", newest_live_status: null })])
    assert.equal(payMonthFacts([bad], []), null, JSON.stringify(bad));
});

test("Q38 (Q10 resolved): billMonths gives 待繳／逾期未繳／已繳清 per billing month; no bill, no entry", () => {
  const inv = (periodStart: string | null, status: string, balance: number, dueOn: string, total = 100) => ({ status, total, balance, dueOn, periodStart });
  assert.deepEqual(billMonths([inv("2026-11-01", "open", 100, "2026-11-20"), inv("2026-10-01", "partially_paid", 50, "2026-10-05"), inv("2026-09-01", "paid", 0, "2026-09-05"),
    inv("2026-08-01", "draft", 100, "2026-08-05"), inv(null, "open", 100, "2026-07-05"), inv("2026-06-01", "open", 100, "2026-06-05", 0)], "2026-11-15"),
    [{ month: "2026-11", state: "due" }, { month: "2026-10", state: "overdue" }, { month: "2026-09", state: "paid" }]);
});

test("TEN-53-AC9a / Q38: withdrawn and replaced never count or decide a month; an all-withdrawn month keeps the bill's normal status, no amount", () => {
  const lines = payHistoryLines([
    month("2026-11", [rep("w", "withdrawn", "2026-11-15", 1_850_000), rep("e", "replaced", "2026-11-14", 1_800_000)]),
    month("2026-10", [rep("w2", "withdrawn", "2026-10-20", 100), rep("c", "confirmed", "2026-10-05", 1_850_000)]),
    month("2026-09", [rep("w3", "withdrawn", "2026-09-20", 100), rep("r", "rejected", "2026-09-05", 1_000_000)]),
    month("2026-08", [rep("w4", "withdrawn", "2026-08-20", 100)]),
  ], [{ month: "2026-11", state: "overdue" }]);
  assert.deepEqual(lines.map(l => [l.month, l.status, l.amountMinor]), [
    ["2026-11", "bill_overdue", null], ["2026-10", "confirmed", 1_850_000], ["2026-09", "rejected", 1_000_000], ["2026-08", "none", null]]);
  const out = renderToStaticMarkup(<TenantPayV3 view={ready(0, { history: lines })} locale="zh-TW" place="P" company="安居物業" brand="租多啦" />);
  assert.match(out, /<summary><span>11 月<\/span><span class="t-pay-badge t-pay-danger">逾期未繳<\/span><\/summary>/, "Ron's 逾期未繳 (PLT-49); no amount, no NT$0");
  assert.match(out, /<summary><span>8 月<\/span><\/summary>/, "no bill that month: no badge");
  assert.doesNotMatch(out, /NT\$0|已撤回<\/span><\/summary>/, "no month-level 已撤回");
  assert.match(out, /<s class="num">NT\$18,500<\/s><\/span><span class="t-pay-badge t-pay-mute" data-status="withdrawn">已撤回<\/span><p class="t-pay-reason" data-testid="tenant-report-withdrawn">撤回了，不算進已繳。<\/p>/);
  assert.match(out, /<s class="num">NT\$18,000<\/s><\/span><span class="t-pay-badge t-pay-mute" data-status="replaced">已修改<\/span><\/li>/, "已修改, struck, no actions");
});

test("TEN-53-AC8 / Q36: own waiting reports get 修改／撤回; one own report → on the waiting line (as framed); none when the gate is OFF or the report is a co-tenant's", () => {
  const one = html(ready(1_500_000, { ownPending: [own("p1", 1_500_000)], history: payHistoryLines([month("2026-11", [rep("p1", "submitted", "2026-11-02", 1_500_000)])]) }));
  const wait = one.slice(one.indexOf('data-testid="tenant-pay-wait"'), one.indexOf("</p>", one.indexOf('data-testid="tenant-pay-wait"')));
  assert.match(wait, /data-testid="tenant-report-actions" data-report-id="p1">[^]*?href="\/t\/pay\?edit=p1"[^]*?>修改<\/a>[^]*?href="\/t\/pay\?withdraw=p1"[^]*?>撤回<\/a><\/span>$/, "on the waiting line, as framed");
  assert.equal((one.match(/tenant-report-actions/g) ?? []).length, 1, "not repeated on its history line");
  const two = html(ready(1_850_000, { ownPending: [own("p1", 1_000_000), own("p2", 850_000)],
    history: payHistoryLines([month("2026-11", [rep("p1", "submitted", "2026-11-02", 1_000_000), rep("p2", "submitted", "2026-11-01", 850_000), rep("co", "submitted", "2026-11-01", 1)])]) }));
  assert.deepEqual([...two.matchAll(/data-testid="tenant-report-actions" data-report-id="([^"]+)"/g)].map(m => m[1]), ["p1", "p2"], "each own line; never the co-tenant's (Q5 sender only)");
  assert.doesNotMatch(html(ready(1_500_000, { editEnabled: false, ownPending: [own("p1", 1_500_000)] })), /修改|撤回/, "gate OFF: no actions");
  assert.doesNotMatch(html(ready(1_850_000, { ownPending: [own("p1", 1_500_000)] })), /tenant-report-actions/, "the waiting total includes a co-tenant's report");
});

test("Q37: a confirmed report shows 「已經確認了，要更正請傳訊息給{company}。」 in place of 修改／撤回 (gate ON only)", () => {
  const lines = payHistoryLines([month("2026-10", [rep("c", "confirmed", "2026-10-05", 1_850_000)])]);
  assert.match(html(ready(0, { history: lines })), /<p class="t-pay-reason" data-testid="tenant-report-confirmed-line">已經確認了，要更正請傳訊息給安居物業。<\/p>/);
  assert.doesNotMatch(html(ready(0, { history: lines, editEnabled: false })), /已經確認了/);
});

test("Q40 / AC8-2: 修改 opens the TEN-53-AC1 form prefilled, cap = rest + this report, with the report id and a request id", () => {
  const view = ready(1_500_000, { ownPending: [own("p1", 1_000_000)] }); // rest 350,000 + this 1,000,000
  const out = stateHtml(view, { edit: "p1" });
  assert.match(out, /data-testid="tenant-edit-v3" data-report-id="p1"/);
  assert.match(out, /最多 NT\$13,500（還沒回報的部分加上這一筆）。/);
  assert.match(out, /<input type="hidden" name="paymentId" value="p1"\/><input type="hidden" name="requestId" value="00000000-0000-4000-8000-0000000000ff"\/>/);
  assert.match(out, /value="10,000"/); assert.match(out, /value="2026-11-02"/); assert.match(out, /value="12345"/); assert.match(out, /value="分兩次"/);
  assert.equal(brandV3TenantPayCopy("zh-TW").max, "最多 {amount}（還沒回報的部分）。", "the new-report form keeps its line");
  assert.doesNotMatch(stateHtml({ ...view, editEnabled: false }, { edit: "p1" }), /tenant-edit-v3/, "gate OFF ignores ?edit=");
});

test("RT-PAY-WD: the 撤回 sheet words, 確定撤回／取消; a failure keeps the sheet with 「再試一次」", () => {
  const view = ready(1_500_000, { ownPending: [own("p1", 1_500_000)] });
  const sheet = stateHtml(view, { withdraw: "p1" });
  assert.match(sheet, /<h2 id="tenant-withdraw-title">撤回這筆回報？<\/h2><p>撤回後不算數，可以重新回報。<\/p>/);
  assert.match(sheet, /data-testid="tenant-withdraw-confirm">確定撤回<\/button><a class="t-pay-text t-pay-cancel" href="\/t\/pay">取消<\/a>/);
  assert.match(stateHtml(view, { withdraw: "p1", errorKey: "errors.generic" }), /tenant-withdraw-failed[^]*?data-testid="tenant-withdraw-confirm">再試一次</);
});

test("AC8-6: the race answers 「{company}剛確認了這筆，不能再改。」; a stale link to a confirmed report shows the AC8-4 line", () => {
  const lines = payHistoryLines([month("2026-10", [rep("c", "confirmed", "2026-10-05", 1_850_000)])]);
  assert.match(stateHtml(ready(0, { history: lines }), { edit: "c", errorKey: "errors.reportConfirmed" }), /data-testid="tenant-pay-notice">安居物業剛確認了這筆，不能再改。</);
  assert.match(stateHtml(ready(0, { history: lines }), { withdraw: "c" }), /data-testid="tenant-pay-notice">已經確認了，要更正請傳訊息給安居物業。</);
  assert.doesNotMatch(stateHtml(ready(0), { edit: "gone" }), /tenant-pay-notice|tenant-edit-v3/, "anything else: the normal page");
});

test("AC8-7: an edit draft is bound to its report and never restores into another form", () => {
  const edit = { ...owner, reportId: "p1" };
  assert.notEqual(reportDraftKey(edit), reportDraftKey(owner));
  const values = { amount: "1", paidOn: "2026-11-02", last5: "12345", note: "" };
  assert.deepEqual(readDraft(writeDraft(edit, values), edit), values);
  assert.equal(readDraft(writeDraft(edit, values), owner), null);
  assert.equal(readDraft(writeDraft(owner, values), edit), null);
  assert.equal(writeDraft(owner, values), JSON.stringify({ v: 1, userId: "user-a", orgId: "org-1", leaseId: "lease-1", values }), "the new-report draft is unchanged");
});

test("gateway outcomes map to the approved messages; malformed input never reaches the gateway", () => {
  const edit = { kind: "edit" as const, last5: "12345" };
  assert.deepEqual(reportChangeOutcome({ status: "changed", kind: "edit", paymentId: "a", newPaymentId: "b", replayed: true }, edit), { state: "changed", kind: "edit", paymentId: "a", newPaymentId: "b", replayed: true });
  assert.deepEqual(reportChangeOutcome({ status: "changed", kind: "withdraw", paymentId: "a", newPaymentId: null }, edit), { state: "changed", kind: "withdraw", paymentId: "a", newPaymentId: null, replayed: false });
  for (const status of ["rejected", "stale"]) assert.deepEqual(reportChangeOutcome({ status }, edit), { state: "gone" });
  const key = (status: string, input = edit) => { try { reportChangeOutcome({ status }, input); return "none"; } catch (e) { return (e as FlowError).key; } };
  assert.deepEqual([key("confirmed"), key("over_unreported"), key("invalid"), key("invalid", { kind: "edit", last5: "" }), key("disabled"), key("conflict"), key("weird")],
    ["errors.reportConfirmed", "errors.amountOverUnreported", "errors.amount", "errors.last5", "errors.notFound", "errors.generic", "errors.generic"]);
  assert.throws(() => reportChangeOutcome({ status: "changed", kind: "edit", paymentId: "a", newPaymentId: null }, edit));
  const id = "00000000-0000-4000-8000-000000000001";
  assert.deepEqual(reportChangeArgs({ kind: "withdraw", paymentId: id, requestId: id }), { amountMinor: null, paidOn: null, last5: null, reference: null });
  assert.deepEqual(reportChangeArgs({ kind: "edit", paymentId: id, requestId: id, amountMajor: 185.5, paidOn: "2026-11-02", last5: " 12345 ", reference: "" }),
    { amountMinor: 18550, paidOn: "2026-11-02", last5: "12345", reference: null });
  for (const bad of [{ kind: "edit", paymentId: "x", requestId: id }, { kind: "edit", paymentId: id, requestId: id, amountMajor: 0, paidOn: "2026-11-02" },
    { kind: "edit", paymentId: id, requestId: id, amountMajor: 1, paidOn: "11/2" }, { kind: "edit", paymentId: id, requestId: id, amountMajor: 1, paidOn: "2026-11-02", last5: "1234" }, { kind: "move", paymentId: id, requestId: id }])
    assert.equal(reportChangeArgs(bad as never), null, JSON.stringify(bad));
});

const tenant: Session = { kind: "tenant", role: null, orgId: "00000000-0000-4000-8000-000000000001", liveOrgId: "00000000-0000-4000-8000-000000000001", userId: "00000000-0000-4000-8000-000000000002",
  sessionId: "00000000-0000-4000-8000-000000000003", name: "T", email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null,
  consent: buildStoredConsent("signup") } as unknown as Session;

test("CEO Q6: with brand_v3 or tenant_report_edit OFF the gateway is never called and nothing is written", async () => {
  const sql: string[] = [];
  const transaction = (async (_u: string, fn: (c: unknown) => Promise<unknown>) => fn({ query: async (q: string) => { sql.push(q); return { rows: [] }; } })) as never;
  const id = "00000000-0000-4000-8000-000000000009";
  await assert.rejects(changeTenantReport(tenant, { kind: "withdraw", paymentId: id, requestId: id }, { transaction, enabled: async () => false }),
    (e: unknown) => (e as FlowError).key === "errors.notFound");
  assert.ok(!sql.some(q => /b117_change_report|INSERT|UPDATE/.test(q)), sql.join("\n"));
  assert.equal(await tenantReportEditEnabledForOrg(tenant.orgId, async () => true, async () => false), false, "brand_v3 OFF");
  assert.equal(await tenantReportEditEnabledForOrg(tenant.orgId, async () => false, async () => true), false, "item flag OFF");
  assert.equal(await tenantReportEditEnabledForOrg(tenant.orgId, async () => { throw new Error("down"); }, async () => true), false, "lookup failure is OFF");
  assert.equal(await tenantReportEditEnabledForOrg(tenant.orgId, async () => true, async () => true), true);
  await assert.rejects(changeTenantReport({ ...tenant, kind: "staff", role: "admin" } as Session, { kind: "withdraw", paymentId: id, requestId: id }, { transaction }),
    (e: unknown) => (e as FlowError).key === "errors.forbidden");
});

test("design note §3.4: retryPaymentRowBusy re-runs only on 55P03, at most 3 attempts, then the original error", async () => {
  const busy = Object.assign(new FlowError("errors.generic"), { cause: { code: "55P03" } });
  let n = 0;
  assert.equal(await retryPaymentRowBusy(async () => { if (++n < 3) throw busy; return "ok"; }, [0, 0]), "ok");
  assert.equal(n, 3);
  n = 0;
  await assert.rejects(retryPaymentRowBusy(async () => { n++; throw busy; }, [0, 0]), (e: unknown) => e === busy);
  assert.equal(n, 3);
  n = 0;
  const other = Object.assign(new Error("x"), { code: "23505" });
  await assert.rejects(retryPaymentRowBusy(async () => { n++; throw other; }, [0, 0]), (e: unknown) => e === other);
  assert.equal(n, 1);
  const b009 = new Error("Bank matching unavailable");
  Object.defineProperty(b009, "dbCode", { value: "55P03", enumerable: false });
  assert.equal(dbCodeOf(b009), "55P03");
  assert.equal(JSON.stringify(b009), "{}", "the carried code is never serialized");
  // The tenant writer retries its idempotent call with the same request id.
  const requests: unknown[] = [];
  let calls = 0;
  const transaction = (async (_u: string, fn: (c: unknown) => Promise<unknown>) => {
    if (++calls === 1) throw busy;
    return fn({ query: async (q: string, args?: unknown[]) => { if (q.includes("b117_change_report")) { requests.push(args?.[4]); return { rows: [{ result: { status: "changed", kind: "withdraw", paymentId: "p", newPaymentId: null } }] }; } return { rows: [] }; } });
  }) as never;
  const id = "00000000-0000-4000-8000-000000000009";
  assert.equal((await changeTenantReport(tenant, { kind: "withdraw", paymentId: id, requestId: id }, { transaction, enabled: async () => true, waits: [0, 0] })).state, "changed");
  assert.deepEqual(requests, [id]);
});
