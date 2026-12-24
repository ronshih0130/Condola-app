import type { StaffPaymentTurns } from "../server/b3-payment-turns";
import type { StaffRentalTurns } from "../server/b3-rental-turns";
import type { StaffOverdueTurns } from "../server/b3-overdue-turns";
import type { TodayRepairRow, TodayRepairs } from "../server/b3-today-repairs";
import type { TodayBank, TodayMonthClose, TodayReply } from "../server/b3-today-kinds";
import type { RemindersNotSent } from "../server/reminders-not-sent";
import type { OpenSigningRow } from "../server/esign/v3";
import { mgt180BillHref } from "../components/v3/m/leases/mgt180-rules";
import { snoozable } from "./b077-today-snooze";
export { snoozable, snoozeChoices, returnLabel, type ReturnLabel, type SnoozeChoice } from "./b077-today-snooze";

type Failed = { state: "off" | "unavailable" };
/** B-077 / MGT-142: the viewer's matched snoozes among the current 輪到你 rows (decided in SQL). `today` is the org's
 * calendar day, or null when no candidate was sent. Absent, off or unavailable: 今天 renders exactly as before. */
export type TodaySnoozes = { state: "ready"; today: string | null; matched: { key: string; until: string }[] };
/** Each optional source is a separate reader; absent means not admitted (same as off). */
export type TodayTurns = {
  repairs?: TodayRepairs; payments: StaffPaymentTurns; rentals: StaffRentalTurns; overdue: StaffOverdueTurns; roomUnits: Record<string, string>;
  bank?: TodayBank | Failed; monthClose?: TodayMonthClose | Failed; reply?: TodayReply | Failed;
  snoozes?: TodaySnoozes | Failed;
  /** MGT-172 backend source; Design mockup/UI round will render the approved item. */
  inviteFailures?: import("../server/esign/create-signing-state").InviteFailureTurns;
  /** MGT-229: tenants who may not have received a payment reminder. */
  reminders?: RemindersNotSent | Failed;
  /** MGT-210: leases somebody still has to sign. Only when read; the page itself says so when it can't be. */
  signings?: { state: "ready"; rows: OpenSigningRow[] };
  /** MGT-191: what a lease still needs before it is signed. Only when read, as with the signings. */
  leaseSteps?: { state: "ready"; rows: LeaseStepRow[] };
};
type Read<T> = { state: "ready"; rows: T[] } | { state: "off" } | { state: "unavailable" };
/** The two lists as the page uses them. With electronic signing switched off an open signing has no row of its own, so it
 * must not hide the lease's 「待你處理・簽約」; when the signings could not be read it still does. */
export const withLeaseTurns = (turns: TodayTurns, signings: Read<OpenSigningRow>, steps: Read<LeaseStepRow>): TodayTurns => ({ ...turns,
  ...(signings.state === "ready" ? { signings } : {}),
  ...(steps.state === "ready" ? { leaseSteps: signings.state === "off" ? { ...steps, rows: steps.rows.map(row => ({ ...row, signingOpen: false })) } : steps } : {}) });
/** MGT-191-AC1. `create`: a tenant joined a room and has no lease; `invite`: nobody invited this tenant, or the invitation
 * is no longer valid (`lapsed`); `join`: invited, not joined; `sign`: joined, not signed. `signingOpen`: a signing is out. */
export type LeaseStepRow = { kind: "create" | "invite" | "join" | "sign"; leaseId: string | null; targetId: string | null; contactId: string;
  name: string; place: string; room: string | null; lapsed: boolean; since: string | null; signingOpen: boolean };
