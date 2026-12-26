import { ManagerStatusTag } from "../components/v3/m/status-tag";
import assert from "node:assert/strict";
import { withQueriesEdits } from "./b117-match-candidates";
import { withoutRepairVendorDisplayEdits } from "./repair-vendor-display-reviewed-edits";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import postcss from "postcss";
import * as i18n from "../i18n";
import * as copy from "../i18n/lanes/brand-v3";
import * as mgt172 from "../i18n/lanes/brand-v3-mgt172";
import * as mgt169 from "../i18n/lanes/brand-v3-mgt169";
import * as paths from "./b169-paths";
import * as model from "../lib/b3-today";
import * as emptyCta from "../lib/empty-cta";
import * as format from "./format";
import * as time from "./time";
import * as perms from "./perms";
import { FlowError } from "./errors";
import { setupChecklist } from "./onboarding-progress-rules";
import type { SetupProgress } from "./onboarding-progress";
import { remindersNotSentAllowed } from "./reminders-not-sent";
import { withEndedBills } from "./today-ended-bills";
import type { Session } from "./types";
import type { PaymentTurnMatter, StaffPaymentTurns } from "./b3-payment-turns";
import type { RentalTurnRow, StaffRentalTurns } from "./b3-rental-turns";
import type { OverdueTurnRow, StaffOverdueTurns } from "./b3-overdue-turns";
import type { LeaseStepRow, TodayMonthly, TodayTurns } from "../lib/b3-today";
import * as signerView from "../lib/esign-signer-v3";
import type { OpenSigningRow } from "./esign/v3";

const requireHere = createRequire(import.meta.url);
const source = (file: string) => readFileSync(file, "utf8");
function compile(sourceText: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "../status-tag") return { ManagerStatusTag };
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const link = { __esModule: true, default: "a" };
const session: Session = { kind: "staff", role: "admin", orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "王怡君", email: "fixture@example.invalid", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
const off = { state: "off" } as const;
const noPayments: StaffPaymentTurns = { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] };
const noRentals: StaffRentalTurns = { state: "ready", counts: { vacant: 0, renewalAsk: 0, earlyVacancy: 0 }, mine: [] };
const noOverdue: StaffOverdueTurns = { state: "ready", count: 0, others: [] };
function payment(id = "p1", rule: "P1" | "P2" = "P1", since = "2026-11-10T00:00:00Z"): PaymentTurnMatter {
  return { id, rule, holder: rule === "P1" ? "manager" : "tenant", step: rule === "P1" ? "confirm_payment" : "re_report", since,
    sinceExact: rule === "P1", timezone: "Asia/Taipei", amountMinor: 3200000, currency: "TWD", paidOn: "2026-11-09", leaseId: `lease-${id}`, place: "松仁匯 7F", tenantName: "陳先生" };
}
function rental(kind: RentalTurnRow["kind"] = "vacant"): RentalTurnRow {
  return { kind, targetKind: "room", targetId: `room-${kind}`, propertyId: "property", place: `民生社區 ${kind}`, tenantName: kind === "vacant" ? null : "周小姐",
    leaseId: kind === "vacant" ? null : `lease-${kind}`, date: "2026-11-30", dayNumber: 16, rentMinor: kind === "vacant" ? "1200000" : null, rentCurrency: kind === "vacant" ? "TWD" : null,
    reason: kind === "early_vacancy" ? "declined" : null };
}
const payments: StaffPaymentTurns = { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 1 }, { holder: "tenant", step: "re_report", count: 1 }], yourTurn: 1, mine: [payment()], others: [payment("p2", "P2")] };
const rentals: StaffRentalTurns = { state: "ready", counts: { vacant: 1, renewalAsk: 1, earlyVacancy: 1 }, mine: [rental(), rental("renewal_ask"), rental("early_vacancy")] };
const overdue: StaffOverdueTurns = { state: "ready", count: 1, others: [{ leaseId: "lease-overdue", currency: "TWD", amountMinor: "2800000", oldestDueDate: "2026-11-01", oldestMonth: 10, singleRentInvoice: false, dayNumber: 13, tenantName: "林小姐", place: "忠孝大樓 3F", reminderCount: null }] };
const turns: TodayTurns = { payments, rentals, overdue, roomUnits: { "room-vacant": "parent-unit", "room-early_vacancy": "parent-unit" } };
const emptyTurns: TodayTurns = { payments: noPayments, rentals: noRentals, overdue: noOverdue, roomUnits: {} };
const monthly: TodayMonthly = { rows: [{ currency: "TWD", due: "112000000", received: "103000000" }], month: 11, defaultCurrency: "TWD" };

const emptyState = compile(source("src/components/empty-state.tsx"), { "@/components/link": link, "@/i18n": i18n, "./empty-illustration": { EmptyIllustration: () => null } });
const onboarding = compile(source("src/components/onboarding-progress.tsx"), { "@/i18n": i18n, "./empty-state": emptyState });
const avatar = compile(source("src/components/v3/role-avatar.tsx"), { "../../i18n/lanes/brand-v3": copy });
const drawing = compile(source("src/components/v3/m/today/clear-drawing.tsx"), {});
const notice = compile(source("src/components/v3/m/today/signup-notice.tsx"), { "../../../../i18n": i18n });
const todayModule = compile(source("src/components/v3/m/today/today.tsx"), {
  "./row-link": requireHere("../components/v3/m/today/row-link"),
  "@/components/link": link, "../../../../i18n": i18n, "../../../../i18n/lanes/brand-v3": copy,
  "../../../../server/perms": perms,
  "../../../../lib/b3-today": model, "../../../../lib/esign-signer-v3": signerView, "../../../../lib/empty-cta": emptyCta, "../../../../server/format": format, "../../../../server/time": time,
  "../../../../server/sandbox-data": { displaySampleName: (name: string) => name }, "../../../onboarding-progress": onboarding,
  "../../../empty-state": emptyState, "../../role-avatar": avatar, "./clear-drawing": drawing, "./signup-notice": notice,
  // B-077: the snooze controls render only with turns.snoozes, which these fixtures never set.
  "./snooze": { SnoozeControl: () => null, SnoozedList: () => null, SnoozeProvider: ({ children }: { children: React.ReactNode }) => children },
  // MGT-169-AC5 (harness only, no assertion changed): the no-bill block renders only with monthly.noBills.
  "../../../../i18n/lanes/brand-v3-setup": requireHere("../i18n/lanes/brand-v3-setup"),
  "../../../../i18n/lanes/brand-v3-mgt172": mgt172, "../../../../i18n/lanes/reminders-not-sent": requireHere("../i18n/lanes/reminders-not-sent"), "../../../../i18n/lanes/brand-v3-mgt169": mgt169, "../../../../server/b169-paths": paths,
});
const TodayPage = todayModule.TodayPage as typeof import("../components/v3/m/today/today").TodayPage;
const setupOnlyRemaining = todayModule.setupOnlyRemaining as typeof import("../components/v3/m/today/today").setupOnlyRemaining;
function render(input: Partial<Parameters<typeof TodayPage>[0]> = {}) {
  return renderToStaticMarkup(<TodayPage session={session} turns={turns} monthly={monthly} query={{}} {...input} />);
}
function readers(log: (tag: string) => void = () => undefined) {
  const unexpected = () => { throw new Error("Unexpected infrastructure call"); };
  return compile(source("src/server/today-v3.ts"), {
    "./b3-today-repairs": { todayRepairRows: async () => off },
    "./b3-today-kinds": { todayBankTurn: async () => off, todayMonthCloseTurn: async () => off, todayReplyTurn: async () => off },
    "./b3-payment-turns": { staffPaymentTurns: unexpected }, "./b3-rental-turns": { staffRentalTurns: unexpected },
    "./b3-overdue-turns": { staffOverdueTurns: unexpected }, "./b017-custom-role-governance": {}, "./db": { tx: unexpected },
    "./errors": { FlowError, logServerError: log }, "./org-guard": {}, "./perms": perms, "./queries": { rentRoll: unexpected },
    // B-077: only the default deps read snoozes; every caller here passes its own deps.
    "./b077-today-snooze": { readTodaySnoozes: unexpected, snoozeCandidates: () => [] },
    // MGT-169-AC5 (harness only): like snoozes, only the default deps read the no-bill notice.
    // MGT-157-AC15 (harness only): so do the bills of leases that are over.
    "./today-ended-bills": { readEndedBills: unexpected, withEndedBills },
    // MGT-233 (harness only): so are the leases that have no bill yet.
    "./leases-without-bill": { readLeasesWithoutBill: unexpected },
    "./b169-bills": { todayBillsNotice: unexpected }, "./reminders-not-sent": { remindersNotSentAllowed, remindersNotSentTurn: unexpected },
  }) as typeof import("./today-v3");
}
function readDeps() {
  return { repairs: async () => off, bank: async () => off, monthClose: async () => off, reply: async () => off, enabled: async () => true, payments: async () => payments, rentals: async () => rentals, overdue: async () => overdue, roomUnits: async () => turns.roomUnits };
}

