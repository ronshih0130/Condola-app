import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { DepositView, type ReceiptView } from "../components/v3/deposit/deposit";
import { ConfirmedLine } from "../components/v3/m/money/confirmed-line";
import { PayConfirmDrawer, moneyConfirmBannerError } from "../components/v3/m/money/confirm-panel";
import type { Locale } from "../i18n";
import type { PayConfirmPanel } from "./b057-pay-confirm";
import { confirmedHref, confirmedPayment, type ConfirmedPayment } from "./mgt195-after-confirm";
import { confirmPlanOn } from "./mgt195-confirm-plan";
import { planPaymentAllocation } from "./payment-allocation";
import type { Session } from "./types";

// MGT-195-AC1…AC3. Synthetic data, no database.
const id = "00000000-0000-4000-8000-000000000195";
const session: Session = { userId: id, sessionId: id, orgId: id, liveOrgId: id, environment: "live", kind: "staff", role: "manager",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "陳先生", email: "" };
const back = "/m/payments?month=2027-01&tab=yours";
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|").replace(/\u00a0/g, " ");
type Line = { invoice: string; charge_type: string; description: string | null; amount: string };
const line = (invoice: string, charge_type: string, amount: string, description = charge_type): Line => ({ invoice, charge_type, description, amount });
const planOf = (amount: string, invoices: Parameters<typeof planPaymentAllocation>[1], lines: Line[]) =>
  confirmPlanOn({ query: async () => ({ rows: lines }) } as never, id, { id, amount_minor: amount }, invoices);
const first = { id: "jan", balance_minor: "3600000", period_start: "2027-01-01" };
const firstLines = [line("jan", "rent", "1200000"), line("jan", "deposit", "2400000")];
const drawer = (extra: Partial<Extract<PayConfirmPanel, { state: "ready" }>>, options: { reject?: boolean; error?: string; locale?: Locale } = {}) =>
  renderToStaticMarkup(<AppRouterContext.Provider value={router as never}><PayConfirmDrawer session={{ ...session, locale: options.locale ?? "zh-TW" }}
    panel={{ state: "ready", id, status: "submitted", amountMinor: "3600000", currency: "TWD", paidOn: "2026-12-22", last5: "54321", note: null, place: "民生 3F", tenant: "王小明", ...extra }}
    closeHref={back} retryHref={`${back}&confirm=${id}`} returnTo={back} error={options.error} action={async () => {}}
    reject={options.reject ? { doneHref: `${back}&done=rejected` } : undefined} /></AppRouterContext.Provider>);

test("MGT-195-AC1: one bill shows its month and every line before the amount, in both forms of the panel", async () => {
  const plan = (await planOf("3600000", [first], firstLines))!;
  for (const reject of [false, true]) {
    const html = drawer({ plan }, { reject });
    assert.match(text(html), /\|帳單\|1 月\|包含\|租金 NT\$12,000、押金 NT\$24,000\|金額\|NT\$36,000\|/);
    assert.doesNotMatch(html, /應繳/, "the amount covers the bill");
    assert.match(html, new RegExp(`name="confirmPlan" value="${plan.version}"`));
  }
  assert.match(text(drawer({ plan }, { locale: "en" })), /\|Bill\|January\|Includes\|Rent NT\$12,000, Security deposit NT\$24,000\|/);
});

test("MGT-195-AC1 with MGT-200-AC1: the bills stand before the amount, and the late-payment line under the date", async () => {
  const plan = (await planOf("3600000", [first], firstLines))!;
  for (const reject of [false, true]) assert.match(text(drawer({ plan, paidOn: "2026-11-28", reportMonth: "2026-12" }, { reject })),
    /\|帳單\|1 月\|包含\|租金 NT\$12,000、押金 NT\$24,000\|金額\|NT\$36,000\|繳款日期\|[^|]+\|11 月的屋主報表不會再變動。請照實填寫日期，此筆款項會計入 12 月的報表。\|/);
});

