import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as i18n from "../i18n";
import * as brandCopy from "../i18n/lanes/brand-v3";
import * as laneModule from "../i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantHomeCopy } from "../i18n/lanes/brand-v3-tenant-home";
import * as nav from "./nav-v3";
import { RoleAvatar } from "../components/v3/role-avatar";
import * as brandV4Frame from "../components/brand-v4-frame";
import { ShellIcon } from "../components/v3/shell/icon";
import { Illustration } from "../components/v3/illustrations";
import { TenantHomeError, TenantHomeLoading, TenantHomeState, TenantHomeV3, tenantHomeSentence } from "../components/v3/tenant/home";
import { tenantShellContext, tenantShellCurrent } from "../components/v3/tenant/shell";
import { lateBillDay, lateBillNote, homeRepairStep, homeRepairs, tenantHomeFacts, tenantHomeHeadline, tenantHomeWaiting, tenantReportRedo, type TenantHomeBill, type TenantHomeFacts } from "./b090-tenant-home-rules";
import { tenantHomeView, type TenantHomeView } from "./b090-tenant-home";
import { finishedRepairs } from "./b090-finished-repairs";
import { tenantPayState } from "./b090-tenant-pay-rules";
import * as leaseDue from "./tenant-lease-due";
import type { tenantHomeRead } from "./b090-tenant-home-reader";
import type { tenantLeaseMoney } from "./queries";
import type { Client } from "pg";
import type { Session } from "./types";
import type { TenantShellView } from "./b090-tenant-shell";

// B-090 slice 1 (TEN-54, TEN-55-AC1). Stories: hub 07-brand/brand-3.0-1113/stories.md TEN-54/TEN-55; screens RT-HOME;
// frames 「首頁・已回報，還有兩件事」 and 「首頁・這個月都好了」; wording PR-023 + PR-042. Re-land of #233 (PR-043): the 首頁 facts come
// from a v3-only reader; waiting reports count lease-wide (PR-042 (1) = a).

const BASE = "a0aa278e3e92732b066fdbd74bd8f7430d76df0b"; // origin/main before the B-090 slice 1 re-land (PR-043)
const requireHere = createRequire(import.meta.url);
const source = (path: string) => readFileSync(path, "utf8");
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "@/lib/cookie-names") return requireHere("../lib/cookie-names");
    if (name === "@/lib/signing-mail") return requireHere("../lib/signing-mail");
    if (name === "@/server/public-origin") return requireHere("./public-origin");
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    // PLT-34-AC4: these existing shell cases exercise the unified rollout OFF.
    if (name === "./line-switch") return { useLineSwitch: () => ({ view: null, close: () => {}, load: async () => {} }), LineSwitchRows: () => null };
    if (name === "../../../i18n/lanes/line-switch") return requireHere("../i18n/lanes/line-switch");
    if (name === "@/server/line/shell-switch") return { readLineSwitchForShell: async () => null };

    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}

const facts = (over: Partial<TenantHomeFacts> = {}): TenantHomeFacts =>
  ({ pendingMinor: 0, nextDue: { month: "2026-11", dueOn: "2026-11-05" }, overdue: null, paidMonth: null, ...over });
const bill = (over: Partial<TenantHomeBill> = {}): TenantHomeBill =>
  ({ state: "due", overdue: false, balanceMinor: 1_850_000, paidMinor: 0, currency: "TWD", ...over });
const ready = (headline: ReturnType<typeof tenantHomeHeadline>, over: Partial<Extract<TenantHomeView, { state: "ready" }>> = {}) =>
  ({ state: "ready" as const, headline, waiting: false, redo: false, currency: "TWD", repairs: [], ...over });
const html = (view: Extract<TenantHomeView, { state: "ready" }>, locale: "zh-TW" | "en" = "zh-TW", name = "陳怡君") =>
  renderToStaticMarkup(<TenantHomeV3 view={view} locale={locale} name={name} company="安居物業" />);

test("TEN-54-AC1: one headline per state, verbatim zh-TW sentences", () => {
  const sentence = (b: TenantHomeBill, f: TenantHomeFacts, name = "陳怡君") => tenantHomeSentence(tenantHomeHeadline(b, f), "TWD", "zh-TW", name, "安居物業");
  assert.equal(sentence(bill(), facts()), "陳怡君你好，11 月租金 NT$18,500，11/5 前繳。");
  assert.equal(sentence(bill(), facts(), " "), "11 月租金 NT$18,500，11/5 前繳。", "no name: the RT-PAY lead form");
  assert.equal(sentence(bill(), facts({ pendingMinor: 1_850_000 })), "已回報 NT$18,500，等安居物業確認。");
  assert.equal(sentence(bill({ state: "paid", balanceMinor: 0 }), facts({ nextDue: null, paidMonth: "2026-11" })), "11 月已繳清。");
  assert.equal(sentence(bill({ overdue: true }), facts({ overdue: { month: "2026-10", days: 3 } })), "10 月租金尚未繳納，已逾期 3 天。");
  assert.equal(sentence(bill(), facts({ pendingMinor: 1_500_000 })), "11 月還差 NT$3,500。", "還差 = owed minus what is waiting (lease-wide)");
  assert.equal(sentence(bill(), facts({ pendingMinor: 2_000_000 })), "已回報 NT$20,000，等安居物業確認。", "waiting reports beyond the balance still read 已回報");
  assert.equal(sentence(bill({ state: "partial", paidMinor: 1_000_000, balanceMinor: 850_000 }), facts()), "11 月還差 NT$8,500。");
  // overdue but something already paid or reported: still owed → 還差, not 「還沒繳」
  assert.equal(tenantHomeHeadline(bill({ overdue: true, paidMinor: 1 }), facts({ overdue: { month: "2026-10", days: 3 } })).kind, "partial");
  assert.equal(tenantHomeHeadline(bill({ overdue: true }), facts({ pendingMinor: 5, overdue: { month: "2026-10", days: 3 } })).kind, "partial");
  // nothing owed and not settled by confirmed payments: the bill's own existing label, never 已繳清
  for (const state of ["zero_charge", "credit", "offset", "no_invoice", "nonpayable", "unsigned"] as const) {
    const h = tenantHomeHeadline(bill({ state, balanceMinor: state === "credit" ? -100 : 0 }), facts({ nextDue: null, paidMonth: "2026-10" }));
    assert.deepEqual(h, { kind: "none", state });
  }
  assert.equal(tenantHomeSentence({ kind: "none", state: "unsigned" }, "TWD", "zh-TW", "x", "y"), "合約尚未簽署，帳單尚未開立。");
  // Codex r1: a positive balance never gives 已繳清, even when the input says "paid" (inconsistent).
  const odd = tenantHomeHeadline(bill({ state: "paid", balanceMinor: 100 }), facts({ nextDue: null, paidMonth: "2026-11" }));
  assert.notEqual(odd.kind, "paid");
  assert.deepEqual(odd, { kind: "none", state: "due" });
  assert.notEqual(tenantHomeSentence(odd, "TWD", "zh-TW", "x", "y"), tenantHomeSentence({ kind: "none", state: "paid" }, "TWD", "zh-TW", "x", "y"));
  assert.equal(tenantHomeHeadline(bill({ state: "paid", balanceMinor: 100 }), facts({ paidMonth: "2026-10" })).kind, "due");
  assert.deepEqual(tenantHomeHeadline(bill({ state: "paid", balanceMinor: 0 }), facts({ nextDue: null, paidMonth: null })), { kind: "none", state: "paid" });
  const en = (h: ReturnType<typeof tenantHomeHeadline>) => tenantHomeSentence(h, "TWD", "en", "Amy", "Anju");
  assert.equal(en({ kind: "due", month: "2026-11", amountMinor: 1_850_000, dueOn: "2026-11-05" }), "Hello Amy, November rent of NT$18,500 is due by Nov 5.");
  assert.equal(en({ kind: "overdue", month: "2026-10", days: 1 }), "October rent is unpaid and 1 day past due.");
});