export type TodayRow =
  | { type: "payment"; row: Extract<StaffPaymentTurns, { state: "ready" }>["mine"][number] }
  | { type: "rental"; row: Extract<StaffRentalTurns, { state: "ready" }>["mine"][number] }
  | { type: "overdue"; row: Extract<StaffOverdueTurns, { state: "ready" }>["others"][number] }
  | { type: "repair"; row: TodayRepairRow }
  | { type: "bank"; row: { count: number; oldestMonth: string | null; since: string | null } }
  | { type: "monthClose"; row: NonNullable<Extract<TodayMonthClose, { state: "ready" }>["row"]> }
  | { type: "reminders"; row: { people: number; brokenOn: string | null } }
  | { type: "reply"; row: { threads: number; oldest: string | null; onlyThread?: string } }
  | { type: "inviteFailure"; row: import("../server/esign/create-signing-state").InviteFailureTurn }
  | { type: "signing"; row: OpenSigningRow }
  | { type: "leaseStep"; row: LeaseStepRow };
export type TodayMoreKind = "payments" | "vacant" | "renewal" | "early" | "overdue" | "repairs";
export type TodayMore = { href: string; count: number; kind: TodayMoreKind };
export function repairTodayKey(ticketId: string) { return `repair:${ticketId}`; }
export function rowKey(item: TodayRow): string {
  switch (item.type) {
    case "payment": return `payment:${item.row.id}`;
    case "overdue": return `overdue:${item.row.leaseId}:${item.row.currency}`;
    case "repair": return repairTodayKey(item.row.ticketId);
    case "bank": return "bank";
    case "monthClose": return `month-close:${item.row.period}`;
    case "reply": return "reply";
    case "reminders": return "reminders";
    case "inviteFailure": return `invite-failure:${item.row.invitationId}`;
    case "signing": return `signing:${item.row.versionId}`;
    case "leaseStep": return `lease-step:${item.row.leaseId ?? `${item.row.targetId}:${item.row.contactId}`}`;
    default: return `rental:${item.row.kind}:${item.row.targetKind}:${item.row.targetId}`;
  }
}
function rowDate(item: TodayRow): string | null {
  switch (item.type) {
    case "payment": return item.row.since;
    case "overdue": return item.row.oldestDueDate;
    case "repair": return item.row.since;
    case "bank": return item.row.since;
    case "monthClose": return item.row.since;
    case "reply": return item.row.oldest;
    case "reminders": return item.row.brokenOn;
    case "inviteFailure": return item.row.failedAt;
    case "signing": return item.row.signBy;
    case "leaseStep": return item.row.since;
    default: return item.row.date;
  }
}
/** MGT-148-AC3 / MGT-149-AC4 (approved 2026-11-15, 「照你的排序提案」), extending R6 (PR-011):
 * 輪到你: 確認已繳款 → 報修 (核對費用 → 派工 → 重新估價 → 處理中) → 回覆 → 處理請求 → 結算押金 → 安排點交 → 開始對帳
 *   → 開始月結 → 查看原因 → 詢問續約意願 → 提早找租客 → 找新租客;
 * 等別人: 重新回報 → 逾期 → 付押金 → 簽名 → 報修 (date only). Gaps are the kinds with no source yet (GS-44). */
const MINE_RANK = { payment: 0, confirm_cost: 1, dispatch: 2, re_estimate: 3, in_progress: 4, reply: 5, bank: 9, monthClose: 10,
  renewal_ask: 12, early_vacancy: 13, vacant: 14 } as const;