test("MGT-195-AC1: several bills each show what they get; 應繳 shows only when the amount doesn't cover them", async () => {
  const december = { id: "dec", balance_minor: "300000", period_start: "2026-12-01" };
  const lines = [line("dec", "utility", "300000", "電費 11/1–11/30"), ...firstLines];
  const exact = (await planOf("3900000", [december, first], lines))!;
  assert.match(text(drawer({ plan: exact, amountMinor: "3900000" })), /\|帳單\|12 月，NT\$3,000\|包含\|電費 NT\$3,000\|帳單\|1 月，NT\$36,000\|包含\|租金 NT\$12,000、押金 NT\$24,000\|金額\|NT\$39,000\|/);
  const short = (await planOf("3600000", [december, first], lines))!;
  assert.match(text(drawer({ plan: short })), /\|帳單\|1 月，NT\$33,000\|包含\|租金 NT\$12,000、押金 NT\$24,000\|應繳\|NT\$39,000\|金額\|NT\$36,000\|/);
  // A later bill that this payment doesn't reach is neither shown nor part of the version.
  const later = { id: "feb", balance_minor: "1200000", period_start: "2027-02-01" };
  assert.equal((await planOf("3900000", [december, first, later], lines))!.version, exact.version);
  assert.notEqual(short.version, exact.version);
});

test("MGT-195-AC1: a partly paid bill lists what is left; a line with its own name keeps it, a stored type never shows", async () => {
  const plan = (await planOf("2450000", [{ ...first, balance_minor: "2450000" }], [...firstLines, line("jan", "add_on", "50000", "停車費")]))!;
  assert.deepEqual(plan.bills[0].items.map(item => [item.chargeType, item.amountMinor]), [["deposit", 2400000], ["add_on", 50000]]);
  assert.match(text(drawer({ plan, amountMinor: "2450000" })), /包含\|押金 NT\$24,000、停車費 NT\$500\|/);
  const raw = (await planOf("50000", [{ ...first, balance_minor: "50000" }], [line("jan", "add_on", "50000")]))!;
  assert.match(text(drawer({ plan: raw, amountMinor: "50000" })), /包含\|附加費用 NT\$500\|/);
});

test("MGT-195-AC1: without a possible plan the panel shows no bill; a changed plan is said in the panel, not above the list", async () => {
  assert.equal(await planOf("3600001", [first], firstLines), null);
  assert.equal(await planOf("100", [], []), null);
  for (const reject of [false, true]) {
    const html = drawer({}, { reject });
    assert.doesNotMatch(html, />帳單</);
    assert.match(html, /name="confirmPlan" value="none"/, "showing no bill is said too");
  }
  const panel = { state: "ready", status: "submitted" } as PayConfirmPanel;
  assert.equal(moneyConfirmBannerError(session, panel, "errors.paymentPlanChanged"), undefined);
  for (const reject of [false, true]) assert.match(drawer({}, { reject, error: "errors.paymentPlanChanged" }), /role="alert">此筆已有變動，請重新整理後查看。</);
});

test("MGT-195-AC2: the list stays while other payments wait and it still has a row, otherwise it moves to 全部 of the same month", async () => {
  const go = (tab: string, attachedCount: number, count = 0, proxied = false, close = "") => confirmedHref(session, `/m/payments?month=2027-01&tab=${tab}${close}`, id, proxied, {
    reports: (async (_s: Session, input: { month: string }) => { assert.equal(input.month, "2027-01"); return { state: "ready", attachedCount, yourTurn: attachedCount + 1 }; }) as never,
    bills: (async (_s: Session, input: { status: string }) => ({ state: "ready", counts: { [input.status]: count } })) as never });
  const to = (tab: string, rest = `&confirmed=${id}`) => `/m/payments?month=2027-01&tab=${tab}${rest}`;
  assert.equal(await go("yours", 1), to("yours"));
  assert.equal(await go("yours", 0), to("all"));
  assert.equal(await go("needs_reported", 2, 1), to("needs_reported"));
  assert.equal(await go("needs_reported", 2, 0), to("all"), "the other payments aren't in this list");
  assert.equal(await go("overdue", 1, 3), to("overdue"));
  assert.equal(await go("overdue", 1, 0), to("all"));
  assert.equal(await go("overdue", 0, 3), to("all"));
  assert.equal(await go("all", 0), to("all"));
  assert.equal(await go("yours", 0, 0, true, "&close=2026-12"), to("all", `&close=2026-12&proxyDone=${id}`));
  const failing = (async () => { throw new Error("read"); }) as never;
  assert.equal(await confirmedHref(session, back, id, false, { reports: failing }), to("all"));
});

const paid: ConfirmedPayment = { leaseId: id, tenant: "王小明", amountMinor: "3600000", currency: "TWD", month: "2027-01", deposit: null };
const say = (extra: Partial<ConfirmedPayment>, props: { locale?: Locale; proxied?: boolean } = {}) =>
  renderToStaticMarkup(<ConfirmedLine payment={{ ...paid, ...extra }} locale={props.locale ?? "zh-TW"} proxied={props.proxied} />);