test("TEN-53-AC7 (RT-HOME): exactly one redo card links to 繳款, with no reason or headline change", () => {
  for (const [b, f] of [
    [bill(), facts()],
    [bill({ overdue: true }), facts({ overdue: { month: "2026-11", days: 3 } })],
    [bill({ state: "partial", paidMinor: 1_000_000, balanceMinor: 850_000 }), facts()],
  ] as const) {
    const headline = tenantHomeHeadline(b, f);
    const without = html(ready(headline, { redo: false }));
    const withRedo = html(ready(headline, { redo: true }));
    const card = /<div class="t-home-card" data-testid="tenant-home-redo"><a class="t-home-text" href="\/t\/pay">待你處理・重新回報<\/a><\/div>/g;
    assert.equal((withRedo.match(card) ?? []).length, 1);
    // Removing the single new card recovers the entire original page, including the normal headline.
    assert.equal(withRedo.replace(card, ""), without);
    assert.doesNotMatch(without, /tenant-home-redo|待你處理・重新回報/);
    assert.doesNotMatch(withRedo, /未通過原因|金額不符|<button/);
  }
  assert.equal(renderToStaticMarkup(<TenantHomeState view={{ state: "off" }} locale="zh-TW" name="x" company="y" legacy={<b>legacy</b>} />), "<b>legacy</b>");
});

test("TEN-53-AC5/AC7: redo needs both the TEN-51 turn and the pay report eligibility", () => {
  const eligible = (b: TenantHomeBill, f: TenantHomeFacts, leaseCanReport: boolean, reReport: boolean) =>
    tenantReportRedo(reReport, tenantPayState(b, f, leaseCanReport).canReport);
  assert.equal(eligible(bill(), facts(), true, true), true);
  assert.equal(eligible(bill(), facts(), true, false), false);
  assert.equal(eligible(bill(), facts(), false, true), false);
  assert.equal(eligible(bill(), facts({ pendingMinor: 1_850_000 }), true, true), false);
  assert.equal(eligible(bill({ state: "paid", balanceMinor: 0 }), facts({ nextDue: null }), true, true), false);
});

test("TEN-53-AC7: the home reader uses the selected lease's existing turn read once, only when admitted", async () => {
  const orgId = "11111111-1111-4111-8111-111111111111", leaseId = "22222222-2222-4222-8222-222222222222";
  const session = { orgId, userId: "u" } as Session;
  const scenarios = [
    { enabled: true, reReport: true, canReport: true, pending: "0", expected: true },
    { enabled: true, reReport: false, canReport: true, pending: "0", expected: false },
    { enabled: true, reReport: true, canReport: false, pending: "0", expected: false },
    { enabled: true, reReport: true, canReport: true, pending: "100", expected: false },
    { enabled: false, reReport: true, canReport: true, pending: "0", expected: false },
  ];
  for (const scenario of scenarios) {
    const calls: unknown[] = [], statements: string[] = [], dueCalls: unknown[] = [];
    const query = async (sql: string) => {
      statements.push(sql);
      if (sql.includes("platform_settings")) return { rows: [{ flags: { tenant_payment_history: scenario.enabled }, global: { enabled: true, allowed_org_ids: [orgId] } }] };
      if (sql.includes("FROM public.leases")) return { rows: [{ status: "active", currency: "TWD", timezone: "Asia/Taipei", consent: {} }] };
      if (sql.includes("FROM public.payments")) return { rows: [{ signs: true, own: true }] };
      if (sql.includes("FROM public.invoices")) return { rows: [{ status: "open", total: "100", paid: "0", settled: "0", balance: "100", due_on: "2090-03-05", period_start: "2090-03-01", currency: "TWD" }] };
      throw new Error("Unexpected home query");
    };
    const read = compile(source("src/server/b090-tenant-home-reader.ts"), {
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s, withEffectiveAuthority: async (_c: unknown, _s: Session, _r: unknown, fn: () => unknown) => fn() },
      "./db": { tx: async (_u: string, fn: (c: { query: typeof query }) => unknown) => fn({ query }) },
      "./consent": { consentCoversCurrent: () => true },
      "./errors": { logServerError: () => {} },
      "./reminder-foundation": requireHere("./reminder-foundation"),
      "./repair-rules": requireHere("./repair-rules"),
      "./tenant-payment-history-rules": requireHere("./tenant-payment-history-rules"),
      "./b090-tenant-home-rules": requireHere("./b090-tenant-home-rules"),
      "./b090-tenant-pay-rules": requireHere("./b090-tenant-pay-rules"),
      "./tenant-lease-due": {
        billWithLeaseDue: leaseDue.billWithLeaseDue,
        readSignerLeaseBill: async () => null,
        readTenantLeaseDue: async (_client: unknown, org: string, lease: string) => {
          dueCalls.push([org, lease]);
          return { balanceMinor: 100, pendingMinor: Number(scenario.pending), canReReport: scenario.reReport };
        },
      },
      "./tenant-payment-history": {
        tenantHistorySessionValid: () => true, TENANT_HISTORY_CONTEXT_SQL: "ctx", TENANT_HISTORY_PARTY_SQL: "party",
        tenantPaymentHistory: async (...args: unknown[]) => {
          calls.push(args);
          return { state: "ready", turn: { reReport: scenario.reReport }, lease: { canReport: scenario.canReport }, reports: [{ rejectionReason: "private reason" }] };
        },
      },
    }).tenantHomeRead as typeof tenantHomeRead;
    const result = await read(session, leaseId);
    if (!scenario.enabled) {
      assert.deepEqual(result, { state: "off" });
      assert.equal(statements.length, 1);
      assert.deepEqual(calls, []);
      assert.deepEqual(dueCalls, []);
    } else {
      assert.equal(result.state, "ready");
      // Spec-Change: F20 (Ron 2026-12-19) lease total due from app.f20_lease_due
      assert.equal(result.state === "ready" && result.redo, scenario.expected);
      assert.deepEqual(dueCalls, [[orgId, leaseId]]);
      assert.equal(result.state === "ready" && result.facts.pendingMinor, Number(scenario.pending));
      assert.deepEqual(calls, [[session, leaseId, { view: "current", turn: true }]]);
      assert.doesNotMatch(JSON.stringify(result), /private reason/);
    }
  }
});