/** MGT-191-AC4: after 安排點交 and before 開始對帳; 「待{姓名}加入」 right before the signing rows. */
const STEP_RANK = { create: 8.1, invite: 8.2, sign: 8.3, join: 9 } as const;
export function kindRank(item: TodayRow): number {
  // MGT-210-AC1: the company's own signature stands before the payment rows; the others keep MGT-148-AC3's place for 簽名.
  if (item.type === "signing") return item.row.mine ? -1 : 10;
  if (item.type === "leaseStep") return STEP_RANK[item.row.kind];
  if (item.type === "payment") return 0;
  if (item.type === "reminders") return 0.5; // MGT-229-AC1: after the reports to confirm
  if (item.type === "inviteFailure") return 11;
  if (item.type === "overdue") return 1;
  if (item.type === "repair") {
    // 等別人 repairs follow payment and rental rows, by date only (MGT-149-AC4).
    if (!(item.row.holder === "manager" && item.row.viewerCanAct)) return 20;
    return (MINE_RANK as Record<string, number>)[item.row.step] ?? MINE_RANK.in_progress;
  }
  if (item.type === "reply" || item.type === "bank" || item.type === "monthClose") return MINE_RANK[item.type];
  return (MINE_RANK as Record<string, number>)[item.row.kind] ?? 30;
}
function exactFirst(a: TodayRow, b: TodayRow): number {
  // Within one repair step, exact waits come before approximate ones (Design Session 2026-11-16).
  return a.type === "repair" && b.type === "repair" && kindRank(a) < 20 ? Number(b.row.sinceExact) - Number(a.row.sinceExact) : 0;
}
export function oldestFirst(rows: TodayRow[], limit = 50): TodayRow[] {
  return [...rows].sort((a, b) => {
    const rank = kindRank(a) - kindRank(b);
    if (rank) return rank;
    const exact = exactFirst(a, b);
    if (exact) return exact;
    const left = rowDate(a), right = rowDate(b);
    const difference = (left ? Date.parse(left) : Infinity) - (right ? Date.parse(right) : Infinity);
    return (Number.isNaN(difference) ? 0 : difference) || rowKey(a).localeCompare(rowKey(b));
  }).slice(0, limit);
}
export type RepairMineStep = "confirm_cost" | "dispatch" | "re_estimate" | "in_progress";
export type WaitingParty = "tenant" | "owner" | "vendor" | "manager";
type LeaseTurns = Pick<TodayTurns, "signings" | "leaseSteps" | "inviteFailures">;
const failedLeases = (failures: LeaseTurns["inviteFailures"]) => failures?.state === "ready" ? failures.rows.map(row => row.leaseId) : [];
/** MGT-191-AC1: one row per lease. The viewer's own signature (MGT-210-AC1) and a failed invitation mail (MGT-172, only while
 * that invitation is open) come first; an open signing gives way to a tenant who has to be invited or to join, and stands for a lease where all have. */
function leaseSteps({ signings, leaseSteps, inviteFailures }: LeaseTurns): LeaseStepRow[] {
  const taken = new Set([...(signings?.rows ?? []).filter(row => row.mine).map(row => row.leaseId), ...failedLeases(inviteFailures)]);
  return (leaseSteps?.rows ?? []).filter(row => !(row.leaseId && taken.has(row.leaseId)) && !(row.kind === "sign" && row.signingOpen));
}
const stepRows = (turns: LeaseTurns, mine: boolean) =>
  leaseSteps(turns).filter(row => (row.kind !== "join") === mine).map(row => ({ type: "leaseStep" as const, row }));
const signingRows = (turns: LeaseTurns, mine: boolean) => {
  const stepped = new Set([...leaseSteps(turns).map(row => row.leaseId), ...(mine ? [] : failedLeases(turns.inviteFailures))]);
  return (turns.signings?.rows ?? []).filter(row => row.mine === mine && !stepped.has(row.leaseId)).map(row => ({ type: "signing" as const, row }));
};
/** MGT-210, MGT-191: the leases to sign, for the page that shows nothing but the set-up list. Inviting and joining are steps
 * of that list itself, so they give no row there; the open signing they would replace then stands. */
