import { ManagerStatusTag } from "../components/v3/m/status-tag";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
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
import { compareRepairMine, staffRepairTodayTurns, REPAIR_TODAY_MAX_PAGES, type RepairMatter, type StaffRepairTurns } from "./b3-repair-turns";
import { repairDayNumber, repairWhy, todayRepairRows, type TodayRepairRow, type TodayRepairs } from "./b3-today-repairs";
import { remindersNotSentAllowed } from "./reminders-not-sent";
import { withEndedBills } from "./today-ended-bills";
import type { Session } from "./types";
import type { PaymentTurnMatter, StaffPaymentTurns } from "./b3-payment-turns";
import type { RentalTurnRow, StaffRentalTurns } from "./b3-rental-turns";
import type { StaffOverdueTurns } from "./b3-overdue-turns";
import type { TodayTurns } from "../lib/b3-today";

// MGT-148 (T-ROWS-2) and MGT-149 (T-REPAIR), Round 7 batch 2 frames 「第七輪・第二批」. Synthetic fixtures only.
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
const NOW = new Date("2026-11-16T02:00:00Z");
const session: Session = { kind: "staff", role: "manager", orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "王怡君", email: "fixture@example.invalid", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
const off = { state: "off" } as const;
const avatar = compile(source("src/components/v3/role-avatar.tsx"), { "../../i18n/lanes/brand-v3": copy });
const emptyState = compile(source("src/components/empty-state.tsx"), { "@/components/link": link, "@/i18n": i18n, "./empty-illustration": { EmptyIllustration: () => null } });
const onboarding = compile(source("src/components/onboarding-progress.tsx"), { "@/i18n": i18n, "./empty-state": emptyState });
const today = compile(source("src/components/v3/m/today/today.tsx"), {
  "./row-link": requireHere("../components/v3/m/today/row-link"),
  "@/components/link": link, "../../../../i18n": i18n, "../../../../i18n/lanes/brand-v3": copy,
  "../../../../server/perms": perms,
  "../../../../lib/b3-today": model, "../../../../lib/esign-signer-v3": {}, "../../../../lib/empty-cta": emptyCta, "../../../../server/format": format, "../../../../server/time": time,
  "../../../../server/sandbox-data": { displaySampleName: (name: string) => name }, "../../../onboarding-progress": onboarding,
  "../../../empty-state": emptyState, "../../role-avatar": avatar, "./clear-drawing": compile(source("src/components/v3/m/today/clear-drawing.tsx"), {}),
  "./signup-notice": compile(source("src/components/v3/m/today/signup-notice.tsx"), { "../../../../i18n": i18n }),
  // B-077: the snooze controls render only with turns.snoozes, which these fixtures never set.
  "./snooze": { SnoozeControl: () => null, SnoozedList: () => null, SnoozeProvider: ({ children }: { children: React.ReactNode }) => children },
  // MGT-169-AC5 (harness only, no assertion changed): the no-bill block renders only with monthly.noBills.
  "../../../../i18n/lanes/brand-v3-setup": requireHere("../i18n/lanes/brand-v3-setup"),
  "../../../../i18n/lanes/brand-v3-mgt172": mgt172, "../../../../i18n/lanes/reminders-not-sent": requireHere("../i18n/lanes/reminders-not-sent"), "../../../../i18n/lanes/brand-v3-mgt169": mgt169, "../../../../server/b169-paths": paths,
});
const TodayPage = today.TodayPage as typeof import("../components/v3/m/today/today").TodayPage;
const render = (turns: TodayTurns, extra: Partial<Parameters<typeof TodayPage>[0]> = {}) =>
  renderToStaticMarkup(<TodayPage session={session} turns={turns} query={{}} now={NOW} {...extra} />);

let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
function repair(holder: RepairMatter["holder"], step: RepairMatter["step"], extra: Partial<TodayRepairRow> = {}): TodayRepairRow {
  return { ticketId: id(), rule: holder === "owner" ? "R3" : holder === "vendor" ? (step === "report_cost" ? "R7a" : "R7b") : step === "confirm_cost" ? "R2" : "R8",
    holder, step, viewerCanAct: holder === "manager", since: "2026-11-10T00:00:00Z", sinceExact: false, timezone: "Asia/Taipei",
    place: "景興路套房", title: "洗手台漏水", why: null, dayNumber: null, ...extra };
}
function repairs(mine: TodayRepairRow[], others: TodayRepairRow[] = [], extraCounts: Extract<TodayRepairs, { state: "ready" }>["counts"] = []): TodayRepairs {
  const counts = new Map<string, { holder: RepairMatter["holder"]; step: RepairMatter["step"]; canAct: boolean; count: number }>();
  for (const row of [...mine, ...others]) {
    const key = `${row.holder}:${row.step}:${row.viewerCanAct}`;
    const current = counts.get(key) ?? { holder: row.holder, step: row.step, canAct: row.viewerCanAct, count: 0 };
    current.count++; counts.set(key, current);
  }
  return { state: "ready", counts: [...counts.values(), ...extraCounts], yourTurn: mine.length + extraCounts.filter(c => c.holder === "manager" && c.canAct).reduce((s, c) => s + c.count, 0), mine, others };
}
function payment(rule: "P1" | "P2"): PaymentTurnMatter {
  return { id: `pay-${rule}`, rule, holder: rule === "P1" ? "manager" : "tenant", step: rule === "P1" ? "confirm_payment" : "re_report", since: "2026-11-12T00:00:00Z",
    sinceExact: true, timezone: "Asia/Taipei", amountMinor: 3200000, currency: "TWD", paidOn: "2026-11-11", leaseId: "lease-1", place: "松仁匯 7F", tenantName: "陳先生" };
}
function rental(kind: RentalTurnRow["kind"]): RentalTurnRow {
  return { kind, targetKind: "unit", targetId: `unit-${kind}`, propertyId: "property", place: "民生社區 5F", tenantName: kind === "vacant" ? null : "周小姐",
    leaseId: `lease-${kind}`, date: "2026-12-31", dayNumber: 45, rentMinor: null, rentCurrency: null, reason: kind === "early_vacancy" ? "declined" : null };
}
const payments: StaffPaymentTurns = { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 1 }, { holder: "tenant", step: "re_report", count: 1 }],
  yourTurn: 1, mine: [payment("P1")], others: [payment("P2")] };