test("F20: a currency mismatch hides invoice money but keeps admitted legacy lease details", async () => {
  const orgId = "11111111-1111-4111-8111-111111111111", leaseId = "22222222-2222-4222-8222-222222222222";
  const session = { orgId, userId: "u", kind: "tenant" } as Session;
  const lease = { id: leaseId, currency: "TWD", rent: "100", deposit: "200", status: "active" };
  // The aggregate returns no rows if any invoice currency conflicts, including an RLS-hidden invoice.
  const client = { query: async (sql: string, args: unknown[]) => {
    assert.match(sql, /FROM app\.f20_lease_due\(/);
    assert.deepEqual(args, [orgId, leaseId]);
    return { rows: [] };
  } };
  const scope = {
    guardEffectiveSession: async (s: Session) => s,
    withEffectiveReadAuthority: async (_c: unknown, _s: Session, _p: unknown, read: () => unknown) => read(),
  };
  const read = compile(source("src/server/queries.ts"), {
    "./property-electricity": requireHere("./property-electricity"), "./property-occupancy": { propertyOccupancySql: () => "" }, "./owner-scope": {}, "./owner-fee-rules": {}, "./payment-report-month": { reportStartSql: () => "" }, "./statement-current": {}, "./owner-rent-payments": {},
    "./perms": {}, "./signed-pdf-http": {}, "./list-search": requireHere("./list-search"), "./money": {}, "./errors": {},
    "./tenant-signed-pdf-rules": {}, "./org-guard": { requireOrgScope: () => ({ orgId }) },
    "./b017-custom-role-governance": scope, "@/server/b017-custom-role-governance": scope,
    "./tenant-lease-due": leaseDue,
    "./db": {
      tx: async (_u: string, fn: (c: unknown) => unknown) => fn(client),
      maybe: async () => lease,
      many: async () => assert.fail("unavailable aggregate must not expose invoice details"),
    },
  }).tenantLeaseMoney as typeof tenantLeaseMoney;
  assert.deepEqual(await read(session, leaseId), {
    // Spec-Change: MGT-157-AC9 — says whether nothing is owed because the deposit settled it.
    lease, currency: "TWD", dueMinor: 0, balance: 0, paidMinor: 0, depositSettled: false,
    rentLines: [], depositLines: [], utilityLines: [], otherLines: [],
  });
  await assert.rejects(leaseDue.readTenantLeaseDue(client as unknown as Client, orgId, leaseId), /errors.generic/);
});

test("TEN-54-AC1: facts come from the property's own date; months follow period_start, else the due date", () => {
  const f = tenantHomeFacts([
    { status: "paid", balance: 0, dueOn: "2026-10-05", periodStart: "2026-10-01" },
    { status: "paid", balance: 0, dueOn: "2026-09-05", periodStart: null },
    { status: "open", balance: 1_850_000, dueOn: "2026-12-05", periodStart: "2026-12-01" },
    { status: "partially_paid", balance: 500, dueOn: "2026-11-05", periodStart: null },
    { status: "void", balance: 99, dueOn: "2026-01-01", periodStart: null },
  ], "2026-11-08", 700);
  assert.deepEqual(f, { pendingMinor: 700, nextDue: { month: "2026-11", dueOn: "2026-11-05" }, overdue: { month: "2026-11", days: 3 }, lateMonths: ["2026-11"], lateMinor: 500, paidMonth: "2026-10" });
  assert.equal(tenantHomeFacts([{ status: "open", balance: 1, dueOn: "2026-11-08", periodStart: null }], "2026-11-08", 0).overdue, null, "due today is not overdue");
  // How much is late: never with a bill that is not due yet in the same month (also one due today); the same deposit in a later month is no hindrance.
  const late = (dueOn: string, periodStart: string) => tenantHomeFacts([{ status: "open", balance: 1_800_000, dueOn: "2026-11-05", periodStart: "2026-11-01" }, { status: "open", balance: 3_600_000, dueOn, periodStart },
    { status: "open", balance: 1_800_000, dueOn: "2026-12-05", periodStart: "2026-12-01" }], "2026-11-08", 0);
  for (const dueOn of ["2026-11-15", "2026-11-08"]) { const same = late(dueOn, "2026-11-01"); assert.equal(same.lateMinor, undefined, dueOn); assert.deepEqual(same.lateMonths, ["2026-11"]); }
  assert.equal(late("2026-11-07", "2026-11-01").lateMinor, 5_400_000); assert.equal(late("2026-12-05", "2026-12-01").lateMinor, 1_800_000);
  assert.throws(() => tenantHomeFacts([], "11/8", 0));
  assert.throws(() => tenantHomeFacts([], "2026-11-08", -1));
});

test("MGT-203-AC1: a December bill issued late is due after January's; the month paid is still the latest rent month", () => {
  const paid = (dueOn: string, periodStart: string) => ({ status: "paid", balance: 0, dueOn, periodStart });
  const f = tenantHomeFacts([paid("2027-01-06", "2026-12-01"), paid("2027-01-05", "2027-01-01")], "2027-01-05", 0);
  assert.equal(f.paidMonth, "2027-01");
});

test("PLT-51 / TEN-54-AC1: the tick only when the manager confirmed; the clock when a report is waiting", () => {
  const paid = html(ready({ kind: "paid", month: "2026-11" }));
  assert.match(paid, /<header class="v3-lead"><h1 class="t-home-lead">/);
  assert.match(paid, /class="v3-check"/);
  assert.match(paid, /11 月已繳清。.*已確認/);
  assert.doesNotMatch(paid, /v3-wait/);
  for (const h of [{ kind: "due", month: "2026-11", amountMinor: 1, dueOn: "2026-11-05" }, { kind: "reported", amountMinor: 1 },
    { kind: "overdue", month: "2026-11", days: 2 }, { kind: "partial", month: "2026-11", restMinor: 1 }, { kind: "none", state: "zero_charge" }] as const) {
    assert.doesNotMatch(html(ready(h, { waiting: h.kind === "reported" || h.kind === "partial" })), /v3-check/, h.kind);
  }
  const reported = html(ready({ kind: "reported", amountMinor: 1_850_000 }, { waiting: true }));
  // TEN-51-AC5 (CoS 12/21): home names no party; the pay screens name 屋主 or the company.
  assert.match(reported, /<h1 class="t-home-lead">已回報 NT\$18,500，等待確認。<\/h1>/);
  assert.doesNotMatch(reported, /安居物業/);
  // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
  assert.match(reported, /data-testid="tenant-home-wait"><span class="v3-wait"[^>]*>.*<\/span>確認後此處會打勾。<\/p>/);
  const w = (h: ReturnType<typeof tenantHomeHeadline>, pendingMinor: number) => tenantHomeWaiting(h, facts({ pendingMinor }));
  assert.equal(w({ kind: "reported", amountMinor: 5 }, 5), true);
  assert.equal(w({ kind: "partial", month: "2026-11", restMinor: 5 }, 5), true);
  assert.equal(w({ kind: "partial", month: "2026-11", restMinor: 5 }, 0), false, "partly paid, nothing waiting: no clock");
  assert.equal(w({ kind: "due", month: "2026-11", amountMinor: 5, dueOn: "2026-11-05" }, 0), false);
});

test("after-start 12/24: for 7 days 首頁 says that a repair is finished, below what is still to be done", () => {
  const own = (id: string, status: string, completed_on: string | null) => ({ id, title: `報修 ${id}`, status, completed_on });
  const roommate = (category: string, status: string, completedOn: string | null) => ({ repairCategory: null, category, status, completedOn, visitAt: null, timezone: "Asia/Taipei" });
  const names = (today: string) => finishedRepairs([own("a", "closed", "2026-12-20"), own("b", "resolved", "2026-12-18"), own("open", "in_progress", null), own("again", "in_progress", "2026-12-20"), own("no", "cancelled", "2026-12-20"), own("no-day", "closed", null)],
    [roommate("plumbing", "closed", "2026-12-19"), roommate("other", "open", null)], today, "zh-TW").map(r => [r.id ?? null, r.name]);
  assert.deepEqual(names("2026-12-20"), [["a", "報修 a"], [null, "給排水"], ["b", "報修 b"]], "latest first");
  assert.deepEqual(names("2026-12-24"), [["a", "報修 a"], [null, "給排水"], ["b", "報修 b"]], "the seventh day of b");
  assert.deepEqual(names("2026-12-25"), [["a", "報修 a"], [null, "給排水"]]);
  assert.deepEqual(names("2026-12-27"), []);
  assert.equal(names("2026-12-17").length, 3, "finished before the agreed day, which is what stands as its day");
  const shared = (values: object) => finishedRepairs([], [{ ...roommate("other", "closed", "2026-12-20"), ...values }], "2026-12-20", "zh-TW")[0].name;
  assert.equal(finishedRepairs([], [roommate("other", "closed", "2026-12-20")], "2026-12-20", "en")[0].name, "The repair");
  assert.equal(shared({}), "報修", "never 「其他已完成。」, which reads as the other ones");
  assert.equal(shared({ repairCategory: "冷氣" }), "冷氣");
  assert.equal(finishedRepairs(["1", "2", "3", "4"].map(id => own(id, "closed", "2026-12-20")), [], "2026-12-20", "zh-TW").length, 3);

  const view = ready({ kind: "paid", month: "2026-12" }, { repairs: [{ id: "open", title: "冷氣", step: "working" }], finished: [{ id: "a b", name: "浴室 $& 漏水" }, { name: "水管" }] });
  {
    const out = html(view);
    const done = out.slice(out.indexOf('data-testid="tenant-home-repair-done"'));
    assert.ok(out.indexOf('data-testid="tenant-home-repair"') < out.indexOf('data-testid="tenant-home-repair-done"'));
    assert.match(done, /<p>浴室 \$&amp; 漏水已完成。<\/p><a class="[^"]+" href="\/t\/repair\?id=a%20b">查看報修<\/a>.*<p>水管已完成。<\/p><a class="[^"]+" href="\/t\/repair">查看報修<\/a>/);
    assert.doesNotMatch(out, /tenant-home-empty/);
  }
  assert.match(html(view, "en"), /水管 is done\.<\/p><a[^>]*>View maintenance request</);
  assert.doesNotMatch(html(ready({ kind: "paid", month: "2026-12" })), /repair-done/);
});

test("TEN-54-AC2: a repair card only for an open repair, newest first, with text links only", () => {
  assert.deepEqual(["open", "triaged", "assigned", "in_progress", "on_hold", "resolved", "closed", "cancelled", "x"].map(homeRepairStep),
    ["reported", "reported", "dispatched", "working", "working", null, null, null, null]);
  const rows = [
    { id: "a", title: "舊", status: "open", created_at: "2026-11-01" }, { id: "b", title: "完成", status: "closed", created_at: "2026-11-09" },
    { id: "c", title: "中", status: "assigned", created_at: "2026-11-05" }, { id: "d", title: "新", status: "in_progress", created_at: "2026-11-08" },
    { id: "e", title: "最舊", status: "triaged", created_at: "2026-10-01" },
  ];
  assert.deepEqual(homeRepairs(rows).map(r => [r.id, r.step]), [["d", "working"], ["c", "dispatched"], ["a", "reported"]]);
  const view = ready({ kind: "due", month: "2026-11", amountMinor: 1_850_000, dueOn: "2026-11-05" }, {
    repairs: [{ id: "11111111-1111-4111-8111-111111111111", title: "浴室天花板滴水", step: "dispatched" }] });
  const out = html(view);
  assert.match(out, /<h2>報修・浴室天花板滴水<\/h2><span class="t-home-badge">已派工<\/span>/);
  assert.match(out, /<a class="t-home-text" href="\/t\/repair\?id=11111111-1111-4111-8111-111111111111">看進度<\/a>/);
  assert.doesNotMatch(out, /<button|btn pri|約好時間|回覆你了|續約|手機號碼/, "no solid button; omitted cards never render");
  assert.equal((html(ready(view.headline)).match(/tenant-home-repair/g) ?? []).length, 0, "no repair, no card");
});

test("TEN-54-AC3: nothing due and no card shows drawing 07 and no button; an open repair's card replaces the drawing", () => {
  for (const h of [{ kind: "paid", month: "2026-11" }, { kind: "none", state: "no_invoice" }] as const) {
    const out = html(ready(h));
    assert.match(out, /data-testid="tenant-home-empty"><svg class="v3-illustration" data-v3-illustration="07"/);
    assert.doesNotMatch(out, /<button|<a /);
    // TEN-54-AC3 ("Given nothing is due and no card applies"): a card applies, so no drawing; the card shows.
    const withRepair = html(ready(h, { repairs: [{ id: "r", title: "t", step: "reported" }] }));
    assert.doesNotMatch(withRepair, /data-v3-illustration/);
    assert.match(withRepair, /<h2>報修・t<\/h2>/);
  }
  assert.doesNotMatch(html(ready({ kind: "due", month: "2026-11", amountMinor: 1, dueOn: "2026-11-05" })), /data-v3-illustration/);
  // Regression, TEN-54-AC3 ("Given nothing is due and no card applies … drawing 07 and no button"): no payable bill
  // + one open repair → the repair card shows and drawing 07 does NOT; still no button.
  const noBill = tenantHomeHeadline(bill({ state: "nonpayable", balanceMinor: 0 }), facts({ nextDue: null }));
  assert.deepEqual(noBill, { kind: "none", state: "nonpayable" });
  const regression = html(ready(noBill, { repairs: [{ id: "22222222-2222-4222-8222-222222222222", title: "浴室天花板滴水", step: "reported" }] }));
  assert.match(regression, /<h1 class="t-home-lead">目前沒有可付款的已開立帳單。<\/h1>/);
  assert.equal((regression.match(/data-testid="tenant-home-repair"/g) ?? []).length, 1);
  assert.doesNotMatch(regression, /data-v3-illustration|tenant-home-empty/);
  assert.doesNotMatch(regression, /<button|btn pri|t-home-outline/);
  const drawing = renderToStaticMarkup(<Illustration name="07" />);
  assert.match(drawing, /viewBox="0 0 176 120"/); assert.match(drawing, /aria-hidden="true"/); assert.match(drawing, /focusable="false"/);
  assert.equal((drawing.match(/var\(--c-brand\)/g) ?? []).length, 1);
  assert.doesNotMatch(drawing, /#[0-9a-f]{3,8}|<title|aria-label/i);
});

test("TEN-54-AC4: loading has no amount; a failed read shows the approved line with 「再試一次」", async () => {
  const loading = renderToStaticMarkup(<TenantHomeLoading />);
  assert.match(loading, /aria-busy="true"/);
  assert.equal(loading.replace(/<[^>]+>/g, ""), "", "no text at all, so no amount and no NT$0");
  const error = renderToStaticMarkup(<TenantHomeError locale="zh-TW" />);
  assert.match(error, /role="alert"><p>目前無法載入，請再試一次。<\/p><a class="t-home-outline" href="\/t">再試一次<\/a>/);
  assert.doesNotMatch(error, /NT\$|<button/);
  assert.equal(renderToStaticMarkup(<TenantHomeState view={{ state: "error" }} locale="zh-TW" name="x" company="y" legacy={<b>legacy</b>} />), error);
  assert.equal(renderToStaticMarkup(<TenantHomeState view={{ state: "off" }} locale="zh-TW" name="x" company="y" legacy={<b>legacy</b>} />), "<b>legacy</b>");

  const session = { kind: "tenant", orgId: "o", userId: "u", locale: "zh-TW", name: "陳" } as unknown as Session;
  type R = Awaited<ReturnType<typeof tenantHomeRead>>;
  const readOf = (r: R) => (async () => r) as unknown as typeof tenantHomeRead;
  const readyRead = { state: "ready", bill: { state: "due", overdue: false, balanceMinor: 100, paidMinor: 0, currency: "TWD" },
    facts: facts({ nextDue: { month: "2026-11", dueOn: "2026-11-05" } }), redo: false } as R;
  const asked: unknown[] = [];
  const repairs = (async (_s: Session, leaseId: string) => { asked.push(leaseId); return [{ id: "r", number: "1", title: "t", status: "open", category: "other", created_at: "2026" }]; }) as never;
  const ok = await tenantHomeView(session, "l", { read: (async (_s: Session, leaseId: string, ...rest: unknown[]) => { asked.push([leaseId, ...rest]); return readyRead; }) as never, repairs });
  // Spec-Change: hub stories.md, MGT-169 build clarifications, J3 ruling (TEN-53-AC7).
  assert.deepEqual(ok, { state: "ready", headline: { kind: "due", month: "2026-11", amountMinor: 100, dueOn: "2026-11-05" }, waiting: false, redo: false, currency: "TWD", repairs: [{ id: "r", title: "t", step: "reported" }] });
  assert.deepEqual(asked, [["l"], "l"], "only the selected lease: the v3 reader, then the existing repair reader");
  const redoView = await tenantHomeView(session, "l", { read: readOf({ ...readyRead, redo: true } as R), repairs });
  assert.deepEqual(await tenantHomeView(session, "l", { read: readOf(readyRead), repairs, shared: async () => { throw new Error("fixture"); } }), ok, "without the roommates' repairs the page is still there");
  assert.deepEqual(redoView, { ...ok, redo: true }, "TEN-53-AC7 passes only the redo boolean, leaving the headline unchanged");
  assert.deepEqual((await tenantHomeView(session, "l", { read: readOf({ state: "off" }), repairs })).state, "off");
  assert.deepEqual((await tenantHomeView(session, "l", { read: readOf({ state: "unavailable" }), repairs })).state, "error");
  const quiet = console.error; console.error = () => {};
  try {
    assert.deepEqual((await tenantHomeView(session, "l", { read: readOf(readyRead), repairs: (async () => { throw new Error("db"); }) as never })).state, "error");
    assert.deepEqual((await tenantHomeView(session, "l", { read: (async () => { throw new Error("db"); }) as never, repairs })).state, "error");
  } finally { console.error = quiet; }
});

function shellModule(path: string, open: "more" | null = null) {
  const base = {
    "@/components/link": { __esModule: true, default: "a" }, "next/navigation": { usePathname: () => path },
    "./locale": { useT: () => i18n.makeT("zh-TW"), useLocale: () => "zh-TW" }, "@/server/perms": {}, "@/line-copy": {},
    "./brand": { BrandImage: () => <span /> }, "@/i18n/lanes/repair-owner-policy": {},
  };
  const chrome = compile(source("src/components/chrome.tsx"), base);
  const mocks = {
    ...base, "../../../i18n": i18n, "../../../i18n/lanes/brand-v3": brandCopy, "../../../server/nav-v3": nav,
    "../../brand-v4-frame": brandV4Frame, "../../chrome": chrome, "../role-avatar": { RoleAvatar }, "./icon": { ShellIcon }, "../../../i18n/lanes/brand-v3-tenant-home": laneModule,
    ...(open ? { react: { ...React, useState: () => [{ kind: open, top: 64, left: 8 }, () => {}] } } : {}),
  };
  const shared = compile(source("src/components/v3/shell/shared-shell.tsx"), mocks);
  return compile(source("src/components/v3/tenant/shell.tsx"), { ...mocks, "../shell/shared-shell": shared }) as { TenantShellV3: React.FC<{ locale: "zh-TW" | "en"; view: TenantShellView; children: React.ReactNode }> };
}
const shellView = { name: "陳怡君", place: "信義路四段 120 號 2 樓", company: "安居物業", canSwitchToOwner: false,
  more: [{ id: "lease", href: "/t/lease", label: "我的租約", icon: "doc" as const }, { id: "history", href: "/t/history", label: "查看已結束合約", icon: "doc" as const }],
  notification: { id: "notifications", href: "/t/notifications", label: "通知", icon: "bell" as const } };

test("TEN-55-AC1: tenant tab bar 首頁／繳款／報修／訊息／更多 links the existing routes, with aria-current", () => {
  const expected: Record<string, string | undefined> = { "/t": "home", "/t/": "home", "/t/pay": "pay", "/t/pay?done=1": "pay", "/t/repair": "repair",
    "/t/messages": "messages", "/t/lease": "lease", "/t/history/abc": "history", "/t/notifications": undefined, "/t/payments": undefined };
  for (const [path, id] of Object.entries(expected)) assert.equal(tenantShellCurrent(path, shellView.more), id, path);
  // TEN-63-AC2: 切換租約 is on 首頁's own address, so it is never the current entry.
  const more = [{ id: "switch-lease", href: "/t?leases=choose" }, ...shellView.more];
  for (const [path, id] of Object.entries(expected)) assert.equal(tenantShellCurrent(path, more), id, path);
  for (const [path, id] of [["/t", "home"], ["/t/pay", "pay"], ["/t/repair", "repair"], ["/t/messages", "messages"]] as const) {
    const { TenantShellV3 } = shellModule(path);
    const out = renderToStaticMarkup(<TenantShellV3 locale="zh-TW" view={shellView}><main>page</main></TenantShellV3>);
    const tabs = out.slice(out.indexOf('data-testid="v3-phone-tabs"'));
    assert.match(out, /data-testid="tenant-shell-v3"/);
    assert.match(out, /<link rel="stylesheet" href="\/brand\/v3\/tenant.css"\/>/);
    const links = [...tabs.matchAll(/<a href="([^"]+)" data-area="([a-z]+)"( class="on")?( aria-current="page")?/g)].map(m => [m[1], m[2], Boolean(m[4])]);
    assert.deepEqual(links, [["/t", "home", id === "home"], ["/t/pay", "pay", id === "pay"], ["/t/repair", "repair", id === "repair"], ["/t/messages", "messages", id === "messages"]]);
    assert.deepEqual([...tabs.matchAll(/<\/svg>([^<]+)<\/(?:a|button)>/g)].map(m => m[1]), ["首頁", "繳款", "報修", "訊息", "更多"]);
    assert.match(tabs, /<button type="button" data-area="more" aria-haspopup="menu" aria-expanded="false">/, "更多 opens the menu and is not current");
    assert.match(out, /<div class="wm">租多啦・租客<\/div><div class="cap">陳怡君 你好｜信義路四段 120 號 2 樓<\/div><a class="shell-bell" data-testid="shell-bell" href="\/t\/notifications"/);
    assert.doesNotMatch(out, /收款/);
  }
  const { TenantShellV3 } = shellModule("/t/lease");
  const lease = renderToStaticMarkup(<TenantShellV3 locale="en" view={{ ...shellView, notification: null }}><main /></TenantShellV3>);
  assert.match(lease, /<button type="button" data-area="more" class="on" aria-current="page"/);
  assert.doesNotMatch(lease, /shell-bell/);
  // Spec-Change: copy audit E4
  assert.match(lease, /Home<\/a>.*Pay<\/a>.*Maintenance requests<\/a>.*Messages<\/a>.*More<\/button>/);
  const menu = renderToStaticMarkup(<>{(shellModule("/t/history", "more").TenantShellV3)({ locale: "zh-TW", view: shellView, children: <main /> })}</>);
  assert.match(menu, /role="menuitem" href="\/t\/lease" class="shell-more-entry">.*我的租約.*role="menuitem" href="\/t\/history" class="shell-more-entry" aria-current="page">/);
  assert.equal(tenantShellContext({ name: " ", place: "A 2F" }, "zh-TW"), "A 2F");
  assert.equal(tenantShellContext({ name: "陳", place: null }, "zh-TW"), "陳 你好");
});

test("TEN-52-AC4 rule on this slice: no 收款 or 入帳 in the tenant lane, the tenant shell or 首頁", () => {
  for (const file of ["src/i18n/lanes/brand-v3-tenant-home.ts", "src/components/v3/tenant/shell.tsx", "src/components/v3/tenant/home.tsx",
    "src/components/v3/tenant/home-route.tsx", "src/server/b090-tenant-shell.ts", "public/brand/v3/tenant.css"]) {
    assert.doesNotMatch(source(file), /收款|入帳|收租|代收/, file);
  }
  for (const locale of ["zh-TW", "en"] as const) assert.deepEqual(Object.keys(brandV3TenantHomeCopy(locale)).sort(), Object.keys(brandV3TenantHomeCopy("zh-TW")).sort());
  const css = source("public/brand/v3/tenant.css").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const rule of css.split("}").map(r => r.trim()).filter(r => r && !r.startsWith("@media"))) {
    const selector = rule.replace(/^@media[^{]*\{/, "").split("{")[0].trim();
    // B-090 slice 2 adds its own .v3-tenant-pay block to the same sheet; every rule stays scoped to one tenant page.
    assert.ok(/^html\[data-brand="v2"\]\[data-brand-v3\] \.v3-tenant-(home|pay|repair|lease)\b/.test(selector), selector);
  }
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgb\(/i, "tokens only");
});

// ---------- flag OFF parity: /t and the tenant layout render exactly what origin/main rendered, with the same reads ----------
const stub = (testid: string) => function Stub() { return <i data-stub={testid} />; };
type PageState = { toSign?: string[]; account?: boolean; v3: boolean; leases: unknown[]; leaseId: string | null; history: unknown; money: unknown; idReady: boolean };
function pageMocks(state: PageState, calls: unknown[] = []) {
  const read = <T,>(name: string, value: T) => async (...args: unknown[]) => { calls.push([name, ...args.map(a => typeof a === "object" && a && "orgId" in a ? "session" : a)]); return value; };
  return {
    // PLT-59 OFF: no informational join flash; existing render/read assertions stay unchanged.
    "next/headers": { cookies: async () => ({ get: () => undefined }) },
    "@/components/line-join-notice": { LineJoinNotice: () => null },
    "@/components/notification-center-entry": { NotificationCenterEntry: stub("notification-entry") },
    "@/components/handover-entry": { HandoverEntry: stub("handover-entry") },
    "@/server/consent-gate": { requireCurrentConsent: read("consent", undefined) },
    "@/components/link": { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> },
    "@/i18n": { makeT: () => (key: string, vars?: unknown) => vars ? `${key}:${JSON.stringify(vars)}` : key },
    "@/server/actions": { actionPickLease: "/pick" },
    "@/server/brand-v2": { brandV2EnabledForOrg: read("brand_v2", true) },
    "@/server/brand-v3": { brandV3EnabledForOrg: read("brand_v3", state.v3) },
    "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/tenant-lease": {}, // 4.0 has its own test
    "@/components/v3/tenant/home-route": { TenantHomeV3Route: stub("tenant-home-v3") },
    "@/server/ended-lease-bills": { tenantEndedLeaseBills: async () => { assert.ok(state.v3, "TEN-64 is Brand 3.0 only"); return { state: "ready", bills: [], hasEnded: false }; } }, "@/components/v3/tenant/ended-bills": {}, "@/components/v4/tenant-past": {},
    "@/lib/lease-open": { openLeaseCompany: () => { assert.ok(state.v3, "TEN-64-AC7 is Brand 3.0 only"); } },
    "@/server/tenant-account": { tenantHomeLeases: async (session: Session) => ({
      leases: await read("leases", state.leases)(session),
      accountAllowed: await read("account_gate", state.account ?? false)(session),
    }) },
    "@/i18n/tenant-account": { tenantAccountCopy: () => ({homeLink:"帳號與資料"}) },
    "@/server/esign/signer-ui": { leasesToSign3: read("to_sign", state.toSign ?? []) },
    "@/server/format": { moneyLabel: (m: unknown, c: string) => `${c}:${m}` },
    "@/server/id-docs": { loadLeaseIdCheck: read("id_check", { ready: state.idReady }) },
    "@/server/id-sign-gate": { identityRequiredForSigningFor: read("id_required", true) },
    "@/server/queries": { tenantLeases: read("leases", state.leases), tenantLeaseMoney: read("lease_money", state.money) },
    "@/server/sandbox-data": { displaySampleName: (s: string) => `«${s}»` },
    "@/server/session": { getSession: read("session", { orgId: "org", locale: "zh-TW", name: "陳怡君", leaseId: state.leaseId, kind: "tenant" }) },
    "@/server/tenant-reminder-preferences": { tenantDuePreference: read("due_preference", true) },
    "@/i18n/lanes/reminders": { reminderCopy: () => ({ tenantTitle: "提醒" }) },
    "@/server/tenant-payment-history": { tenantPaymentHistory: read("payment_history", state.history) },
    "@/components/tenant-payment-history": { TenantBillSummary: stub("bill-summary") },
    "@/i18n/tenant-payment-history": { tenantPaymentHistoryCopy: () => ({ unavailable: "unavailable" }) },
  };
}
const lease = (id: string, status = "active") => ({ lease_id: id, firm_name: "安居物業", property_name: "信義路", unit_label: "2F", room_label: null, address_display: null, lease_status: status });

test("TEN-54 / PLT-46: brand_v3 OFF, /t renders byte-for-byte what origin/main rendered, with the same reads and arguments", async () => {
  const before = execFileSync("git", ["show", `${BASE}:src/app/t/page.tsx`], { encoding: "utf8" });
  const money = (status: string) => ({ lease: { rent: "1850000", deposit: "3700000", currency: "TWD", status }, dueMinor: 1850000 });
  const cases = [
    { leases: [lease("a"), lease("b")], leaseId: null, history: { state: "off" }, money: null, idReady: true },
    { leases: [], leaseId: null, history: { state: "off" }, money: null, idReady: true },
    { leases: [lease("a")], leaseId: null, history: { state: "off" }, money: money("active"), idReady: false },
    { leases: [lease("a", "pending_signature")], leaseId: null, history: { state: "off" }, money: money("pending_signature"), idReady: true },
    { leases: [lease("a"), lease("b")], leaseId: "b", history: { state: "ready" }, money: null, idReady: true },
    { leases: [lease("a")], leaseId: null, history: { state: "unavailable" }, money: null, idReady: true },
  ];
  for (const c of cases) {
    const baseCalls: unknown[] = [], headCalls: unknown[] = [];
    const render = async (text: string, calls: unknown[]) => renderToStaticMarkup(await (compile(text, pageMocks({ v3: false, ...c }, calls)).default as () => Promise<React.ReactElement>)());
    const baseline = await render(before, baseCalls);
    assert.equal(await render(source("src/app/t/page.tsx"), headCalls), baseline);
    assert.doesNotMatch(baseline, /tenant-home-v3/);
    // Same reads with the same arguments (the shared reader still gets { view: 'current' } only); the one addition is
    // the flag lookup, right after consent and session (OQ-107).
    assert.deepEqual(headCalls.slice(0, 3), [["consent", undefined, "page"], ["session"], ["brand_v3", "org"]]);
    // Spec-Change B047 Q9 allows exactly one additional account admission; all legacy reads still match.
    assert.deepEqual(headCalls.filter(call => (call as unknown[])[0] === "account_gate"), [["account_gate","session"]]);
    assert.deepEqual(headCalls.filter(call => !["brand_v3","account_gate"].includes(String((call as unknown[])[0]))), baseCalls);
    if (c.leases.length === 1 || c.leaseId) assert.ok(baseCalls.some(call => JSON.stringify(call) === JSON.stringify(["payment_history", "session", c.leaseId ?? "a", { view: "current" }])));
  }
  // ON: the RT-HOME route replaces the body; the lease picker and the empty state stay the existing ones.
  const on = async (c: (typeof cases)[number], calls: unknown[] = []) => renderToStaticMarkup(await (compile(source("src/app/t/page.tsx"), pageMocks({ v3: true, ...c }, calls)).default as () => Promise<React.ReactElement>)());
  const onCalls: unknown[] = [];
  assert.match(await on(cases[2], onCalls), /^<i data-stub="tenant-home-v3"><\/i>$/);
  assert.ok(!onCalls.some(call => (call as unknown[])[0] === "payment_history"), "ON: the legacy body's readers run only if the v3 reader says off");
  assert.match(await on(cases[0]), /data-testid="lease-picker"/);
  // TEN-60: the chooser marks the lease that waits for this person's signature, and no other. OFF reads nothing for it.
  assert.doesNotMatch(await on(cases[0]), /lease-to-sign/);
  const waiting = { ...cases[0], toSign: ["b"] };
  const chooser = await on(waiting);
  assert.equal(chooser.match(/data-testid="lease-to-sign"/g)?.length, 1);
  assert.match(chooser.split("<form")[2], /name="leaseId" value="b".*lease-to-sign">i_pick_to_sign</);
  assert.equal(await on(cases[1]), '<p data-v2-page="t-home">i_empty</p>');
  // B047 link on admitted account settings, even with no selected lease; same existing home body retained.
  for (const v3 of [true,false]) for (const c of [cases[0],cases[1],cases[2]]) {
    const html=renderToStaticMarkup(await (compile(source("src/app/t/page.tsx"),pageMocks({v3,account:true,...c})).default as ()=>Promise<React.ReactElement>)());
    assert.equal((html.match(/data-testid="tenant-account-entry"/g)??[]).length,1);
    assert.match(html, /href="\/t\/account"[^>]*data-testid="tenant-account-entry">帳號與資料<\/a>/);
  }
});

function layoutMocks(state: { v3: boolean; path: string; line: boolean; kind?: string }, calls: unknown[] = []) {
  const read = <T,>(name: string, value: T) => async (...args: unknown[]) => { calls.push([name, ...args.map(a => typeof a === "object" && a && "orgId" in a ? "session" : a)]); return value; };
  return {
    "@/server/line/tenant-entry": { tenantLineEntryEnabled: read("line", state.line) },
    "@/i18n/line-tenant": { lineTenantCopy: () => ({ manage: "LINE 設定" }) },
    "next/headers": { headers: async () => ({ get: () => state.path }) },
    "@/components/link": { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> },
    "next/navigation": { redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); } },
    "@/i18n": { makeT: () => (key: string) => key },
    "@/i18n/tenant-lease-history": { tenantLeaseHistoryCopy: () => ({ link: "查看已結束合約" }) },
    "@/components/brand": { BrandImage: (p: { variant: string }) => <span data-variant={p.variant} /> },
    "@/server/brand-v2": { brandV2EnabledForOrg: read("brand_v2", true) },
    "@/server/consent-gate": { requireCurrentConsent: read("consent", undefined) },
    "@/server/session": { getSession: read("session", { orgId: "org", locale: "zh-TW", name: "陳", kind: state.kind ?? "tenant" }) },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: unknown, p: unknown) => { calls.push(["guard", p]); return s; } },
    "@/server/brand-v3": { brandV3EnabledForOrg: read("brand_v3", state.v3) },
    "@/server/b090-tenant-shell": { tenantShellView: async (_s: unknown, line: boolean) => { calls.push(["tenant_shell"]); return { line }; } },
    "@/components/v3/tenant/shell": { TenantShellV3: ({ view, children }: { view: unknown; children: React.ReactNode }) => <div data-tenant-shell={JSON.stringify(view)}>{children}</div> },
  };
}