export const todaySignings = (turns: TodayTurns) => {
  const own = { ...turns, inviteFailures: undefined, leaseSteps: turns.leaseSteps && { ...turns.leaseSteps, rows: turns.leaseSteps.rows.filter(row => row.kind === "sign") } };
  return { mine: oldestFirst([...signingRows(own, true), ...stepRows(own, true)]), others: oldestFirst(signingRows(own, false)) };
};
/** Whom a signing waits for, once per lease: the company first, then a tenant, then an owner. */
const signingParty = (row: OpenSigningRow): WaitingParty => row.companySigner !== null ? "manager" : row.missing.some(x => x.role === "tenant") ? "tenant" : "owner";
/** MGT-229-AC1: one row for both cases, never a zero. */
const remindersRow = (read: TodayTurns["reminders"]) => read?.state === "ready" && (read.people > 0 || read.brokenOn) ? { people: read.people, brokenOn: read.brokenOn } : null;
/** 輪到你 rows exactly as the readers returned them, before the overview's 50-row cap (B-077 snooze candidates). */
export function todayMineRows({ payments, rentals, repairs, bank, monthClose, reply, inviteFailures, reminders, signings, leaseSteps: steps }: TodayTurns): TodayRow[] {
  const p = payments.state === "ready" ? payments : undefined;
  const r = rentals.state === "ready" ? rentals : undefined;
  const fix = repairs?.state === "ready" ? repairs : undefined;
  const b = bank?.state === "ready" ? bank : undefined;
  const c = monthClose?.state === "ready" ? monthClose : undefined;
  const m = reply?.state === "ready" ? reply : undefined;
  return [
    ...(p?.mine ?? []).map(row => ({ type: "payment" as const, row })), ...(r?.mine ?? []).map(row => ({ type: "rental" as const, row })),
    ...(fix?.mine ?? []).map(row => ({ type: "repair" as const, row })),
    ...(m && m.threads > 0 ? [{ type: "reply" as const, row: { threads: m.threads, oldest: m.oldest, ...(m.onlyThread ? { onlyThread: m.onlyThread } : {}) } }] : []),
    ...(b && b.count > 0 ? [{ type: "bank" as const, row: { count: b.count, oldestMonth: b.oldestMonth, since: b.since } }] : []),
    ...(c?.row ? [{ type: "monthClose" as const, row: c.row }] : []),
    ...(remindersRow(reminders) ? [{ type: "reminders" as const, row: remindersRow(reminders)! }] : []),
    ...(inviteFailures?.state === "ready" ? inviteFailures.rows.map(row => ({ type: "inviteFailure" as const, row })) : []),
    ...signingRows({ signings, leaseSteps: steps, inviteFailures }, true), ...stepRows({ signings, leaseSteps: steps, inviteFailures }, true),
  ];
}
export type TodayCollapsed = { item: TodayRow; until: string };
/** MGT-193-AC1: the sources 今天 names when one can't be read, in the order their lines appear. */
export const TODAY_SOURCES = ["payments", "rentals", "overdue", "repairs", "bank", "monthClose", "reply", "inviteFailures", "reminders"] as const;
export type TodaySource = typeof TODAY_SOURCES[number];
export function todayOverview(turns: TodayTurns) {
  const { payments, rentals, overdue, repairs, bank, monthClose, reply, inviteFailures } = turns;
  // MGT-193-AC1 (changes MGT-125-AC3, MGT-148-AC4): a source that can't be read costs its own rows and every total,
  // never the rows of the sources that did load. Only when nothing at all was read is 今天 itself unavailable.
  const missing: TodaySource[] = TODAY_SOURCES.filter(key => turns[key]?.state === "unavailable");
  if (!turns.signings?.rows.length && !turns.leaseSteps?.rows.length && !TODAY_SOURCES.some(key => turns[key]?.state === "ready")) {
    if (missing.length) return { state: "unavailable" as const };
    return { state: "off" as const };
  }
  const p = payments.state === "ready" ? payments : undefined;
  const r = rentals.state === "ready" ? rentals : undefined;
  const o = overdue.state === "ready" ? overdue : undefined;
  const fix = repairs?.state === "ready" ? repairs : undefined;
  const b = bank?.state === "ready" ? bank : undefined;
  const c = monthClose?.state === "ready" ? monthClose : undefined;
  const m = reply?.state === "ready" ? reply : undefined;
  const repairMine = (step: RepairMineStep) => fix?.counts.filter(x => x.holder === "manager" && x.canAct && x.step === step).reduce((n, x) => n + x.count, 0) ?? 0;
  const steps = stepRows(turns, true), leaseStep = (kind: LeaseStepRow["kind"]) => steps.filter(x => x.row.kind === kind).length;
  const counts = {
    payments: p?.yourTurn ?? 0, confirmCost: repairMine("confirm_cost"), dispatch: repairMine("dispatch"), reEstimate: repairMine("re_estimate"),
    inProgress: repairMine("in_progress"), reply: m && m.threads > 0 ? 1 : 0, bank: b && b.count > 0 ? 1 : 0, monthClose: c?.row ? 1 : 0,
    renewal: r?.counts.renewalAsk ?? 0, early: r?.counts.earlyVacancy ?? 0, vacant: r?.counts.vacant ?? 0,
    companySign: signingRows(turns, true).length, leaseCreate: leaseStep("create"), leaseInvite: leaseStep("invite"), leaseSign: leaseStep("sign"),
    inviteResend: inviteFailures?.state === "ready" ? inviteFailures.rows.length : 0, reminders: remindersRow(turns.reminders) ? 1 : 0,
  };
  // Every 管 matter this viewer can act on counts once; uncapped (MGT-125-AC1, MGT-148-AC4). The repair total is the
  // gateway's own uncapped yourTurn, so a step outside the four approved words is still counted, never dropped.
  // B-077 / MGT-142-AC2: a matched snooze removes its row before the 50-row cap and is subtracted once from the
  // headline and from its kind's count. Payment and 待你回覆 rows never collapse (AC5, AC8), whatever the store says.
  const matched = new Map(turns.snoozes?.state === "ready" ? turns.snoozes.matched.map(x => [x.key, x.until] as const) : []);
  const destination = { ...counts };
  const allMine = todayMineRows(turns);
  const collapsed: TodayCollapsed[] = matched.size ? allMine.flatMap(item => {
    const until = snoozable(item) ? matched.get(rowKey(item)) : undefined;
    return until ? [{ item, until }] : [];
  }) : [];
  let repairCollapsed = 0;
  const stepCount = { confirm_cost: "confirmCost", dispatch: "dispatch", re_estimate: "reEstimate", in_progress: "inProgress" } as const;
  const rentalCount = { renewal_ask: "renewal", early_vacancy: "early", vacant: "vacant" } as const;
  for (const { item } of collapsed) {
    if (item.type === "repair") {
      repairCollapsed++;
      const key = (stepCount as Record<string, keyof typeof counts>)[item.row.step];
      if (key) counts[key]--;
    } else if (item.type === "rental") counts[rentalCount[item.row.kind]]--;
    else if (item.type === "bank") counts.bank = 0;
    else if (item.type === "monthClose") counts.monthClose = 0;
  }
  const mineCount = counts.payments + (fix?.yourTurn ?? 0) - repairCollapsed + counts.reply + counts.bank + counts.monthClose + counts.renewal + counts.early + counts.vacant + counts.inviteResend + counts.companySign + counts.reminders + steps.length;
  const paymentOthers = p?.counts.filter(x => x.holder === "tenant").reduce((sum, x) => sum + x.count, 0) ?? 0;
  const repairOthers = (holder: WaitingParty) => fix?.counts.filter(x => x.holder === holder && !(holder === "manager" && x.canAct)).reduce((n, x) => n + x.count, 0) ?? 0;
  const waiting: Record<WaitingParty, number> = { tenant: paymentOthers + (o?.count ?? 0), owner: repairOthers("owner"), vendor: repairOthers("vendor"), manager: repairOthers("manager") };
  const repairOthersCount = waiting.owner + waiting.vendor + waiting.manager;
  const signingOthers = signingRows(turns, false), joining = stepRows(turns, false);
  for (const { row } of signingOthers) waiting[signingParty(row)]++;
  waiting.tenant += joining.length;
  const othersCount = Object.values(waiting).reduce((sum, n) => sum + n, 0);
  const hidden = new Set(collapsed.map(x => x.item));
  const mine: TodayRow[] = hidden.size ? allMine.filter(item => !hidden.has(item)) : allMine;
  const others: TodayRow[] = [...(p?.others ?? []).map(row => ({ type: "payment" as const, row })), ...(o?.others ?? []).map(row => ({ type: "overdue" as const, row })),
    ...joining, ...signingOthers, ...(fix?.others ?? []).map(row => ({ type: "repair" as const, row }))];
  const shownMine = oldestFirst(mine), shownOthers = oldestFirst(others);
  // T-MORE: the existing kinds and 維修 (GS-41) keep their list link. 待你回覆／對帳／月結 have no drawn 看全部 label, so
  // they get none (GS-44); past the first 50 such a row still counts in N and is named in the supporting line.
  // The link counts are the destination lists' totals, which still include snoozed rows (B-077).
  const mineMore: TodayMore[] = [
    { kind: "payments", href: "/m/payments", count: destination.payments },
    { kind: "repairs", href: "/m/tickets", count: fix?.yourTurn ?? 0 },
    { kind: "renewal", href: "/m/leases", count: destination.renewal },
    { kind: "early", href: "/m/units", count: destination.early }, { kind: "vacant", href: "/m/units", count: destination.vacant },
  ];
  const othersMore: TodayMore[] = [{ kind: "payments", href: "/m/payments", count: paymentOthers }, { kind: "overdue", href: "/m/rent", count: o?.count ?? 0 },
    { kind: "repairs", href: "/m/tickets", count: repairOthersCount }];
  // MGT-229: the tenants of a complete run; a run that broke off has no number.
  // T-LINE numbers: the frame's 「回覆 n 則」 and 「對帳 n 筆」 count messages and bank lines; the headline counts matters.
  const summary = { ...counts, reply: counts.reply ? m!.threads : 0, bank: counts.bank ? b!.count : 0,
    reminders: remindersRow(turns.reminders)?.brokenOn ? 0 : remindersRow(turns.reminders)?.people ?? 0 };
  return { state: "ready" as const, missing, counts, summary, mineCount, othersCount, waiting, mine: shownMine, others: shownOthers,
    // B-077: collapsing can bring the count to 50 or below while a reader list was truncated; keep the links then.
    mineMore: mineCount > 50 || (collapsed.length > 0 && mineCount > shownMine.length) ? mineMore.filter(item => item.count > 0) : [],
    othersMore: othersCount > 50 ? othersMore.filter(item => item.count > 0) : [],
    checkedPayments: !!p || !!o || !!b || !!c, checkedRentals: !!r, checkedRepairs: !!fix,
    collapsed, snoozeToday: turns.snoozes?.state === "ready" ? turns.snoozes.today : null };
}
/** R1-BANK opens on the current month; send the row to the oldest month that still has lines to review. */
export function bankHref(oldestMonth: string | null): string {
  return oldestMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(oldestMonth) ? `/m/bank?month=${oldestMonth}` : "/m/bank";
}
/** One bill's row in its month. `bill` lets the money page find a row past its first page, and send a bill it does not list
 * to the lease page (readMoneyPage). */