test("MGT-195-AC2/AC3: the adopted sentences, with the button only for a lease that can take a record", () => {
  assert.equal(text(say({})), "|已確認王小明 1 月的繳款，NT$36,000。|");
  assert.equal(text(say({ month: null })), "|已確認王小明的繳款，NT$36,000。|");
  assert.equal(text(say({}, { locale: "en" })), "|王小明&#x27;s payment for January is confirmed: NT$36,000.|");
  const deposit = { amountMinor: "2400000", recordedMinor: "0", canRecord: true };
  assert.match(text(say({ deposit })), /NT\$36,000。\|這張帳單包含押金 NT\$24,000，尚未記錄收到押金。\|記錄收到押金\|/);
  assert.match(say({ deposit }), new RegExp(`href="/m/leases/${id}/deposit"`));
  assert.match(text(say({ deposit: { ...deposit, recordedMinor: "1000000" } })), /這張帳單包含押金 NT\$24,000，目前只記錄收到 NT\$10,000。/);
  assert.match(text(say({ deposit }, { locale: "en" })), /NT\$36,000\.\|This bill includes a security deposit of NT\$24,000 that hasn&#x27;t been recorded as received\.\|Record security deposit\|/);
  assert.match(text(say({ deposit: { ...deposit, recordedMinor: "1000000" } }, { locale: "en" })), /This bill includes a security deposit of NT\$24,000; only NT\$10,000 is recorded as received\./);
  const without = say({ deposit: { ...deposit, canRecord: false } });
  assert.match(without, /尚未記錄收到押金。/); assert.doesNotMatch(without, /<a /);
  assert.doesNotMatch(say({ deposit }, { proxied: true }), /已確認/); assert.match(say({ deposit }, { proxied: true }), /這張帳單包含押金/);
  assert.equal(say({}, { proxied: true }), "");
});

test("MGT-195-AC3: no line for a deposit that is recorded in full, when 押金 is off, or when its reader has no answer", async () => {
  const row = { leaseId: id, tenant: "王小明", amountMinor: "3600000", currency: "TWD", months: ["2027-01"], deposit: "2400000" };
  const read = (answer: object, over: object = {}) => confirmedPayment(session, id, {
    transaction: (async () => ({ ...row, ...over })) as never, receipts: (async () => answer) as never });
  // MGT-224: the reader says itself how much of the bill's deposit is recorded and how much isn't.
  const ready = (amountMinor: string, state = "active") => ({ status: "ready", amountMinor, lease: { state },
    billDeposit: { recordedMinor: amountMinor, unrecordedMinor: String(2400000 - Number(amountMinor)), openMinor: "0", rest: false } });
  assert.deepEqual((await read(ready("1000000")))?.deposit, { amountMinor: "2400000", recordedMinor: "1000000", canRecord: true });
  assert.equal((await read(ready("0", "cancelled")))?.deposit?.canRecord, false);
  for (const answer of [ready("2400000"), { status: "disabled" }, { status: "unavailable" }]) assert.equal((await read(answer))?.deposit, null);
  assert.equal((await read(ready("0"), { months: ["2026-12", "2027-01"] }))?.month, null);
  assert.equal(await confirmedPayment(session, "not-an-id"), null);
});

test("MGT-195-AC3: the 押金 tab names the paid bill in place of the start line, in that case only", () => {
  const view: ReceiptView = { status: "ready", amountMinor: "0", agreedMinor: "2400000", currency: "TWD", sourceRevision: "0", receipts: [],
    lease: { address: "民生 3F", tenant: "王小明", start: "2027-01-01", state: "active", minorUnit: 2 } };
  const tab = (extra: Partial<ReceiptView>) => renderToStaticMarkup(<DepositView leaseId={id} initial={{ ...view, ...extra } as never} />);
  const open = tab({ paidDepositBill: { month: "2027-01", amountMinor: "2400000" } });
  assert.match(open, />1 月帳單包含押金 NT\$24,000，已確認繳款。請記錄收到押金。</); assert.doesNotMatch(open, /少收可以先存/);
  assert.match(tab({ paidDepositBill: { month: null, amountMinor: "2400000" } }), />帳單包含押金 NT\$24,000，已確認繳款。請記錄收到押金。</, "a bill without a month");
  assert.match(tab({}), /起租。少收可以先存，之後再補記。/); assert.doesNotMatch(tab({}), /帳單包含押金/);
});