test("TEN-55-AC1 / PLT-46: brand_v3 OFF, the tenant layout is unchanged; ON wraps pages in the tenant shell (not the ID task pages)", async () => {
  const before = execFileSync("git", ["show", `${BASE}:src/app/t/layout.tsx`], { encoding: "utf8" });
  const render = async (text: string, mocks: Record<string, unknown>) =>
    renderToStaticMarkup(await (compile(text, mocks).default as (p: { children: React.ReactNode }) => Promise<React.ReactElement>)({ children: <main>page</main> }));
  for (const path of ["/t", "/t/pay", "/t/repair", "/t/messages", "/t/lease", "/t/id", "/t/id/notice", ""]) for (const line of [false, true]) {
    const baseCalls: unknown[] = [], headCalls: unknown[] = [];
    const baseline = await render(before, layoutMocks({ v3: false, path, line }, baseCalls));
    assert.equal(await render(source("src/app/t/layout.tsx"), layoutMocks({ v3: false, path, line }, headCalls)), baseline, `${path}/${line}`);
    assert.doesNotMatch(baseline, /data-tenant-shell/);
    // Same reads; the flag lookup comes after consent and session and before the next data read (OQ-107).
    assert.deepEqual(headCalls.filter(call => (call as unknown[])[0] !== "brand_v3"), baseCalls);
    const at = headCalls.findIndex(call => (call as unknown[])[0] === "brand_v3");
    assert.deepEqual(headCalls.slice(at - 1, at + 2), [["consent", "session", "page", path || "/t"], ["brand_v3", "org"], ["line", "org"]]);
    assert.ok(headCalls.findIndex(call => (call as unknown[])[0] === "session") < at);
    const on = await render(source("src/app/t/layout.tsx"), layoutMocks({ v3: true, path, line }));
    if (path.startsWith("/t/id")) assert.equal(on, baseline, "ID task pages keep their focused frame");
    else assert.equal(on, `<div data-tenant-shell="${JSON.stringify({ line }).replace(/"/g, "&quot;")}"><main>page</main></div>`);
  }
  // P-TEN only: anyone else is still sent to /m first, flag ON or OFF.
  for (const v3 of [false, true]) await assert.rejects(render(source("src/app/t/layout.tsx"), layoutMocks({ v3, path: "/t", line: false, kind: "owner" })), /REDIRECT:\/m/);
});