function billRowHref(month: string, leaseId: string): string {
  const lease = encodeURIComponent(leaseId);
  return `/m/payments?month=${encodeURIComponent(month)}&tab=all&bill=${lease}#bill-${lease}`;
}
/** The bill's own month. The confirm panel opens only when that one month takes the whole report, and only with
 * pay.record. No known bill month: 待你處理, which lists the reports without a bill, never a guessed month. */
function paymentHref({ id, leaseId, step, bill }: Extract<TodayRow, { type: "payment" }>["row"], payRecord: boolean): string {
  if (!bill) return "/m/payments?tab=yours";
  if (payRecord && step === "confirm_payment" && bill.only) return mgt180BillHref({ month: bill.month, status: "reported", leaseId, reportId: id }, true);
  return billRowHref(bill.month, leaseId);
}
export function todayRowHref(item: TodayRow, roomUnits: Record<string, string>, payRecord = false): string {
  // 待你回覆 is one row for every waiting conversation (MGT-148-AC2): with several, the list is where they all are.
  if (item.type === "reply" && item.row.onlyThread) return `/m/messages/${encodeURIComponent(item.row.onlyThread)}`;
  switch (item.type) {
    case "payment": return paymentHref(item.row, payRecord);
    case "overdue": return item.row.oldestPeriod ? billRowHref(item.row.oldestPeriod, item.row.leaseId) : "/m/rent";
    case "repair": return `/m/tickets/${encodeURIComponent(item.row.ticketId)}`;
    case "bank": return bankHref(item.row.oldestMonth);
    case "monthClose": return `/m/close?month=${encodeURIComponent(item.row.period)}`;
    case "reply": return "/m/messages";
    case "reminders": return "/m/payments/reminders";
    case "inviteFailure": return `/m/leases/${encodeURIComponent(item.row.leaseId)}#tenant-invite`;
    case "signing": return `/m/leases/${encodeURIComponent(item.row.leaseId)}${item.row.mine ? "/esign" : ""}`;
    case "leaseStep": return item.row.kind === "create" ? `/m/leases/new?roomId=${encodeURIComponent(item.row.targetId!)}&tenantId=${encodeURIComponent(item.row.contactId)}`
      : `/m/leases/${encodeURIComponent(item.row.leaseId!)}#${item.row.kind === "sign" ? "lease-signing" : "tenant-invite"}`;
  }
  if (item.row.kind === "renewal_ask") return `/m/leases/${item.row.leaseId}/renewal`; // MGT-193-AC3: 續約, not the lease's first tab
  const unitId = item.row.targetKind === "unit" ? item.row.targetId : roomUnits[item.row.targetId];
  if (!unitId) throw new Error("Missing rental turn unit");
  return `/m/units/${unitId}/invite`;
}