test("B3A-TODAY / T-ROWS: both groups, uncapped counts, approved turn anatomy and destinations", () => {
  const html = render();
  assert.match(html, /王怡君，今天有 4 件待你處理。/);
  assert.match(html, /確認 1 筆繳款、詢問 1 份續約、提早找租客 1 件、找新租客 1 件。另外 2 件在等租客。/);
  assert.ok(html.indexOf('id="today-mine-title"') < html.indexOf('id="today-others-title"'));
  assert.match(html, /待你處理・4 件/); assert.match(html, /等待他人・2 件/);
  // Spec-Change: MGT-125: a report with no known bill opens 待你處理, which lists it, instead of the current month.
  // Spec-Change: MGT-193-AC3 — the renewal row opens 續約, not the lease's first tab.
  for (const href of ["/m/payments?tab=yours", "/m/rent", "/m/units/parent-unit/invite", "/m/leases/lease-renewal_ask/renewal"]) assert.ok(html.includes(`href="${href}"`));
  assert.match(html, /空了 16 天・每月少收 NT\$12,000/);
  assert.match(html, /16 天後到期/); assert.match(html, /逾期 13 天/); assert.match(html, /林小姐・逾期未繳 NT\$28,000/); assert.doesNotMatch(html, /10 月租金/); // several invoices or charges → 逾期未繳
  assert.match(html, /等租客陳先生重新回報/); assert.match(html, /等租客林小姐繳款/);
  assert.match(html, /周小姐不續約・/); // declined renewal
  assert.doesNotMatch(html, /已提醒|發送繳租提醒|派工|等屋主|廠商/);
  assert.equal((html.match(/class="party party-/g) ?? []).length, 6);
  assert.doesNotMatch(html, /<button|class="btn pri"/);
});

test("T-WAIT and SH-NONAME waiting: only tenant-held group and no invented parties", () => {
  const waiting = { ...turns, payments: { ...payments, mine: [], yourTurn: 0, counts: [{ holder: "tenant" as const, step: "re_report" as const, count: 1 }] }, rentals: off };
  const html = render({ turns: waiting });
  assert.match(html, /王怡君，今天沒有待你處理的事項。/); assert.match(html, /另外 2 件在等租客。/);
  assert.doesNotMatch(html, /data-testid="today-mine"|在等租客、屋主|今天的事項皆已處理完成/);
  assert.match(render({ turns: waiting, session: { ...session, name: "  " } }), /<h1[^>]*>今天沒有待你處理的事項。<\/h1>/);
});

test("T-CLEAR: drawing 01 and only checked areas; no primary, no monetary placeholder", () => {
  const html = render({ turns: emptyTurns, monthly: undefined });
  assert.match(html, /王怡君，今天的事項皆已處理完成。/); assert.match(html, /data-v3-illustration="01"/);
  assert.match(html, /<h2>今天的事項皆已處理完成<\/h2>/);
  assert.match(html, /收款、出租與租約都看過了，沒有要處理的事。/);
  assert.doesNotMatch(html, /維修|0 件|NT\$0|btn pri/);
  const accountant = render({ turns: { ...emptyTurns, rentals: off }, session: { ...session, role: "accountant", name: "" } });
  assert.match(accountant, /<h1[^>]*>今天的事項皆已處理完成。<\/h1>/); assert.match(accountant, /收款都看過了/);
  assert.doesNotMatch(accountant, /出租與租約/);
});

// Spec-Change: MGT-193-AC1 (changes MGT-125-AC3, MGT-148-AC4) — T-FAIL is for "nothing could be read"; one missing
// source keeps the other sources' rows (next test).
test("T-FAIL: with nothing read there are no turn counts or rows; monthly figure independent", () => {
  const down = { state: "unavailable" as const };
  for (const rest of [down, off]) {
    const html = render({ turns: { ...turns, payments: down, rentals: rest, overdue: rest } });
    assert.match(html, /<h1[^>]*>王怡君早。<\/h1>/); assert.match(html, /待辦暫時讀不到。/);
    assert.match(html, /你的資料均已保留，請稍後再試。/); assert.match(html, /class="btn o" type="submit">再試一次/);
    assert.match(html, /data-testid="confirmed-bills"/); assert.doesNotMatch(html, /\d+ 件|今天的事項皆已處理完成|data-testid="today-(mine|others)"/);
  }
  const nameless = render({ turns: { ...turns, payments: down, rentals: down, overdue: down }, session: { ...session, name: "" } });
  assert.match(nameless, /<h1[^>]*>待辦暫時讀不到。<\/h1>/);
  assert.equal((nameless.match(/待辦暫時讀不到。/g) ?? []).length, 1); assert.doesNotMatch(nameless, />早。|fixture@/);
});

test("MGT-193-AC1: one missing source costs its own rows and every total; the other rows stay", () => {
  const names = { payments: "繳款", rentals: "租約", overdue: "逾期", repairs: "維修", bank: "銀行對帳", monthClose: "月結", reply: "訊息", inviteFailures: "邀請", reminders: "繳款提醒" } as const;
  const row = { payments: /陳先生/, rentals: /空了 16 天/, overdue: /林小姐/ } as const;
  for (const key of model.TODAY_SOURCES) {
    const html = render({ turns: { ...turns, [key]: { state: "unavailable" } } });
    assert.match(html, /<h1[^>]*>王怡君早。<\/h1>/, key);
    assert.doesNotMatch(html, /\d+ 件|today-failure|today-clear|今天沒有待你處理的事項|皆已處理完成|沒有要處理的事|today-supporting/, key);
    for (const other of ["payments", "rentals", "overdue"] as const) assert.equal(row[other].test(html), other !== key, `${key} missing, ${other} rows`);
    assert.equal(html.split("目前無法載入，請再試一次。").length, 2, "one line only");
    assert.ok(html.includes(`>${names[key]}目前無法載入，請再試一次。</p><button class="btn o" type="submit" aria-describedby="today-missing-${key}">再試一次</button>`), key);
    assert.match(html, /<form (?=[^>]*action="\/m")(?=[^>]*method="get")[^>]*data-missing-source=/); assert.match(html, /confirmed-bills/);
  }
  const two = render({ turns: { ...turns, payments: { state: "unavailable" }, bank: { state: "unavailable" } } });
  assert.deepEqual([...two.matchAll(/data-missing-source="(\w+)"/g)].map(m => m[1]), ["payments", "bank"]);
  const both = render(); assert.doesNotMatch(both, /today-missing/); assert.match(both, /今天有 4 件待你處理/);
});

test("MGT-193-AC1: no rows plus a missing source never says there is nothing to do; no total is given either", () => {
  const partial = { ...emptyTurns, bank: { state: "unavailable" as const } };
  const html = render({ turns: partial, monthly: undefined });
  assert.match(html, /<h1[^>]*>王怡君早。<\/h1>/); assert.match(html, /銀行對帳目前無法載入，請再試一次。/);
  assert.doesNotMatch(html, /皆已處理完成|沒有待你處理|都看過了|today-clear|\d+ 件/);
  assert.match(render({ turns: partial, session: { ...session, name: "" } }), /<h1[^>]*>今天<\/h1>/);
  assert.deepEqual(model.todayTurnCounts(partial), { state: "unavailable" });
  const snoozed = { ...turns, payments: noPayments, overdue: { state: "unavailable" as const }, rentals: { ...rentals, counts: { vacant: 1, renewalAsk: 0, earlyVacancy: 0 }, mine: [rental()] },
    snoozes: { state: "ready" as const, today: "2026-11-14", matched: [{ key: "rental:vacant:room:room-vacant", until: "2026-11-15" }] } };
  const collapsed = render({ turns: snoozed });
  assert.match(collapsed, /today-all-snoozed/); assert.doesNotMatch(collapsed, /待你處理的事項已暫時收合/);
});

test("MGT-193-AC1: every source is read on its own and the log names the one that failed", async () => {
  const logged: string[] = [];
  const api = readers(tag => logged.push(tag));
  const broken = async () => { throw new Error("statement timeout"); };
  const result = await api.readTodayTurns(session, { ...readDeps(), bank: broken, monthClose: broken, reply: broken, inviteFailures: broken });
  assert.deepEqual(logged.sort(), ["b3_today_turn_bank", "b3_today_turn_invites", "b3_today_turn_month_close", "b3_today_turn_reply"]);
  const view = model.todayOverview(result);
  assert.equal(view.state, "ready");
  if (view.state === "ready") { assert.deepEqual(view.missing, ["bank", "monthClose", "reply", "inviteFailures"]); assert.equal(view.mine.length, 4); assert.equal(view.others.length, 2); }
});

// Spec-Change: MGT-193-AC1 — the overdue line replaces the whole-page failure; the amount is unchanged.
test("MGT-193-AC1: accountant still sees the confirmed bills amount when overdue turns are unavailable", async () => {
  const accountant = { ...session, role: "accountant" as const };
  const result = await readers().readTodayTurns(accountant, {
    ...readDeps(), overdue: async () => ({ state: "unavailable" }),
  });
  const html = render({ session: accountant, turns: result, monthly });
  assert.match(html, /逾期目前無法載入，請再試一次。/); assert.match(html, /陳先生/);
  assert.match(html, /<h2>11 月帳單，已確認繳款<\/h2><p class="v3-today-amount">NT\$1,030,000<\/p>/);
});

test("forbidden/off contributes nothing; unexpected rejection becomes unavailable; no reader mutation", async () => {
  const api = readers();
  assert.deepEqual(await api.readTodayTurn(async () => { throw new FlowError("errors.forbidden"); }), off);
  assert.deepEqual(await api.readTodayTurn(async () => { throw new Error("read failed"); }), { state: "unavailable" });
  const result = await api.readTodayTurns(session, { ...readDeps(), rentals: async () => { throw new FlowError("errors.forbidden"); } });
  assert.equal(result.rentals.state, "off"); assert.match(render({ turns: result }), /今天有 1 件待你處理/);
  assert.doesNotMatch(render({ turns: result }), /找新租客|詢問續約意願/);
});

test("accountant payment-only and maintenance has no payment/rental reads", async () => {
  const api = readers();
  const forbiddenRental = async () => { assert.fail("accountant must not read rentals"); };
  const result = await api.readTodayTurns({ ...session, role: "accountant" }, { ...readDeps(), rentals: forbiddenRental });
  const html = render({ session: { ...session, role: "accountant" }, turns: result });
  assert.match(html, /今天有 1 件待你處理/); assert.match(html, /等待他人・2 件/); assert.match(html, /confirmed-bills/);
  assert.doesNotMatch(html, /找新租客|詢問續約|live-onboarding/);
  const nothing = async () => { assert.fail("maintenance must not read turns"); };
  const maintenance = await api.readTodayTurns({ ...session, role: "maintenance" }, { ...readDeps(), payments: nothing, rentals: nothing, overdue: nothing });
  assert.deepEqual(maintenance, { payments: off, rentals: off, overdue: off, repairs: off, bank: off, monthClose: off, reply: off, roomUnits: {} });
});

test("T-NUM-ZERO and multi-currency: positive bills, zero confirmed; default first and independent totals", () => {
  const data = { ...monthly, rows: [{ currency: "USD", due: "10000", received: "2900" }, { currency: "TWD", due: "3200000", received: "0" }, { currency: "TWD", due: "0", received: "0" }] };
  const html = render({ monthly: data });
  assert.ok(html.indexOf('data-currency="TWD"') < html.indexOf('data-currency="USD"'));
  assert.match(html, /尚無已確認的繳款/); assert.match(html, /應繳 NT\$32,000・已確認 0／1 筆/);
  assert.match(html, /value="0" max="100"/); assert.match(html, /value="29" max="100"/);
  assert.doesNotMatch(html, />NT\$0</); assert.equal((html.match(/>查來源<\/a>/g) ?? []).length, 2);
  assert.equal(model.monthlyBillTotals([{ currency: "TWD", due: "100", received: "100" }, { currency: "TWD", due: "200", received: "250" }])[0][1].paid, 2);
  assert.equal(model.hasMonthlyFigure({ ...monthly, rows: [{ currency: "TWD", due: "0", received: "0" }] }), false);
  assert.equal(model.hasMonthlyFigure(undefined), false);
});

test("T-MORE: first 50 oldest rows, uncapped headline and source links for every mixed group", () => {
  const large: StaffPaymentTurns = { ...payments, yourTurn: 62, counts: [{ holder: "manager", step: "confirm_payment", count: 62 }], mine: Array.from({ length: 50 }, (_, i) => payment(`p-${i}`, "P1", `2026-11-${String(1 + (i % 14)).padStart(2, "0")}T00:00:00Z`)), others: [] };
  const all: TodayTurns = { ...emptyTurns, payments: large };
  const html = render({ turns: all });
  assert.match(html, /今天有 62 件待你處理/); assert.match(html, /看全部 62 件/);
  assert.equal((html.match(/class="v3-today-row"/g) ?? []).length, 50);
  const overview = model.todayOverview({ ...turns, payments: large });
  assert.equal(overview.state, "ready");
  if (overview.state === "ready") {
    assert.equal(overview.mine.length, 50); assert.equal(overview.mineCount, 65);
    assert.deepEqual(new Set(overview.mineMore.map(item => item.href)), new Set(["/m/payments", "/m/leases", "/m/units"]));
    const times = overview.mine.map(item => item.type === "payment" ? item.row.since : item.type === "rental" ? item.row.date! : item.type === "overdue" ? item.row.oldestDueDate : "");
    assert.deepEqual(times, [...times].sort());
  }
  const manyOthers = render({ turns: { ...emptyTurns, overdue: { ...overdue, count: 78 } } });
  assert.match(manyOthers, /href="\/m\/rent">看全部 78 件/);
});

test("SH-NONAME ready and SH-SANDBOX supporting line; English copy remains readable", () => {
  const html = render({ session: { ...session, name: "  " } });
  assert.match(html, /<h1[^>]*>今天有 4 件待你處理。<\/h1>/); assert.doesNotMatch(html, /早，|fixture@/);
  const sandbox = render({ session: { ...session, environment: "sandbox" } });
  // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
  assert.match(sandbox, /此處的人名、地址和金額皆為範例。/); assert.doesNotMatch(sandbox, /另外 2 件在等租客/);
  const english = render({ session: { ...session, locale: "en" } });
  assert.match(english, /Good morning, 王怡君/);
  // Spec-Change: copy audit E8
  assert.match(english, /Waiting for the tenant 陳先生 to submit payment details again/);
  assert.doesNotMatch(english, /\{count\}|\{name\}|\{month\}|\{amount\}/);
});

function setup(step: 0 | 1 | 2 | 3 | 4, role: "admin" | "manager" = "admin", complete = false): SetupProgress {
  const allowed = (key: perms.PermKey) => perms.can(role, key);
  return { step, checklistOn: true, hasUnits: step >= 2, inviteMode: "lease", inviteHref: "/m/leases/lease", unmappedEntryOk: true, customAuthority: false,
    tenantJoined: complete, permissions: perms.PERMS.flatMap(([key]) => allowed(key) ? [key] : []), checklist: setupChecklist([step > 0, step > 1, step > 2, complete], complete ? "2026-11-14" : null, allowed) };
}
test("setup is a shared separate card above groups, excludes headline count and has at most one primary", () => {
  // Steps 0–1 (DASH-01) are unchanged; steps 2–3 are T-SETUP below.
  for (const role of ["admin", "manager"] as const) for (const step of [0, 1] as const) {
    const html = render({ setup: setup(step, role), session: { ...session, role } });
    assert.match(html, /今天有 4 件待你處理/);
    assert.ok(html.indexOf('data-testid="live-onboarding"') < html.indexOf('data-testid="today-mine"'));
    assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1);
  }
  const complete = render({ setup: setup(4, "admin", true) });
  assert.match(complete, /<details class="setup-checklist setup-complete"/); assert.doesNotMatch(complete, /class="btn pri"/);
  const accountant = render({ session: { ...session, role: "accountant" }, setup: setup(0) });
  assert.doesNotMatch(accountant, /live-onboarding/);
});

test("T-SETUP (GS-47): during setup steps 2–3 今天 shows only the headline and the checklist", () => {
  const interim = { outstanding: 0, owingCount: 0, tickets: 3, occupied: 2, rooms: 4 };
  const admin = render({ setup: setup(2), interim });
  assert.match(admin, /<h1[^>]*>王怡君，還有 2 個設定步驟尚未完成。<\/h1>/);
  assert.match(admin, /<h2>開始使用 <span>2／4<\/span><\/h2>/); assert.match(admin, /<progress max="4" value="2"/);
  assert.match(admin, /v3-today-setup-only/);
  assert.equal((admin.match(/class="btn pri"/g) ?? []).length, 1); assert.match(admin, /class="btn pri" href="\/m\/leases\/lease">邀請租客</);
  // Turn groups, waiting groups, the number block, interim KPIs and the supporting line are hidden.
  assert.doesNotMatch(admin, /today-mine|today-others|confirmed-bills|today-interim|today-supporting|today-clear|today-failure|今天有 \d+ 件待你處理/);
  const three = render({ setup: setup(3) });
  assert.match(three, /還有 1 個設定步驟尚未完成。/); assert.match(three, /3／4/); assert.match(three, /等租客用邀請加入/);
  // Managers have no 填公司資料 step: three steps.
  const manager = render({ setup: setup(2, "manager"), session: { ...session, role: "manager" } });
  assert.match(manager, /王怡君，還有 2 個設定步驟尚未完成。/); assert.match(manager, /1／3/); assert.doesNotMatch(manager, /填公司資料/);
  assert.match(render({ setup: setup(2), session: { ...session, name: " " } }), /<h1[^>]*>還有 2 個設定步驟尚未完成。<\/h1>/);
  // Even a failed turn read stays out of the setup period.
  assert.doesNotMatch(render({ setup: setup(2), turns: { ...turns, payments: { state: "unavailable" } } }), /today-failure/);
  assert.match(render({ setup: setup(2), session: { ...session, locale: "en" } }), /Good morning, 王怡君. Steps left before setup is done: 2./);
});

test("T-SETUP leaves normal 今天 for 0–1 steps, completion, flag OFF and other roles", () => {
  assert.equal(setupOnlyRemaining(setup(1), "admin"), null);
  assert.equal(setupOnlyRemaining(setup(2), "admin"), 2); assert.equal(setupOnlyRemaining(setup(3), "manager"), 1);
  const done = render({ setup: setup(4, "admin", true) });
  assert.match(done, /今天有 4 件待你處理/); assert.match(done, /setup-complete/); assert.doesNotMatch(done, /還有 \d+ 個設定步驟尚未完成/);
  const off = render({ setup: { ...setup(2), checklistOn: false, checklist: null } });
  assert.match(off, /今天有 4 件待你處理/); assert.doesNotMatch(off, /還有 \d+ 個設定步驟尚未完成|live-onboarding/);
  const accountant = render({ setup: setup(2), session: { ...session, role: "accountant" } });
  assert.match(accountant, /今天有 4 件待你處理/); assert.doesNotMatch(accountant, /還有 \d+ 個設定步驟尚未完成|live-onboarding/);
  assert.equal(setupOnlyRemaining(undefined, "admin"), null);
  assert.doesNotMatch(render({ setupFailed: true }), /還有 \d+ 個設定步驟尚未完成/);
});

test("missing optional rental fields omit clauses; missing parent lookup fails instead of linking a room as a unit", async () => {
  const sparse = { ...rental(), dayNumber: null, rentMinor: null, rentCurrency: null };
  const html = render({ turns: { ...turns, rentals: { ...rentals, mine: [sparse] } } });
  assert.doesNotMatch(html, /空了 0 天|每月少收 NT\$0/);
  assert.equal(model.todayRowHref({ type: "rental", row: { ...rental(), targetKind: "unit", targetId: "whole-unit" } }, {}), "/m/units/whole-unit/invite");
  assert.throws(() => model.todayRowHref({ type: "rental", row: rental() }, {}), /Missing rental turn unit/);
  const result = await readers().readTodayTurns(session, { ...readDeps(), roomUnits: async () => { throw new Error("lookup failed"); } });
  // Spec-Change: MGT-193-AC1 — 租約 is the missing line; the payment rows stay.
  assert.equal(result.rentals.state, "unavailable"); assert.match(render({ turns: result }), /租約目前無法載入，請再試一次。/); assert.match(render({ turns: result }), /陳先生/);
});

test("monthly adapter uses DB month, omits errors/forbidden and rollover instead of inventing zero", async () => {
  const api = readers();
  const rows = async () => [] as Awaited<ReturnType<typeof import("./queries").rentRoll>>;
  const context = async () => ({ period: "2026-11", currency: "TWD" });
  assert.deepEqual(await api.readTodayMonthly(session, { context, rows }), { rows: [], month: 11, defaultCurrency: "TWD" });
  for (const error of [new Error("unavailable"), new FlowError("errors.forbidden")]) assert.equal(await api.readTodayMonthly(session, { context, rows: async () => { throw error; } }), undefined);
  let calls = 0;
  assert.equal(await api.readTodayMonthly(session, { rows, context: async () => ({ period: calls++ ? "2026-12" : "2026-11", currency: "TWD" }) }), undefined);
});

test("MGT-157-AC15: a lease that is over is one more bill of the month; a part received before a write-off joins the lease's own row", async () => {
  const rows = [{ lease_id: "a", currency: "TWD", due: "100", received: "40" }, { lease_id: null, currency: "TWD", due: "0", received: "0" }];
  const ended = [{ lease_id: "a", currency: "TWD", due: "30", received: "30" }, { lease_id: "a", currency: "USD", due: "5", received: "5" }, { lease_id: "b", currency: "TWD", due: "7", received: "7" }];
  const all = withEndedBills(rows, ended);
  assert.deepEqual(all, [{ ...rows[0], due: "130", received: "70" }, rows[1], ended[1], ended[2]]); assert.equal(rows[0].due, "100"); assert.equal(ended.length, 3);
  assert.deepEqual(model.monthlyBillTotals(all, "TWD").map(([currency, sum]) => [currency, Number(sum.due), Number(sum.received), sum.paid, sum.total]), [["TWD", 137, 77, 1, 2], ["USD", 5, 5, 1, 1]]);
  // When that part can't be read there is no figure, never a smaller one.
  const context = async () => ({ period: "2026-11", currency: "TWD" }), roll = async () => rows as unknown as Awaited<ReturnType<typeof import("./queries").rentRoll>>;
  assert.equal(await readers().readTodayMonthly(session, { context, rows: roll, ended: async () => { throw new Error("unavailable"); } }), undefined);
  assert.deepEqual((await readers().readTodayMonthly(session, { context, rows: roll, ended: async () => ended }))?.rows, all);
});

const signing = (patch: Partial<OpenSigningRow> = {}): OpenSigningRow => ({ leaseId: "00000000-0000-4000-8000-0000000000a1", versionId: "00000000-0000-4000-8000-0000000000b1",
  place: "信義路 2 樓", tenantName: "陳怡君", signBy: "2026-12-01T16:00:00.000Z", timezone: "Asia/Taipei", mine: false, companySigner: null, missing: [{ role: "tenant", name: "陳怡君" }], ...patch });
const withSignings = (base: TodayTurns, ...rows: OpenSigningRow[]): TodayTurns => ({ ...base, signings: { state: "ready", rows } });
const TODAY_SIGN = `/m/leases/${signing().leaseId}`;
/** Text of one row, tags out. */
const rowText = (html: string, kind: string) => html.split(`data-turn-kind="${kind}"`)[1]?.split("</li>")[0].replace(/^[^>]*>/, "").replace(/<svg[^]*?<\/svg>/g, "").replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

test("MGT-210-AC1: the company's signature is the first row of 待你處理, counts once and opens the signing page", () => {
  const html = render({ turns: withSignings(turns, signing({ mine: true })) });
  assert.match(html, /<h1[^>]*>王怡君，今天有 5 件待你處理。/);
  assert.match(html.split('data-testid="today-mine"')[1], /^[^]*?<ul><li data-turn-kind="sign-company"/, "before the payment rows");
  assert.match(rowText(html, "sign-company")!, /信義路 2 樓\|陳怡君・簽署期限 12\/01（二）\|.*待你處理・代表公司簽署/);
  assert.ok(html.includes(`href="${TODAY_SIGN}/esign"`));
  const alone = render({ turns: withSignings(emptyTurns, signing({ mine: true })) });
  assert.match(alone, /今天有 1 件待你處理。/); assert.doesNotMatch(alone, /今天的事項皆已處理完成|today-clear/);
});

test("MGT-210-AC1/AC2: one row under 等待他人 says who is missing, and 今天 never claims all done", () => {
  const both = [{ role: "tenant" as const, name: "陳怡君" }, { role: "owner" as const, name: "林屋主" }];
  for (const [row, text, party] of [
    [signing({ companySigner: "林管理", missing: both }), "等待林管理代表公司簽署", "管理方"], [signing(), "等待陳怡君簽署", "租客"],
    [signing({ missing: both }), "等待 2 位簽署", "租客"], [signing({ missing: [both[1]] }), "等待林屋主簽署", "屋主"],
    [signing({ missing: [{ role: "tenant", name: null }] }), "等待 1 位簽署", "租客"],
  ] as const) {
    const html = render({ turns: withSignings(emptyTurns, row) });
    assert.match(rowText(html, "signing")!, new RegExp(`信義路 2 樓\\|簽署期限 12/01（二）\\|.*${text}`));
    assert.ok(html.includes(`href="${TODAY_SIGN}"`)); assert.match(html, new RegExp(`另外 1 件在等${party}。`));
    assert.match(html, /今天沒有待你處理的事項。/); assert.doesNotMatch(html, /皆已處理完成|today-clear|稍後再說/);
  }
  const english = render({ session: { ...session, locale: "en" }, turns: withSignings(emptyTurns, signing({ mine: true }), signing({ versionId: "b2", missing: both })) });
  assert.match(english, /陳怡君, sign by 12\/01</); assert.match(english, /Your turn · sign for the company/); assert.match(english, /Waiting for 2 people to sign/);
});

test("MGT-210-AC1: a colleague without a name is 「同事」, never an id", () => {
  const nameless = withSignings(emptyTurns, signing({ companySigner: "" }));
  assert.match(rowText(render({ turns: nameless }), "signing")!, /等待同事代表公司簽署/);
  assert.match(render({ session: { ...session, locale: "en" }, turns: nameless }), /Waiting for a colleague to sign for the company/);
});

test("MGT-210: during set-up the signing rows stand above the checklist, and nothing else does", () => {
  const during = { ...setup(2), hasUnits: true };
  const html = render({ setup: during, turns: withSignings(turns, signing({ mine: true }), signing({ versionId: "b2", place: "和平路 5 樓" })) });
  assert.match(html, /data-setup-only=""/); assert.match(html, /sign-company[^]*和平路 5 樓[^]*v3-today-setup-only/);
  assert.deepEqual([...html.matchAll(/data-turn-kind="([^"]+)"/g)].map(m => m[1]), ["sign-company", "signing"]);
  assert.equal(render({ setup: during, turns: withSignings(turns) }), render({ setup: during, turns }), "no signing, no change");
  assert.equal(render({ turns: withSignings(emptyTurns) }), render({ turns: emptyTurns }));
});

test("MGT-54, Brand 3.0 set-up: a company that already works keeps its rows; the list stands alone only when there are none", () => {
  const v3 = (step: 0 | 2 | 3): SetupProgress => ({ ...setup(step), v3: true, checklist: setupChecklist([step > 0, step > 1, step > 2, false], null, key => perms.can("admin", key), true) });
  for (const step of [0, 2, 3] as const) {
    const html = render({ setup: v3(step) });
    assert.match(html, /今天有 4 件待你處理/, "SETUP_KEEPS_ROWS"); assert.match(html, /data-testid="today-mine"/); assert.match(html, /data-testid="today-others"/);
    assert.ok(html.indexOf('data-testid="live-onboarding"') < html.indexOf('data-testid="today-mine"')); assert.match(html, new RegExp(`${step}／4`));
    assert.doesNotMatch(html, /data-setup-only|v3-today-setup-only|個設定步驟尚未完成/, "the button isn't pinned over the rows");
    const alone = render({ setup: v3(step), turns: emptyTurns });
    assert.match(alone, /data-setup-only=""/); assert.match(alone, /個設定步驟尚未完成/); assert.doesNotMatch(alone, /today-mine|today-others|today-clear/);
  }
  // A signing alone stays above the list (MGT-210); beside other rows it is one of them.
  assert.match(render({ setup: v3(2), turns: withSignings(emptyTurns, signing({ mine: true })) }), /data-setup-only=""[^]*sign-company[^]*v3-today-setup-only/);
  assert.match(render({ setup: v3(2), turns: withSignings(turns, signing({ mine: true })) }), /今天有 5 件待你處理/);
  // What couldn't be read is not "none".
  const failed = render({ setup: v3(2), turns: { ...emptyTurns, payments: { state: "unavailable" } } });
  assert.doesNotMatch(failed, /data-setup-only/); assert.match(failed, /目前無法載入，請再試一次。/); assert.match(failed, /live-onboarding/);
});

test("MGT-210: signings that wait for others are not repairs in 看全部, and no signing row can be snoozed", () => {
  const many = Array.from({ length: 55 }, (_, i) => signing({ versionId: `b${i}`, companySigner: i % 2 ? "林管理" : null, missing: [{ role: "owner", name: "林屋主" }] }));
  const view = model.todayOverview(withSignings(emptyTurns, ...many));
  assert.ok(view.state === "ready");
  assert.equal(view.othersCount, 55); assert.deepEqual(view.othersMore, []);
  for (const row of [signing({ mine: true }), signing()]) {
    assert.equal(model.snoozable({ type: "signing", row }), false);
    assert.deepEqual(model.snoozeChoices({ type: "signing", row }, "2026-11-20"), []);
  }
});

const step = (kind: LeaseStepRow["kind"], patch: Partial<LeaseStepRow> = {}): LeaseStepRow => ({ kind, leaseId: kind === "create" ? null : `lease-${kind}`, targetId: kind === "create" ? "room-9" : null,
  contactId: "contact-9", name: "陳怡君", place: "信義路 2 樓 A 室", room: kind === "create" ? "A 室" : null, lapsed: false, since: "2026-11-10T00:00:00Z", signingOpen: false, ...patch });
const withSteps = (base: TodayTurns, ...rows: LeaseStepRow[]): TodayTurns => ({ ...base, leaseSteps: { state: "ready", rows } });
const kinds = (html: string) => [...html.matchAll(/data-turn-kind="([^"]+)"/g)].map(m => m[1]);

test("MGT-191-AC1: each step of a lease says whose turn it is and opens its place", () => {
  for (const [row, line, turn, href] of [
    [step("create"), "陳怡君已加入・A 室", "待你處理・建立租約", "/m/leases/new?roomId=room-9&amp;tenantId=contact-9"],
    [step("invite"), "租約已建立，尚未邀請陳怡君", "待你處理・邀請租客", "/m/leases/lease-invite#tenant-invite"],
    [step("invite", { lapsed: true }), "陳怡君的邀請已失效", "待你處理・邀請租客", "/m/leases/lease-invite#tenant-invite"],
    [step("join"), "已邀請・尚未加入", "待陳怡君加入", "/m/leases/lease-join#tenant-invite"],
    [step("sign"), "陳怡君已加入・尚未簽約", "待你處理・簽約", "/m/leases/lease-sign#lease-signing"],
  ] as const) {
    const html = render({ turns: withSteps(emptyTurns, row) });
    assert.match(rowText(html, `lease-${row.kind}`)!, new RegExp(`信義路 2 樓 A 室\\|${line}\\|.*${turn}`)); assert.ok(html.includes(`href="${href}"`), href);
    assert.match(html, row.kind === "join" ? /今天沒有待你處理的事項。[^]*另外 1 件在等租客。/ : /今天有 1 件待你處理。/);
    assert.doesNotMatch(html, /皆已處理完成|today-clear|稍後再說/);
    assert.equal(model.snoozable({ type: "leaseStep", row }), false);
  }
  assert.equal(render({ turns: withSteps(emptyTurns) }), render({ turns: emptyTurns }), "no row, no change");
  const english = render({ session: { ...session, locale: "en" }, turns: withSteps(emptyTurns, step("create"), step("invite"), step("invite", { leaseId: "lapsed", lapsed: true }), step("join"), step("sign")) }).replaceAll("&#x27;", "'");
  for (const text of ["Your turn · create the lease", "陳怡君 has joined · A 室", "Your turn · invite the tenant", "Lease created. 陳怡君 hasn't been invited yet", "陳怡君's invitation is no longer valid",
    "Waiting for 陳怡君 to join", "Invited · not yet joined", "Your turn · get the lease signed", "陳怡君 has joined · lease not yet signed"]) assert.ok(english.includes(text), text);
});

test("MGT-191-AC1: one row per lease, and never at the cost of the company's own signature", () => {
  const lease = signing().leaseId, unjoined = step("join", { leaseId: lease, signingOpen: true }), joined = step("sign", { leaseId: lease, signingOpen: true });
  for (const [turns_, expected] of [
    [withSteps(withSignings(emptyTurns, signing()), unjoined), ["lease-join"]],
    [withSteps(withSignings(emptyTurns, signing()), joined), ["signing"]],
    [withSteps(withSignings(emptyTurns, signing({ mine: true })), unjoined), ["sign-company"]],
    // Only the signer keeps the company's row; a colleague sees whom the lease waits for first (Design, 2026-12-22).
    [withSteps(withSignings(emptyTurns, signing({ companySigner: "林管理" })), unjoined), ["lease-join"]],
    [withSteps(withSignings(emptyTurns, signing({ companySigner: "林管理" })), joined), ["signing"]],
    // The signings could not be read: an open one is not called unsigned.
    [withSteps(emptyTurns, joined), []],
    [withSteps({ ...emptyTurns, inviteFailures: { state: "ready", rows: [{ invitationId: "i1", leaseId: lease, name: "陳怡君", failedAt: "2026-11-10T00:00:00Z", kind: "invite_send_failed" }] } }, unjoined), ["invite-send-failed"]],
    [withSteps(withSignings({ ...emptyTurns, inviteFailures: { state: "ready", rows: [{ invitationId: "i1", leaseId: lease, name: "陳怡君", failedAt: "2026-11-10T00:00:00Z", kind: "invite_send_failed" }] } }, signing()), unjoined), ["invite-send-failed"]],
  ] as const) {
    assert.deepEqual(kinds(render({ turns: turns_ })), expected);
    const counts = model.todayTurnCounts(turns_); assert.ok(counts.state === "ready"); assert.equal(counts.mine + counts.others, expected.length);
  }
});

test("MGT-191-AC4: after 安排點交 and before 開始對帳 in the table's order; 待…加入 right before the signing rows", () => {
  const bank = { ...emptyTurns, bank: { state: "ready" as const, count: 1, oldestMonth: "2026-10", since: "2026-10-01T00:00:00Z" } };
  const mixed = withSteps(withSignings({ ...bank, payments: turns.payments }, signing()), step("sign"), step("join"), step("invite"), step("create"));
  assert.deepEqual(kinds(render({ turns: mixed })).filter(kind => /^(lease|bank|signing|P1)/.test(kind)), ["P1", "lease-create", "lease-invite", "lease-sign", "bank", "lease-join", "signing"]);
});

test("MGT-191-AC4: the line under the headline names the leases' rows, each at its row's place, and only those there are", () => {
  const bank = { ...emptyTurns, payments: turns.payments, bank: { state: "ready" as const, count: 3, oldestMonth: "2026-10", since: "2026-10-01T00:00:00Z" } };
  const mixed = withSteps(withSignings(bank, signing({ leaseId: "own", mine: true })), step("sign"), step("join"), step("invite"), step("invite", { leaseId: "lapsed", lapsed: true }), step("create"));
  const line = (locale: "zh-TW" | "en", rows: TodayTurns) => render({ session: { ...session, locale }, turns: rows });
  assert.match(line("zh-TW", mixed), /今天有 7 件待你處理。[^]*>代表公司簽署 1 份、確認 1 筆繳款、建立 1 份租約、邀請租客 2 件、簽約 1 份、對帳 3 筆。另外 \d+ 件在等租客。/);
  assert.match(line("en", mixed), />Sign 1 lease for the company, Confirm 1 payments, Create 1 lease, Invite tenants: 2 leases, Get 1 lease signed, Reconcile 3 lines\. /);
  assert.match(line("en", withSteps(emptyTurns, step("invite"), step("create"), step("create", { targetId: "room-8" }), step("sign"), step("sign", { leaseId: "other" }))), />Create 2 leases, Invite tenants: 1 lease, Get 2 leases signed\. /);
  assert.doesNotMatch(line("zh-TW", withSteps(emptyTurns, step("join"))), /簽署 \d|份租約|邀請租客|簽約 \d/, "a row under 等待他人 has no phrase of its own");
});

test("MGT-191-AC4: a failed invitation mail is named too, after 月結 and before 續約", () => {
  const failed = (id: string) => ({ invitationId: id, leaseId: id, name: "陳怡君", failedAt: "2026-11-10T00:00:00Z", kind: "invite_send_failed" as const });
  const rows = (...ids: string[]): TodayTurns => ({ ...turns, inviteFailures: { state: "ready", rows: ids.map(failed) } });
  assert.match(render({ turns: rows("a", "b") }), /今天有 6 件待你處理。[^]*>確認 1 筆繳款、再寄 2 份邀請、詢問 1 份續約、/);
  assert.match(render({ session: { ...session, locale: "en" }, turns: rows("a") }), />Confirm 1 payments, Resend 1 invitation, Ask about renewal: 1 items, /);
});

test("MGT-191: during set-up only the leases to sign stand above the checklist; inviting is a step of the checklist itself", () => {
  const during = { ...setup(2), hasUnits: true }, lease = signing().leaseId;
  const html = render({ setup: during, turns: withSteps(withSignings(turns, signing()), step("sign"), step("invite"), step("create"), step("join", { leaseId: lease, signingOpen: true })) });
  assert.deepEqual(kinds(html), ["lease-sign", "signing"]);
  const failed = render({ setup: during, turns, setupFailed: true });
  assert.match(failed, /data-setup-only=""[^]*data-testid="today-missing"[^]*目前無法載入，請再試一次。[^]*v3-today-setup-only/, "leases that could not be read are not left out silently");
});

test("MGT-191: with electronic signing switched off, a signing still open hides no lease; when it could not be read it does", () => {
  const steps_ = { state: "ready" as const, rows: [step("sign", { signingOpen: true })] };
  assert.deepEqual(kinds(render({ turns: model.withLeaseTurns(emptyTurns, { state: "off" }, steps_) })), ["lease-sign"]);
  assert.deepEqual(kinds(render({ turns: model.withLeaseTurns(emptyTurns, { state: "unavailable" }, steps_), setupFailed: true })), []);
  assert.deepEqual(kinds(render({ turns: model.withLeaseTurns(emptyTurns, { state: "ready", rows: [signing({ leaseId: "lease-sign" })] }, steps_) })), ["signing"]);
});

test("signup notices retain existing copy and consume only their two result parameters", () => {
  const html = render({ query: { dupFirm: "1", code: "list" } });
  assert.match(html, /role="status"/); assert.match(html, /data-testid="dup-firm"/); assert.match(html, /data-testid="code-list"/);
  assert.doesNotMatch(render(), /data-testid="dup-firm"|data-testid="code-list"/);
  const text = source("src/components/v3/m/today/signup-notice.tsx");
  assert.match(text, /replaceState\(window.history.state/); assert.match(text, /url.hash/);
});

const baseline = (file: string) => execFileSync("git", ["show", `db64f31:${file}`], { encoding: "utf8" });
test("flag OFF /m is byte-identical to the exact branch base, including reads and guards", async () => {
  assert.equal(source("src/components/dashboard-content.tsx"), baseline("src/components/dashboard-content.tsx")
    .replace('import Link from "next/link";', 'import Link from "@/components/link";\nimport { LinkedRows } from "@/components/row-links";')
    .replaceAll("<tbody>", "<LinkedRows>").replaceAll("</tbody>", "</LinkedRows>"));
  for (const query of [{}, { dupFirm: "1" }, { code: "list" }]) {
    const calls: string[] = [];
    const marker = ({ children, ...props }: Record<string, unknown> & { children?: React.ReactNode }) => <div data-props={JSON.stringify(props)}>{children}</div>;
    const mocks = {
      "@/components/notification-center-entry": { NotificationCenterEntry: marker }, "@/components/dashboard-content": { DashboardContent: marker },
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async (value: Session, key: string) => { calls.push(key); return value; } },
      "@/server/brand-v2": { brandV2EnabledForOrg: async () => { calls.push("v2"); return true; } },
      "@/server/onboarding-progress": { readSetupStep: async () => { calls.push("setup"); return setup(0); } },
      "@/lib/b3-today": model, "@/lib/empty-cta": emptyCta, "@/server/queries": { dashboard: async () => { calls.push("dashboard"); return { fixture: true }; } },
      "@/server/session": { getSession: async () => session }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => false },
      "@/server/today-v3": { readTodayTurns: () => assert.fail("OFF must not read turns"), readTodayMonthly: () => assert.fail("OFF must not read monthly") },
      "@/server/today-page-load": { readTodayPage: () => assert.fail("OFF must not read the 3.0 page") },
      "@/components/v3/m/today/today": { TodayPage: () => assert.fail("OFF must not render TodayPage") },
      "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/today": {},
      "@/components/esign-signer-v3-route": {}, "@/server/esign/signer-ui": { companySigningsToday3: () => assert.fail("OFF must not read signings") },
    };
    type Page = (p: { searchParams: Promise<{ dupFirm?: string; code?: string }> }) => Promise<React.ReactNode>;
    const old = compile(baseline("src/app/m/page.tsx"), mocks).default as Page;
    const next = compile(source("src/app/m/page.tsx"), mocks).default as Page;
    const before = renderToStaticMarkup(await old({ searchParams: Promise.resolve(query) }));
    const oldCalls = calls.splice(0);
    const after = renderToStaticMarkup(await next({ searchParams: Promise.resolve(query) }));
    assert.equal(after, before); assert.deepEqual(calls, oldCalls);
  }
});

test("Today CSS is wholly v3-scoped and reuses tokens; original readers stay byte-identical", () => {
  const css = postcss.parse(source("public/brand/v3/today.css"));
  css.walkRules(rule => assert.ok(rule.selector.startsWith('html[data-brand="v2"][data-brand-v3]'), rule.selector));
  css.walkDecls(declaration => assert.doesNotMatch(declaration.value, /#[0-9a-f]{3,8}\b|rgba?\(/i));
  // The rental and overdue readers gain two fields for the T-ROWS sublines (hub PR #15); their own tests cover them.
  // The payment reader now takes its pending-report predicate from b3-payment-eligibility (shared with the money
  // month readers, phase 3 PR 1); its own tests cover it. The other readers retain explicit byte pins.
  // PR #166 (13bdd63) reviewed owner-statement rent-source reconciliation; pin queries to its latest reviewed edit.
  // B-078 CEO ruling (a): plus exactly the two cash exclusions in the legacy /m/bank readers; B-124 S2a (MGT-157-AC1): plus
  // exactly the two written_off exclusions in leaseDetail and rentRoll; Spec-Change (B-117, TEN-53-AC8; Codex code r1
  // SHOULD): and the one withdrawn/replaced exclusion in listMatches (withQueriesEdits composes all three).
  const queries = "src/server/queries.ts";
  // Spec-Change: F20 (Ron 2026-12-19) lease total due from app.f20_lease_due
  assert.equal(withoutRepairVendorDisplayEdits(queries, source(queries)), withQueriesEdits(execFileSync("git", ["show", `13bdd63b18a7cf52be4091f268c54f8611f647a5:${queries}`], { encoding: "utf8" })));
  // Bug 1 option A round 3: exact plain-wizard lease-routing/step-3 delta; keep the rest byte-pinned.
  const onboardingBase = baseline("src/server/onboarding-progress.ts")
    .replace('unjoined_leases: string[] };', 'unjoined_leases: string[]; current_leases: string[] };')
    .replace('/** B-042 PR-4c can add the share-source count here in one line. Secrets and opens never count. */', '/** R19 step 3: only lease invitation records count. Unit QR bindings, secrets and opens do not. */')
    .replace('return counts.invitations > 0 || counts.bindings > 0;', 'return counts.invitations > 0;')
    .replace(' LEFT JOIN leases l ON l.id=i.lease_id AND l.org_id=i.org_id', ' JOIN leases_ok l ON l.id=i.lease_id AND l.org_id=i.org_id')
    .replaceAll('result.checklistOn && result.tenantJoined &&', 'result.checklistOn && result.tenantJoined && result.checklist?.steps.some(step => step.id === "invite" && step.done) &&')
    .replace(' (SELECT count(*)::int FROM leases_ok) AS leases,', " (SELECT count(*)::int FROM leases_ok) AS leases,\n ARRAY(SELECT l.id::text FROM leases_ok l WHERE l.status IN ('draft','pending_signature','active') ORDER BY l.start_date DESC, l.created_at DESC, l.id) AS current_leases,")
    .replace('const inviteMode = org.invite_on ? "m4" : counts.leases > 0 ? "lease" : "no_lease";', 'const inviteMode = (org.invite_on ? counts.current_leases.length : counts.leases) > 0 ? "lease" : "no_lease";')
    .replace(`  // B-040 slice 2a staff UI (#146): M4 lives at /m/units/{unitId}/invite; several units → the units list (U0 per row).
  // This read never issues a secret or counts a visit as a share.
  const inviteHref = inviteMode === "m4"
    ? counts.units === 1 ? \`/m/units/\${counts.only_unit}/invite\` : "/m/units"
    : inviteMode === "no_lease" ? unmappedEntryOk ? "/m/leases/new" : "/m/leases"
    : counts.unjoined_leases.length === 1 ? \`/m/leases/\${counts.unjoined_leases[0]}\` : "/m/leases";
`, `  // G12: the unit invitation is unavailable. For ON use only current leases; keep OFF fallback unchanged.
  const targetLeases = org.invite_on ? counts.current_leases : counts.unjoined_leases;
  const inviteHref = inviteMode === "no_lease" ? unmappedEntryOk ? "/m/leases/new" : "/m/leases"
    : (org.invite_on ? targetLeases.length > 0 : targetLeases.length === 1) ? \`/m/leases/\${targetLeases[0]}\` : "/m/leases";
`)
    // Spec-Change: MGT-54-AC8/AC10 — a Brand 3.0 company's steps come from setup-steps-v3.ts; this reader runs their one query after its own checks and hands over.
    .replace('import type { Session } from "./types";\n', 'import { SETUP_STEPS_V3_SQL, setupStepsV3, type SetupFactsV3 } from "./setup-steps-v3";\nimport type { Session } from "./types";\n')
    .replace('  return { step: firstIncompleteStep(done), checklistOn,', '  const progress: SetupProgress = { step: firstIncompleteStep(done), checklistOn,')
    .replace('checklist: checklistOn ? setupChecklist(done, completedAt, key => can(session, key)) : null };\n', 'checklist: checklistOn ? setupChecklist(done, completedAt, key => can(session, key)) : null };\n  if (!checklistOn) return progress;\n  return setupStepsV3(session, progress, (await client.query<SetupFactsV3>(SETUP_STEPS_V3_SQL, [session.orgId, completedAt !== null])).rows[0]);\n');
  assert.equal(source("src/server/onboarding-progress.ts"), onboardingBase);
});

test("Today composition gates P1/P2 without changing the shared payment reader", async () => {
  const api = readers();
  const never = async () => { assert.fail("disabled Today must not load turn readers"); };
  const result = await api.readTodayTurns(session, { ...readDeps(), enabled: async () => false, payments: never, rentals: never, overdue: never });
  assert.deepEqual(result, { payments: off, rentals: off, overdue: off, repairs: off, bank: off, monthClose: off, reply: off, roomUnits: {} });
  const html = render({ turns: result });
  assert.doesNotMatch(html, /今天的事項皆已處理完成|today-clear|0 件/); assert.match(html, /confirmed-bills/);
  assert.match(render({ turns: result, session: { ...session, name: "" } }), /<h1[^>]*>今天<\/h1>/);
  const failed = await api.readTodayTurns(session, { ...readDeps(), enabled: async () => { throw new Error("gate timeout"); }, payments: never, rentals: never, overdue: never });
  assert.equal(model.todayOverview(failed).state, "unavailable");
});

test("effective pay.record denial removes payment and overdue rows while stmt.view can still supply the figure", async () => {
  const limited: Session = { ...session, role: "accountant", customRole: { orgId: session.orgId, userId: session.userId, sessionId: session.sessionId,
    nativeRole: "accountant", assigned: true, keys: ["dash.view", "stmt.view"], photos: false, audit: false } };
  const never = async () => { assert.fail("no effective payment grant"); };
  const result = await readers().readTodayTurns(limited, { ...readDeps(), payments: never, rentals: never, overdue: never });
  assert.deepEqual(result, { payments: off, rentals: off, overdue: off, repairs: off, bank: off, monthClose: off, reply: off, roomUnits: {} });
  assert.equal(perms.can(limited, "stmt.view"), true);
});

test("T-A never claims operational all-clear and keeps the existing explanation and alternate links", () => {
  const html = render({ turns: emptyTurns, monthly: undefined, setup: setup(0) });
  assert.match(html, /先建立第一個單位/); assert.match(html, /還沒有單位，所以還沒有待辦。/);
  assert.match(html, /href="\/m\/import"/); assert.match(html, /href="\/m\/units\/new"/);
  assert.match(html, /href="\/api\/env\?set=sandbox&amp;next=\/m"/);
  assert.doesNotMatch(html, /今天的事項皆已處理完成|today-clear|0 件/);
  const withoutChecklist = render({ turns: emptyTurns, setup: { ...setup(0), checklistOn: false, checklist: null } });
  assert.match(withoutChecklist, /先建立第一個單位/); assert.match(withoutChecklist, /href="\/m\/import"/);
  assert.doesNotMatch(withoutChecklist, /今天的事項皆已處理完成|today-clear|live-onboarding/);
  assert.match(render({ turns: emptyTurns, setup: setup(0), session: { ...session, name: "" } }), /先建立第一個單位/);
});

test("manager's next visible setup step survives incomplete admin-only company information", () => {
  const progress = { ...setup(2, "manager"), step: 0 as const };
  progress.checklist = setupChecklist([false, true, false, false], null, key => perms.can("manager", key));
  const html = render({ session: { ...session, role: "manager" }, setup: progress });
  assert.match(html, /href="\/m\/leases\/lease"/);
  assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /href="\/m\/settings"/);
});

// Spec-Change: MGT-193-AC1 — a failed setup read keeps the rows that loaded; T-FAIL stays when there are none.
test("setup read failure keeps loaded rows with one line; T-FAIL without rows; monthly figure stays", () => {
  const kept = render({ setupFailed: true });
  assert.match(kept, /data-missing-source="setup"[^>]*><p[^>]*>目前無法載入，請再試一次。/); assert.match(kept, /today-mine/); assert.match(kept, /confirmed-bills/);
  assert.doesNotMatch(kept, /\d+ 件|today-failure|today-clear/);
  const html = render({ turns: emptyTurns, setupFailed: true });
  assert.match(html, /today-failure/); assert.match(html, /confirmed-bills/);
  assert.doesNotMatch(html, /\d+ 件|today-clear|today-mine/);
});

test("v3 route preserves consent/dashboard guard; accountant skips setup and every role skips legacy dashboard reads", async () => {
  for (const role of ["admin", "manager", "accountant"] as const) {
    const current = { ...session, role };
    const calls: string[] = [];
    const api = readers();
    const mocks = {
      "@/components/notification-center-entry": {}, "@/components/dashboard-content": {},
      "@/lib/b3-today": model, "@/components/v3/m/today/today": { TodayPage }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
      "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/today": {},
      "@/components/esign-signer-v3-route": {},
      "@/server/today-page-load": { readTodayPage: async () => ({ turns: emptyTurns, monthly, interim: undefined, signings: off, leaseSteps: off }) },
      "@/server/today-v3": { readTodayTurn: api.readTodayTurn },
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async (value: Session, key: string) => { calls.push(key); return value; } },
      "@/server/brand-v2": {}, "@/server/onboarding-progress": { readSetupStep: async () => { calls.push("setup"); throw new Error("setup timeout"); } },
      "@/lib/empty-cta": emptyCta, "@/server/queries": { dashboard: async () => assert.fail("ON must not load dashboard") },
      "@/server/session": { getSession: async () => current },
    };
    type Page = (p: { searchParams: Promise<Record<string, string>> }) => Promise<React.ReactNode>;
    const Page = compile(source("src/app/m/page.tsx"), mocks).default as Page;
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
    assert.deepEqual(calls, role === "accountant" ? ["consent", "dash.view"] : ["consent", "dash.view", "setup"]);
    assert.match(html, /confirmed-bills/);
    if (role !== "accountant") assert.match(html, /today-failure/);
  }
});


test("T-ROWS (hub PR #15): overdue subline names the rent month only for exactly one rent invoice; early vacancy says 不續約 only for a declined renewal", () => {
  const one = { ...turns, overdue: { state: "ready" as const, count: 1, others: [{ ...(overdue as { others: OverdueTurnRow[] }).others[0], singleRentInvoice: true }] } };
  assert.match(render({ turns: one }), /林小姐・10 月租金 NT\$28,000/);
  const notice = { ...turns, rentals: { ...(rentals as Extract<StaffRentalTurns, { state: "ready" }>), mine: [{ ...rental("early_vacancy"), reason: "notice" as const }] } };
  const html = render({ turns: notice });
  assert.match(html, /周小姐・2026年11月30日 搬出/); assert.doesNotMatch(html, /不續約/);
});

test("T-MORE / R6: the group's first 50 follow kind order then date, even when an older row of a later kind exists", async () => {
  const { todayOverview } = await import("../lib/b3-today");
  const renewals = Array.from({ length: 50 }, (_, i) => ({ ...rental("renewal_ask"), targetId: `r${i}`, leaseId: `l${i}`, date: "2026-12-20" }));
  const oldVacancy = { ...rental("vacant"), targetId: "old", date: "2026-01-01" };
  const view = todayOverview({ payments: noPayments, overdue: noOverdue, roomUnits: {},
    rentals: { state: "ready", counts: { vacant: 1, renewalAsk: 50, earlyVacancy: 0 }, mine: [...renewals, oldVacancy] } });
  assert.equal(view.state, "ready");
  if (view.state !== "ready") return;
  assert.equal(view.mineCount, 51);
  assert.equal(view.mine.length, 50);
  assert.ok(view.mine.every(item => item.type === "rental" && item.row.kind === "renewal_ask"), "R6: renewals come before vacancies");
  assert.ok(view.mineMore.some(more => more.kind === "vacant" && more.count === 1), "the vacancy stays reachable through 看全部");
});

test("B3A-TODAY-NUM: money page owns 未結餘額; 報修 and 出租 stay unchanged", () => {
  const html = render({ interim: { outstanding: "4180000", owingCount: 3, tickets: 2, occupied: 4, rooms: 5 } });
  const after = html.split('data-testid="today-monthly"')[1] ?? "";
  assert.match(after, /data-testid="today-interim"/);
  assert.doesNotMatch(after, /dash-outstanding|未結餘額|NT\$41,800/); assert.match(after, /href="\/m\/tickets"/); assert.match(after, /href="\/m\/leases"[^>]*>.*4\/5/);
  assert.doesNotMatch(html, /dash-received|i_pending_pay|待確認繳款<\/div>/);
});

test("3b repair-only custom manager is not skipped; failed admitted repair source suppresses data headline", async () => {
  const limited: Session = { ...session, role: "manager", customRole: { orgId: session.orgId, userId: session.userId, sessionId: session.sessionId,
    nativeRole: "manager", assigned: true, keys: ["tickets.update"], photos: true, audit: false } };
  let calls = 0;
  const result = await readers().readTodayTurns(limited, { ...readDeps(), repairs: async () => { calls++; return { state: "unavailable" }; } });
  assert.equal(calls, 1); assert.equal(result.payments.state, "off"); assert.equal(result.rentals.state, "off");
  assert.deepEqual(model.todayTurnCounts(result), { state: "unavailable" });
  assert.deepEqual(model.todayOverview(result), { state: "unavailable" });
});