test("MGT-195-AC5: a bill issued at move-in says why it isn't due on the payment day, also before the lease starts", () => {
  const first = (over: Partial<Parameters<typeof lateBillDay>[0]> = {}) => ({ status: "open", balance: 100, dueOn: "2027-01-01", periodStart: "2027-01-01", issuedOn: "2026-12-25", dueDay: 5, source: "move_in", ...over });
  assert.equal(lateBillDay(first()), 5, "seven days happen to end on the first day of the lease");
  assert.equal(lateBillDay(first({ periodStart: "2027-02-05" })), 5, "signed six weeks ahead: still seven days after the issue day");
  assert.equal(lateBillDay(first({ issuedOn: "2026-12-24", dueOn: "2026-12-31", dueDay: 28 })), 28);
  // The date needs no reason, or 「開立後 7 天」 would not be true.
  assert.equal(lateBillDay(first({ issuedOn: "2026-12-29", dueOn: "2027-01-05" })), undefined, "due on the payment day");
  assert.equal(lateBillDay(first({ issuedOn: "2026-12-24", dueOn: "2026-12-31", dueDay: 31 })), undefined, "due on the last day, the payment day");
  assert.equal(lateBillDay(first({ issuedOn: "2026-12-24" })), undefined, "eight days");
  // A monthly bill never says it for this reason: issued on or before its payment day, it stays silent, whatever its due date.
  for (const issuedOn of ["2026-12-01", "2026-12-25", "2027-01-05"]) for (const days of [0, 4, 7, 11]) {
    const dueOn = new Date(Date.parse(`${issuedOn}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    const monthly = tenantHomeFacts([first({ source: "recurring", issuedOn, dueOn })], "2026-12-25", 0);
    assert.equal(lateBillNote(tenantHomeHeadline(bill(), monthly), monthly), undefined, `${issuedOn} + ${days}`);
  }
  // Nor does any other bill with the same dates.
  for (const source of ["recurring", "utility", "one_off", "import", undefined]) assert.equal(lateBillDay(first({ source })), undefined, source);
  const f = tenantHomeFacts([first()], "2026-12-25", 0), headline = tenantHomeHeadline(bill(), f);
  assert.deepEqual(f.nextDue, { month: "2027-01", dueOn: "2027-01-01", lateDay: 5 });
  assert.match(html(ready(headline, { lateDay: lateBillNote(headline, f) })), /這張帳單的期限是開立後 7 天。之後每月 5 日前繳。/);
});

test("MGT-203-AC1: a bill issued after its payment day tells the tenant why the date differs, and when to pay later on", () => {
  const issued = (over: Partial<Parameters<typeof lateBillDay>[0]> = {}) => ({ status: "open", balance: 100, dueOn: "2027-01-06", periodStart: "2026-12-01", issuedOn: "2026-12-30", dueDay: 5, ...over });
  assert.equal(lateBillDay(issued()), 5);
  assert.equal(lateBillDay(issued({ issuedOn: "2026-12-05", dueOn: "2026-12-05" })), undefined, "issued on the payment day");
  assert.equal(lateBillDay(issued({ issuedOn: "2026-11-28", dueOn: "2026-12-05" })), undefined, "issued exactly 7 days before the payment day");
  assert.equal(lateBillDay(issued({ dueOn: "2027-01-05" })), undefined, "another date than 7 days");
  assert.equal(lateBillDay(issued({ dueDay: 31, issuedOn: "2027-03-01", dueOn: "2027-03-08", periodStart: "2027-02-01" })), 31);
  assert.equal(lateBillDay(issued({ dueDay: 31, issuedOn: "2026-12-24", dueOn: "2026-12-31" })), undefined);
  // 29 and 30 in February are its last day too: issued on the 28th it isn't late, a day after it is.
  for (const dueDay of [29, 30]) {
    assert.equal(lateBillDay(issued({ dueDay, issuedOn: "2027-03-01", dueOn: "2027-03-08", periodStart: "2027-02-01" })), dueDay);
    assert.equal(lateBillDay(issued({ dueDay, issuedOn: "2027-02-28", dueOn: "2027-03-07", periodStart: "2027-02-01" })), undefined);
  }
  for (const missing of [{ issuedOn: null }, { periodStart: null }, { dueDay: null }]) assert.equal(lateBillDay(issued(missing)), undefined);
  const f = tenantHomeFacts([issued()], "2026-12-31", 0);
  assert.deepEqual(f.nextDue, { month: "2026-12", dueOn: "2027-01-06", lateDay: 5 });
  const headline = tenantHomeHeadline(bill(), f);
  assert.equal(lateBillNote(headline, f), 5);
  assert.equal(lateBillNote(tenantHomeHeadline(bill(), { ...f, pendingMinor: 1_850_000 }), { ...f, pendingMinor: 1_850_000 }), undefined, "a waiting report needs no date");
  assert.match(html(ready(headline, { lateDay: 5 })), /這張帳單的期限是開立後 7 天。之後每月 5 日前繳。/);
  assert.match(html(ready(headline, { lateDay: 31 })), /之後每月最後一天前繳。/);
  assert.match(html(ready(headline, { lateDay: 5 }), "en"), /This bill is due 7 days after it was issued\. After that, pay by day 5 of each month\./);
  assert.doesNotMatch(html(ready(headline)), /tenant-bill-late/);
});