export type BillRow = { currency: string; due: string; received: string };
type BillTotal = { due: bigint; received: bigint; paid: number; total: number };
/** From f81427c payment-turns.tsx: same rent-roll population and integer minor-unit arithmetic. */
export function monthlyBillTotals(rows: BillRow[], defaultCurrency?: string): [string, BillTotal][] {
  const totals = new Map<string, BillTotal>();
  for (const row of rows) {
    const sum = totals.get(row.currency) ?? { due: BigInt(0), received: BigInt(0), paid: 0, total: 0 };
    const due = BigInt(row.due), received = BigInt(row.received);
    sum.due += due; sum.received += received;
    if (due > BigInt(0)) { sum.total++; if (received >= due) sum.paid++; }
    totals.set(row.currency, sum);
  }
  return Array.from(totals).filter(([, sum]) => sum.total > 0)
    .sort(([a], [b]) => a === b ? 0 : a === defaultCurrency ? -1 : b === defaultCurrency ? 1 : a.localeCompare(b));
}
/** MGT-233-AC2: leases whose rent bill of the month stands, and leases that should have one and have none. */
export type MonthBills = { billed: number; missing: number };
export type BillsNotice = { preview: boolean; counts?: MonthBills };
export type TodayMonthly = { rows: BillRow[]; month: number; defaultCurrency: string;
  /** MGT-233-AC2: absent when it could not be read. */
  counts?: MonthBills;
  /** MGT-169-AC5 (R35-TODAY-NOBILL, billing_previews ON): this month has no bill yet; preview = P-ADM / P-ACC get 「預覽帳單」.
   * MGT-233-AC1: with `counts`, the month has bills and some leases still have none. */
  noBills?: BillsNotice };
export function hasMonthlyFigure(data: TodayMonthly | undefined): data is TodayMonthly {
  return data !== undefined && monthlyBillTotals(data.rows).length > 0;
}

/** Headline numbers from the same overview the page renders (repairs included once). */
export function todayTurnCounts(sources: TodayTurns) {
  const overview = todayOverview(sources);
  if (overview.state !== "ready") return { state: overview.state };
  // MGT-193-AC1: with a source missing the totals aren't known, so there is no number to give.
  if (overview.missing.length) return { state: "unavailable" as const };
  return { state: "ready" as const, mine: overview.mineCount, others: overview.othersCount };
}