const rentals: StaffRentalTurns = { state: "ready", counts: { vacant: 1, renewalAsk: 1, earlyVacancy: 1 }, mine: [rental("vacant"), rental("renewal_ask"), rental("early_vacancy")] };
const overdue: StaffOverdueTurns = { state: "ready", count: 1, others: [{ leaseId: "lease-o", currency: "TWD", amountMinor: "2800000", oldestDueDate: "2026-11-01", oldestMonth: 11,
  singleRentInvoice: true, dayNumber: 4, tenantName: "林小姐", place: "忠孝大樓 3F", reminderCount: null }] };
const empty: TodayTurns = { payments: { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] }, rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 0, earlyVacancy: 0 }, mine: [] },
  overdue: { state: "ready", count: 0, others: [] }, roomUnits: {} };
const kinds = {
  bank: { state: "ready" as const, count: 1, oldestMonth: "2026-10", since: "2026-10-28" },
  monthClose: { state: "ready" as const, row: { period: "2026-10", month: 10, owners: 2, since: "2026-11-01" } },
  reply: { state: "ready" as const, threads: 3, oldest: "2026-11-15T00:00:00Z" },
};
const turnTexts = (html: string, group: "mine" | "others") =>
  [...(html.split(`data-testid="today-${group}"`)[1] ?? "").split("</section>")[0].matchAll(/<span class="v3-today-turn">.*?<\/span><span>(.*?)<\/span>/g)].map(m => m[1]);

test("T-ROWS-2: the link follows Next pending, blocks repeat activation and resets without changing content", () => {
  assert.match(source("src/components/v3/m/today/today.tsx"), /<TodayRowLink href=\{todayRowHref/);
  let pending = false, busy = false;
  let activate!: React.MouseEventHandler<HTMLAnchorElement>;
  const { TodayRowLink } = compile(source("src/components/v3/m/today/row-link.tsx"), {
    "@/components/link": { __esModule: true, useLinkStatus: () => ({ pending }),
      default: ({ onClick, ...props }: React.ComponentProps<"a">) => { activate = onClick!; return <a {...props} />; } },
    react: { ...React, useState: () => [busy, (value: boolean) => { busy = value; }], useLayoutEffect: (effect: () => void) => effect() },
  }) as { TodayRowLink: React.ComponentType<{ href: string; children: React.ReactNode }> };
  const row = () => renderToStaticMarkup(<TodayRowLink href="/m/tickets/a">A</TodayRowLink>);
  const idle = row();
  assert.match(idle, /^<a [^>]*class="v3-today-row"[^>]*>A<\/a>$/);
  for (pending of [true, false]) {
    row(); // flush the status child's layout effect, then render the link with its new state
    const html = row();
    assert.equal(html.includes('aria-busy="true"'), pending);
    assert.equal(html.replace(' aria-busy="true"', ""), idle);
    let blocked = false;
    activate({ preventDefault: () => { blocked = true; } } as React.MouseEvent<HTMLAnchorElement>);
    assert.equal(blocked, pending);
  }
  assert.match(source("public/brand/v3/today.css"), /\.v3-today-row\[aria-busy="true"\] *\{[^}]*opacity: \.55/);
});

test("MGT-116-AC7 / G-LOAD: no route loading boundary; only v3 staff get the in-page fallback", () => {
  assert.deepEqual(readdirSync("src/app", { recursive: true, encoding: "utf8" }).filter(file => basename(file) === "loading.tsx"), []);
  const page = source("src/app/m/tickets/[id]/page.tsx");
  // v2 and non-staff render the original body directly; only Brand 3.0 staff stream it behind the kit skeleton.
  assert.match(page, /export default async function TicketDetailPage\(props: Parameters<typeof TicketDetailBody>\[0\]\) \{\s*await requireCurrentConsent\(undefined, "page"\);\s*const session = await getSession\(\);\s*if \(session\.kind !== "staff" \|\| !\(await brandV3EnabledForOrg\(session\.orgId\)\)\) return TicketDetailBody\(props\);\s*return <Suspense fallback=\{<TicketSkeleton \/>\}><TicketDetailBody \{\.\.\.props\} \/><\/Suspense>;\s*\}/);
  assert.equal((page.match(/<Suspense\b/g) ?? []).length, 1, "one boundary, v3 staff branch only");
  assert.match(page, /^async function TicketDetailBody\(\{$/m, "the original page body, renamed");
  assert.match(page, /function TicketSkeleton\(\) \{\s*return <PageSkeleton>\s*<Skeleton delay=\{false\} kind="line" width=\{60\} \/>\s*<Skeleton delay=\{false\} kind="block" height=\{80\} \/>\s*<Skeleton delay=\{false\} kind="rows" rows=\{3\} columns=\{2\} \/>\s*<\/PageSkeleton>;\s*\}/);
  assert.match(source("src/components/v3/kit/skeleton.tsx"), /<KitRegion className="v3k-skel-delay"><Card as="div">\{children\}<\/Card><\/KitRegion>/);
  const rule = source("public/brand/v3/components.css").split(".v3k-skel-delay {")[1]?.split("}")[0];
  assert.match(rule, /visibility: hidden;/);
  assert.match(rule, /animation: [\w-]+ 0s linear (?:\.3s|300ms) forwards;/);
});

test("T-ROWS-2 / T-REPAIR full frame: kind order, one avatar and sentence per row, whole-row links, no buttons", () => {
  const mineRepairs = [repair("manager", "in_progress", { place: "松仁匯 7F", title: "冷氣不冷", rule: "R8-blocked", why: "link", since: "2026-11-01T00:00:00Z" }),
    repair("manager", "re_estimate", { place: "民生社區 5F", title: "冷氣不冷", rule: "R5" }),
    repair("manager", "dispatch", { place: "信義路 2 樓", title: "浴室天花板滴水", rule: "R6", why: "declined" }),
    repair("manager", "confirm_cost", { sinceExact: true, dayNumber: 1 })];
  const otherRepairs = [repair("owner", "approve_estimate", { viewerCanAct: false, title: "熱水器不熱", since: "2026-11-09T00:00:00Z" }),
    repair("vendor", "do_repair", { viewerCanAct: false, title: "冷氣不冷", since: "2026-11-11T00:00:00Z" }),
    repair("manager", "confirm_cost", { viewerCanAct: false, rule: "R2", since: "2026-11-08T00:00:00Z" })];
  const turns: TodayTurns = { payments, rentals, overdue, roomUnits: {}, repairs: repairs(mineRepairs, otherRepairs), ...kinds };
  const html = render(turns);
  // Headline N counts each matter once; 待你回覆 is one summary row (3 conversations → 1).
  assert.match(html, /王怡君，今天有 11 件待你處理。/);
  assert.match(html, /待你處理・11 件/); assert.match(html, /等待他人・5 件/);
  assert.deepEqual(turnTexts(html, "mine"), ["待你處理・確認已繳款", "待你處理・核對費用・第 1 天", "待你處理・派工", "待你處理・重新估價", "待你處理・處理中",
    "待你處理・回覆", "待你處理・開始對帳", "待你處理・開始月結", "待你處理・詢問續約意願", "待你處理・提早找租客", "待你處理・找新租客"]);
  // 等別人: payment and rental rows first, then repairs by date only.
  assert.deepEqual(turnTexts(html, "others"), ["等租客陳先生重新回報", "等租客林小姐繳款", "等管理方核對費用", "等屋主核准估價", "等廠商到場維修"]);
  for (const text of ["浴室天花板滴水・廠商沒有接", "冷氣不冷・廠商的連結已失效", "1 筆銀行明細尚未對帳", "10 月尚未月結・2 位屋主待收報表", "3 則・最久 26 小時"]) assert.ok(html.includes(text), text);
  for (const href of mineRepairs.map(r => `/m/tickets/${r.ticketId}`).concat(["/m/bank?month=2026-10",
    // Spec-Change: MGT-193-AC2 — the row opens the month it names.
    "/m/close?month=2026-10", "/m/messages"])) assert.ok(html.includes(`href="${href}"`), href);
  assert.equal((html.match(/<li data-turn-kind=/g) ?? []).length, 16);
  assert.equal((html.match(/class="party party-/g) ?? []).length, 16, "one holder avatar per row");
  assert.equal((html.match(/class="party party-o"/g) ?? []).length, 1); assert.equal((html.match(/class="party party-v"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<button|class="btn pri"|rail|逾期 \d+ 天<\/span><\/a><\/li><li data-turn-kind="repair/);
  // T-LINE: every action in kind order, and only the parties that have rows.
  assert.match(html, /確認 1 筆繳款、核對 1 筆費用、派工 1 件、重新估價 1 件、處理中 1 件、回覆 3 則、對帳 1 筆、月結 1 個月、詢問 1 份續約、提早找租客 1 件、找新租客 1 件。另外 5 件在等租客、屋主、廠商和管理方。/);
  // Main line property, second line the repair item; the overdue badge never appears without an agreed date (no source).
  assert.match(html, /<strong>信義路 2 樓<\/strong><span>浴室天花板滴水・廠商沒有接<\/span>/);
  assert.equal((html.match(/逾期 \d+ 天/g) ?? []).length, 1, "only the rent row's badge");
});

test("MGT-149-AC2/AC5: viewer who cannot act reads 等管理方{step}, never 輪到你, and is not counted", () => {
  const blocked = repair("manager", "confirm_cost", { viewerCanAct: false, rule: "R8-blocked" });
  const html = render({ ...empty, repairs: repairs([], [blocked, repair("vendor", "report_cost", { viewerCanAct: false })]) });
  assert.doesNotMatch(render({ ...empty, repairs: repairs([repair("manager", "dispatch", { tenant: "王小明" })], [repair("vendor", "report_cost", { viewerCanAct: false, tenant: "王小明" })]) }), /王小明/, "3.0 names no tenant on a repair");
  // T-WAIT is kept; T-HEAD-VAR names 管理方 last when a staff-held row waits on someone else.
  assert.match(html, /王怡君，今天沒有待你處理的事項。/); assert.match(html, /另外 2 件在等廠商和管理方。/);
  const staffOnly = render({ ...empty, repairs: repairs([], [blocked]) });
  assert.match(staffOnly, /今天沒有待你處理的事項。/); assert.match(staffOnly, /另外 1 件在等管理方。/); assert.match(staffOnly, /等待他人・1 件/);
  assert.match(html, /等管理方核對費用/); assert.match(html, /等廠商回報費用/); assert.doesNotMatch(html, /待你處理・|第 \d+ 天|data-testid="today-mine"/);
  assert.throws(() => render({ ...empty, repairs: repairs([repair("manager", "done")]) }), /Unapproved repair step/);
});

test("sinceExact=false leaves the day clause out; exact waits gain 「・第 {n} 天」 from the property calendar", () => {
  assert.equal(repairDayNumber({ since: "2026-11-15T15:30:00Z", sinceExact: true, timezone: "Asia/Taipei" }, NOW), 2);
  assert.equal(repairDayNumber({ since: "2026-11-15T15:30:00Z", sinceExact: false, timezone: "Asia/Taipei" }, NOW), null);
  assert.equal(repairDayNumber({ since: null, sinceExact: true, timezone: "Asia/Taipei" }, NOW), null);
  const html = render({ ...empty, repairs: repairs([repair("manager", "dispatch")], [repair("owner", "approve_estimate", { viewerCanAct: false, dayNumber: 2, sinceExact: true })]) });
  assert.match(html, /待你處理・派工<\/span>/); assert.match(html, /等屋主核准估價・第 2 天/);
});

test("repair why: R6 declined; R8-blocked link only for expired, unshared (enhanced) or revoked; nothing else is explained", () => {
  const facts = { activeJob: true, expired: false, unshared: false, lastRevoked: false };
  assert.equal(repairWhy({ rule: "R6" }, facts, false), "declined");
  assert.equal(repairWhy({ rule: "R8-blocked" }, { ...facts, expired: true }, false), "link");
  assert.equal(repairWhy({ rule: "R8-blocked" }, { ...facts, unshared: true }, true), "unshared", "MGT-206-AC4: not sent yet isn't expired");
  assert.equal(repairWhy({ rule: "R8-blocked" }, { ...facts, unshared: true, expired: true }, true), "link", "expired before it was sent");
  assert.equal(repairWhy({ rule: "R8-blocked" }, { ...facts, unshared: true }, false), null, "legacy links need no sharing");
  assert.equal(repairWhy({ rule: "R8-blocked" }, facts, true), null, "authorisation/cost guard causes get no clause");
  assert.equal(repairWhy({ rule: "R8-blocked" }, { ...facts, activeJob: false, lastRevoked: true }, false), "link");
  assert.equal(repairWhy({ rule: "R8-blocked" }, { ...facts, activeJob: false }, false), null, "emergency with no job ever");
  for (const rule of ["R2", "R3", "R5", "R7a", "R7b", "R8"] as const) assert.equal(repairWhy({ rule }, { ...facts, expired: true, lastRevoked: true }, true), null, rule);
});

test("MGT-149-AC4: 輪到你 repairs sort by step first, exact before approximate, then oldest, then ticket id", () => {
  const rows = [repair("manager", "in_progress", { since: "2026-01-01T00:00:00Z" }), repair("manager", "re_estimate", { since: "2026-02-01T00:00:00Z" }),
    repair("manager", "dispatch", { since: "2026-11-01T00:00:00Z" }), repair("manager", "dispatch", { since: null }),
    repair("manager", "dispatch", { since: "2026-11-05T00:00:00Z", sinceExact: true }), repair("manager", "confirm_cost", { since: "2026-11-10T00:00:00Z" })];
  const sorted = [...rows].sort(compareRepairMine);
  assert.deepEqual(sorted.map(r => r.step), ["confirm_cost", "dispatch", "dispatch", "dispatch", "re_estimate", "in_progress"]);
  assert.deepEqual(sorted.slice(1, 4).map(r => r.since), ["2026-11-05T00:00:00Z", "2026-11-01T00:00:00Z", null]);
  const overview = model.todayOverview({ ...empty, repairs: repairs([...rows].reverse()) });
  assert.equal(overview.state, "ready");
  if (overview.state === "ready") assert.deepEqual(overview.mine.map(item => item.type === "repair" ? item.row.ticketId : ""), sorted.map(r => r.ticketId));
});

function snapshot(mine: RepairMatter[], others: RepairMatter[] = [], yourTurn = mine.length): Extract<StaffRepairTurns, { state: "ready" }> {
  return { state: "ready", counts: [], yourTurn, mine, others, next: { mine: null, others: null }, detail: null };
}
test("staffRepairTodayTurns reads every 輪到你 page on one repeatable-read client, then keeps the first 50 by step", async () => {
  const older = Array.from({ length: 60 }, (_, i) => repair("manager", "in_progress", { since: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
  const newer = Array.from({ length: 3 }, () => repair("manager", "confirm_cost", { since: "2026-11-15T00:00:00Z" }));
  const all = [...older, ...newer];
  const calls: unknown[][] = [];
  const page = (rows: RepairMatter[], start: number) => ({ ...snapshot(rows.slice(start, start + 50), [], all.length),
    next: { mine: start + 50 < rows.length ? { since: rows[start + 49].since, ticketId: rows[start + 49].ticketId } : null, others: null } });
  let clients = 0;
  const transaction = (async (_user: string, callback: (client: unknown) => Promise<unknown>, options: unknown) => {
    clients++; assert.deepEqual(options, { isolation: "repeatable read" });
    return callback({ query: async (sql: string, args?: unknown[]) => {
      if (!sql.includes("b3_staff_repair_turns")) return { rows: [] };
      calls.push(args ?? []);
      const after = args?.[7] as { ticketId: string } | null;
      return { rows: [{ result: page(all, after ? all.findIndex(r => r.ticketId === after.ticketId) + 1 : 0) }] };
    } });
  }) as never;
  const result = await staffRepairTodayTurns({ ...session, role: "admin" }, { v3: async () => true, transaction });
  assert.equal(clients, 1); assert.equal(calls.length, 2); assert.equal(calls[1][6], "mine");
  assert.equal(result.state, "ready");
  if (result.state !== "ready") return;
  assert.equal(result.yourTurn, 63); assert.equal(result.mine.length, 50);
  assert.deepEqual(result.mine.slice(0, 3).map(r => r.step), ["confirm_cost", "confirm_cost", "confirm_cost"]);
  // A disagreeing snapshot, or more pages than the bound, is unavailable (T-FAIL), never a mis-ordered list.
  const short = (async (_u: string, cb: (client: unknown) => Promise<unknown>) => cb({ query: async (sql: string) =>
    ({ rows: sql.includes("b3_staff_repair_turns") ? [{ result: snapshot(newer, [], 9) }] : [] }) })) as never;
  assert.deepEqual(await staffRepairTodayTurns({ ...session, role: "admin" }, { v3: async () => true, transaction: short }), { state: "unavailable" });
  const endless = (async (_u: string, cb: (client: unknown) => Promise<unknown>) => cb({ query: async (sql: string) =>
    ({ rows: sql.includes("b3_staff_repair_turns") ? [{ result: { ...snapshot(newer, [], 1000), next: { mine: { since: null, ticketId: newer[0].ticketId }, others: null } } }] : [] }) })) as never;
  assert.deepEqual(await staffRepairTodayTurns({ ...session, role: "admin" }, { v3: async () => true, transaction: endless }), { state: "unavailable" });
  assert.equal(REPAIR_TODAY_MAX_PAGES, 20);
  const never = (async () => { throw new Error("transaction must not run"); }) as never;
  assert.deepEqual(await staffRepairTodayTurns(session, { v3: async () => false, transaction: never }), { state: "off" });
  await assert.rejects(staffRepairTodayTurns({ ...session, role: "accountant" }, { v3: async () => true, transaction: never }), (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden");
});

test("todayRepairRows adds the repair item and why facts; maintenance projection is no rows; missing facts fail", async () => {
  const blocked = repair("manager", "dispatch", { rule: "R8-blocked" });
  const facts = async () => ({ enhanced: false, facts: { [blocked.ticketId]: { title: "門鎖卡住", activeJob: true, expired: true, unshared: false, lastRevoked: false } } });
  const result = await todayRepairRows(session, { turns: async () => snapshot([blocked]), facts, now: () => NOW });
  assert.equal(result.state, "ready");
  if (result.state === "ready") { assert.equal(result.mine[0].title, "門鎖卡住"); assert.equal(result.mine[0].why, "link"); assert.equal(result.mine[0].dayNumber, null); }
  assert.deepEqual(await todayRepairRows(session, { turns: async () => ({ ...snapshot([]), projection: "maintenance" as const }), facts: async () => assert.fail("no lookup") }), off);
  await assert.rejects(todayRepairRows(session, { turns: async () => snapshot([blocked]), facts: async () => ({ enhanced: false, facts: {} }) }), /Missing repair row facts/);
  assert.deepEqual(await todayRepairRows(session, { turns: async () => snapshot([]), facts: async () => assert.fail("nothing to look up") }),
    { state: "ready", counts: [], yourTurn: 0, mine: [], others: [] });
  // An admitted row whose presentation lookup is denied is a failure (unavailable), never a silently absent source.
  await assert.rejects(todayRepairRows(session, { turns: async () => snapshot([blocked]), facts: async () => { throw new FlowError("errors.forbidden"); } }),
    (e: unknown) => !(e instanceof FlowError) && /denied/.test(String(e)));
  // A holder/step pair without an approved B6 sentence fails honestly instead of rendering invented text.
  await assert.rejects(todayRepairRows(session, { turns: async () => snapshot([], [repair("vendor", "dispatch", { viewerCanAct: false })]), facts }), /approved sentence/);
});

function readers() {
  return compile(source("src/server/today-v3.ts"), {
    "./b3-today-repairs": { todayRepairRows: async () => assert.fail("default repair reader") },
    "./b3-today-kinds": { todayBankTurn: async () => assert.fail("default bank reader"), todayMonthCloseTurn: async () => assert.fail("default month reader"), todayReplyTurn: async () => assert.fail("default reply reader") },
    "./b3-payment-turns": {}, "./b3-rental-turns": {}, "./b3-overdue-turns": {}, "./b017-custom-role-governance": {}, "./db": {},
    "./errors": { FlowError, logServerError: () => undefined }, "./org-guard": {}, "./perms": perms, "./queries": {},
    // B-077: only the default deps read snoozes; every caller here passes its own deps.
    "./b077-today-snooze": { readTodaySnoozes: () => assert.fail("default snooze reader"), snoozeCandidates: () => [] },
    // MGT-169-AC5 (harness only): like snoozes, only the default deps read the no-bill notice.
    "./b169-bills": { todayBillsNotice: () => assert.fail("default no-bill reader") },
    // MGT-233 (harness only): so are the leases that have no bill yet.
    "./leases-without-bill": { readLeasesWithoutBill: () => assert.fail("default leases without a bill reader") },
    // MGT-157-AC15 (harness only): only the default deps read what leases that are over add.
    "./today-ended-bills": { readEndedBills: () => assert.fail("default ended bills reader"), withEndedBills },
    "./reminders-not-sent": { remindersNotSentAllowed, remindersNotSentTurn: () => assert.fail("default reminders reader") },
  }) as typeof import("./today-v3");
}
const deps = (calls: string[]) => ({
  enabled: async () => true, roomUnits: async () => ({}),
  payments: async () => { calls.push("payments"); return payments; }, rentals: async () => { calls.push("rentals"); return rentals; },
  overdue: async () => { calls.push("overdue"); return overdue; }, repairs: async () => { calls.push("repairs"); return repairs([repair("manager", "dispatch")]); },
  bank: async () => { calls.push("bank"); return kinds.bank; }, monthClose: async () => { calls.push("monthClose"); return kinds.monthClose; },
  reply: async () => { calls.push("reply"); return kinds.reply; },
});

test("roles: the accountant reads money rows only; P-MNT reads nothing; manager has no bank/month-close (perms)", async () => {
  const api = readers();
  for (const [role, expected] of [["accountant", ["payments", "overdue", "bank", "monthClose"]], ["manager", ["payments", "rentals", "overdue", "repairs", "reply"]],
    ["admin", ["payments", "rentals", "overdue", "repairs", "bank", "monthClose", "reply"]], ["maintenance", []]] as const) {
    const calls: string[] = [];
    const turns = await api.readTodayTurns({ ...session, role }, deps(calls));
    assert.deepEqual(calls.sort(), [...expected].sort(), role);
    if (role === "accountant") {
      const html = render(turns, { session: { ...session, role } });
      assert.doesNotMatch(html, /待你回覆|報修|派工|找新租客/); assert.match(html, /銀行對帳/); assert.match(html, /月結/);
      assert.match(html, /今天有 3 件待你處理。/);
    }
  }
  const custom: Session = { ...session, role: "manager", customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "manager", assigned: true, keys: ["tickets.update"], photos: true, audit: false } };
  const calls: string[] = [];
  await api.readTodayTurns(custom, deps(calls));
  assert.deepEqual(calls, ["repairs"], "repair-only custom manager still loads repair work");
});

// Spec-Change: MGT-193-AC1 (changes MGT-148-AC4) — only the count and the missing source are hidden; the other rows stay.
test("a new source failing hides the count and its own rows only; forbidden is absent", async () => {
  for (const key of ["repairs", "bank", "monthClose", "reply"] as const) {
    const html = render({ payments, rentals, overdue, roomUnits: {}, ...kinds, repairs: repairs([repair("manager", "dispatch")]), [key]: { state: "unavailable" } });
    assert.match(html, /<h1[^>]*>王怡君早。<\/h1>/); assert.match(html, new RegExp(`data-missing-source="${key}"`));
    assert.match(html, /data-testid="today-mine"/); assert.match(html, /data-testid="today-others"/);
    assert.doesNotMatch(html, /\d+ 件|待辦暫時讀不到。/);
  }
  const api = readers();
  const result = await api.readTodayTurns({ ...session, role: "admin" }, { ...deps([]), bank: async () => { throw new FlowError("errors.forbidden"); }, reply: async () => { throw new Error("timeout"); } });
  assert.equal(result.bank?.state, "off"); assert.equal(result.reply?.state, "unavailable");
  const view = model.todayOverview(result);
  assert.equal(view.state, "ready"); assert.deepEqual(view.state === "ready" && view.missing, ["reply"]);
});

test("MGT-148-AC5: a kind whose flag is OFF has no row and no count; only kinds with rows are named", () => {
  const html = render({ ...empty, bank: off, monthClose: { state: "ready", row: null }, reply: { state: "ready", threads: 0, oldest: null } });
  assert.match(html, /今天的事項皆已處理完成/); assert.doesNotMatch(html, /銀行對帳|月結|待你回覆|0 則|0 筆/);
  assert.match(html, /收款、出租與租約都看過了/); assert.doesNotMatch(html, /訊息都看過了/);
  assert.match(render({ ...empty, repairs: repairs([]) }), /收款、出租與租約、維修都看過了/);
  const offOnly = model.todayOverview({ payments: off, rentals: off, overdue: off, roomUnits: {}, repairs: off, bank: off, monthClose: off, reply: off });
  assert.equal(offOnly.state, "off");
});

test("T-MORE: more than 50 rows keeps the group's own order; 維修 links its list (GS-41); undrawn one-row kinds get no link", () => {
  const many = Array.from({ length: 62 }, (_, i) => repair("manager", "dispatch", { since: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
  const turns: TodayTurns = { ...empty, repairs: { ...(repairs(many.slice(0, 50)) as Extract<TodayRepairs, { state: "ready" }>), yourTurn: 62,
    counts: [{ holder: "manager", step: "dispatch", canAct: true, count: 62 }] }, bank: kinds.bank };
  const html = render(turns);
  assert.match(html, /今天有 63 件待你處理/); assert.equal((html.match(/<li data-turn-kind=/g) ?? []).length, 50);
  // 待你回覆／對帳／月結 have no drawn 看全部 label: no link (GS-44), though the bank row still counts in N.
  assert.doesNotMatch(html, /銀行對帳・|看全部 1 件/); assert.match(html, /href="\/m\/tickets">看全部 62 件/);
  const few = render({ ...empty, repairs: repairs([repair("manager", "dispatch")]), bank: kinds.bank });
  assert.doesNotMatch(few, /看全部/);
  const waiting = Array.from({ length: 51 }, () => repair("vendor", "do_repair", { viewerCanAct: false }));
  assert.match(render({ ...empty, repairs: { ...(repairs([], waiting.slice(0, 50)) as Extract<TodayRepairs, { state: "ready" }>), counts: [{ holder: "vendor", step: "do_repair", canAct: false, count: 51 }] } }),
    /href="\/m\/tickets">看全部 51 件/);
});

test("MGT-193-AC2: the month-close row names the year only when it is a different one, and stays when no owner is waiting", () => {
  const row = (period: string, owners: number, locale: "zh-TW" | "en" = "zh-TW") => render({ ...empty,
    monthClose: { state: "ready", row: { period, month: Number(period.slice(5)), owners, since: "2026-01-01" } } }, { session: { ...session, locale } });
  assert.match(row("2026-10", 2), />[^<]*10 月尚未月結・2 位屋主待收報表/); assert.doesNotMatch(row("2026-10", 2), /2026 年/);
  assert.match(row("2025-03", 0), /2025 年 3 月尚未月結</); assert.doesNotMatch(row("2025-03", 0), /位屋主待收報表/);
  assert.match(row("2025-03", 0, "en"), /Month 2025-03 not closed yet</);
  assert.match(row("2025-03", 0), /href="\/m\/close\?month=2025-03"/);
});

test("待你回覆 wait label and bank link month; English copy has no raw placeholders", () => {
  const c = copy.brandV3TodayCopy("zh-TW");
  const label = today.waitLabel as (copy: unknown, since: string | null, now: Date) => string;
  assert.equal(label(c, "2026-11-16T01:40:00Z", NOW), "1 小時");
  assert.equal(label(c, "2026-11-14T03:00:00Z", NOW), "47 小時");
  assert.equal(label(c, "2026-11-13T00:00:00Z", NOW), "3 天");
  assert.equal(label(c, null, NOW), "");
  assert.equal(model.bankHref("2026-10"), "/m/bank?month=2026-10"); assert.equal(model.bankHref("bad"), "/m/bank"); assert.equal(model.bankHref(null), "/m/bank");
  const english = render({ payments, rentals, overdue, roomUnits: {}, ...kinds, repairs: repairs([repair("manager", "dispatch", { why: "declined", rule: "R6" })], [repair("owner", "approve_estimate", { viewerCanAct: false })]) },
    { session: { ...session, locale: "en" } });
  assert.match(english, /Your turn · dispatch/); assert.match(english, /Waiting for the owner to approve the estimate/); assert.match(english, /The vendor declined/);
  assert.doesNotMatch(english, /\{[a-z]+\}/i);
});

test("approved new words are used verbatim (screens.md § Round 7 batch 2)", () => {
  const zh = copy.brandV3TodayCopy("zh-TW");
  assert.equal(zh.whyDeclined, "廠商沒有接"); assert.equal(zh.whyLink, "廠商的連結已失效"); assert.equal(zh.whyUnshared, "尚未把連結傳給廠商。請先確認分享內容。");
  assert.equal(zh.bankLine, "{count} 筆銀行明細尚未對帳"); assert.equal(zh.monthCloseLine, "{month} 月尚未月結・{count} 位屋主待收報表");
  assert.equal(zh.replyLine, "{count} 則・最久 {wait}"); assert.equal(zh.waitManager, "等管理方{step}");
  for (const word of ["核對費用", "派工", "重新估價", "處理中", "核准估價", "到場維修", "回報費用"]) assert.ok(Object.values(zh).includes(word), word);
  // Kinds with no data source stay hidden (GS-44): no strings for them ship.
  for (const missing of ["審閱期剩", "付押金", "簽名", "點交", "匯出", "加入失敗", "押金還沒結算", "逾期未完工"]) assert.ok(!JSON.stringify(zh).includes(missing), missing);
});

test("T-HEAD-VAR (Round 7 batch 4): every drawn headline variant, verbatim", () => {
  const headline = (html: string) => [html.match(/<h1[^>]*>(.*?)<\/h1>/)?.[1], html.match(/data-testid="today-supporting">(.*?)<\/p>/)?.[1] ?? null];
  // 有輪到你、也有等別人: 「派工 1 件、處理中 2 件。另外 2 件在等屋主和管理方。」
  const both = render({ ...empty, repairs: repairs([repair("manager", "dispatch"), repair("manager", "in_progress"), repair("manager", "in_progress")],
    [repair("owner", "approve_estimate", { viewerCanAct: false }), repair("manager", "confirm_cost", { viewerCanAct: false, rule: "R2" })]) });
  assert.deepEqual(headline(both), ["王怡君，今天有 3 件待你處理。", "派工 1 件、處理中 2 件。另外 2 件在等屋主和管理方。"]);
  // 有輪到你、沒有等別人: no 「另外…」 sentence.
  const mineOnly = render({ ...empty, payments: { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 1 }], yourTurn: 1, mine: [payment("P1")], others: [] },
    repairs: repairs([repair("manager", "dispatch")]) });
  assert.deepEqual(headline(mineOnly), ["王怡君，今天有 2 件待你處理。", "確認 1 筆繳款、派工 1 件。"]);
  // 沒有輪到你、只有等別人: T-WAIT, never 「0 件」.
  const waitOnly = render({ ...empty, overdue, repairs: repairs([], [repair("vendor", "do_repair", { viewerCanAct: false }), repair("vendor", "report_cost", { viewerCanAct: false })]) });
  assert.deepEqual(headline(waitOnly), ["王怡君，今天沒有待你處理的事項。", "另外 3 件在等租客和廠商。"]);
  assert.doesNotMatch(waitOnly, /0 件/);
  // All four parties, in order; 待你回覆 counts once in N.
  const all = render({ ...empty, overdue, reply: kinds.reply, repairs: repairs([], [repair("manager", "dispatch", { viewerCanAct: false }), repair("vendor", "do_repair", { viewerCanAct: false }),
    repair("owner", "approve_estimate", { viewerCanAct: false })]) });
  assert.deepEqual(headline(all), ["王怡君，今天有 1 件待你處理。", "回覆 3 則。另外 4 件在等租客、屋主、廠商和管理方。"]);
  // No name: drop 「{名字}早，」.
  assert.equal(headline(render({ ...empty, repairs: repairs([repair("manager", "in_progress")]) }, { session: { ...session, name: "" } }))[0], "今天有 1 件待你處理。");
  const zh = copy.brandV3TodayCopy("zh-TW");
  assert.equal(zh.inProgressSummary, "處理中 {count} 件"); assert.equal(zh.partyManager, "管理方");
  assert.doesNotMatch(render({ ...empty, repairs: repairs([repair("owner", "approve_estimate", { viewerCanAct: false })]) }, { session: { ...session, locale: "en" } }), /\{[a-z]+\}/i);
});

// Spec-Change: MGT-172 — even if the feature is ON, a restricted staff member
// keeps their existing Today turns and must not invoke the lease failure reader.
test("MGT-172 Today staff without leases.edit keeps the same turns when room invite is ON", async () => {
  const api = readers();
  const limited: Session = { ...session, role: "manager", customRole: { orgId: session.orgId, userId: session.userId,
    sessionId: session.sessionId, nativeRole: "manager", assigned: true, keys: ["props.view", "tickets.update", "pay.record"], photos: true, audit: false } };
  const fixedRepairs = repairs([repair("manager", "dispatch")]);
  const sources = {...deps([]), repairs: async () => fixedRepairs};
  const expected = await api.readTodayTurns(limited,sources);
  const actual = await api.readTodayTurns(limited,{...sources,inviteFailures:async () => assert.fail("no leases.edit")});
  assert.deepEqual(actual,expected);
  assert.equal("inviteFailures" in actual,false);
  assert.equal(actual.repairs?.state,"ready");
  assert.equal(actual.payments.state,"ready");
});

// Spec-Change: MGT-172 — absent/OFF source remains byte-identical, ON adds only the failure row.
test("MGT-172 AC10 Today failure row and optional source parity", () => {
  const base: TodayTurns={payments:off,rentals:off,overdue:off,roomUnits:{}};
  assert.equal(render({...base,inviteFailures:off}),render(base));
  const failure={invitationId:"fixture-invite",leaseId:"fixture-lease",name:"張家豪",failedAt:"2026-11-16T01:00:00Z",kind:"invite_send_failed" as const};
  const ready={...base,inviteFailures:{state:"ready" as const,rows:[failure]}};
  const overview=model.todayOverview(ready);
  assert.equal(overview.state,"ready");
  if(overview.state==="ready") assert.equal(overview.mineCount,1);
  const html=render(ready);
  assert.match(html,/data-testid="mgt172-today-invite-failure"/);
  assert.match(html,/邀請寄送失敗・張家豪/);
  assert.match(html,/\/m\/leases\/fixture-lease#tenant-invite/);
});

test("MGT-149-AC5 proxy decline takes priority over link expiry and stays out of Today row fields", async () => {
  const matter = { ...repair("manager", "dispatch", { rule: "R8-blocked" }), jobDeclined: true as const };
  const result = await todayRepairRows(session, {
    turns: async () => snapshot([matter]),
    facts: async () => ({ enhanced: true, facts: { [matter.ticketId]: {
      title: matter.title, activeJob: true, expired: true, unshared: false, lastRevoked: false,
    } } }),
  });
  assert.ok(result.state === "ready");
  assert.equal(result.mine[0].why, "declined");
  assert.equal(result.mine[0].dayNumber, null);
  assert.ok(!("jobDeclined" in result.mine[0]));
  assert.match(render({ ...empty, repairs: result }), /廠商沒有接/);
});
