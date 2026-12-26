import { todayRepairRows } from "./b3-today-repairs";
import { todayBankTurn, todayMonthCloseTurn, todayReplyTurn } from "./b3-today-kinds";
import { staffPaymentTurns } from "./b3-payment-turns";
import { staffRentalTurns, type StaffRentalTurns } from "./b3-rental-turns";
import { staffOverdueTurns } from "./b3-overdue-turns";
import { readTodaySnoozes, snoozeCandidates } from "./b077-today-snooze";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { query, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm, can } from "./perms";
import { readEndedBills, readMonthBills, withEndedBills } from "./today-ended-bills";
import type { Session } from "./types";
import type { BillRow, TodayMonthly, TodayTurns } from "../lib/b3-today";
import { billPreviewEnabledForOrg, todayBillsNotice } from "./b169-bills";
import { readLeasesWithoutBill } from "./leases-without-bill";
import { remindersNotSentAllowed, remindersNotSentTurn } from "./reminders-not-sent";

/** Forbidden is an absent source; an operational failure is never an empty list. */
export async function readTodayTurn<T extends { state: string }>(read: () => Promise<T>, source?: string): Promise<T | { state: "off" } | { state: "unavailable" }> {
  try { return await read(); }
  catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "off" };
    // MGT-193-AC1: name the source, so the log says which one was slow.
    logServerError(source ? `b3_today_turn_${source}` : "b3_today_turn", error);
    return { state: "unavailable" };
  }
}
/** Presentation lookup only: the rental reader deliberately identifies spaces, not parent units. */
async function roomUnitsFor(session: Session, rentals: StaffRentalTurns): Promise<Record<string, string>> {
  const ids = rentals.state === "ready" ? rentals.mine.filter(row => row.targetKind === "room" && row.kind !== "renewal_ask").map(row => row.targetId) : [];
  if (!ids.length) return {};
  session = await guardEffectiveSession(session, "leases.edit");
  assertPerm(session, "leases.edit"); assertPerm(session, "props.view");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "leases.edit", () =>
    withEffectiveReadAuthority(client, session, "props.view", async () => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      const rows = (await client.query<{ id: string; unit_id: string }>(
        `SELECT r.id::text, r.unit_id::text FROM rooms r JOIN units u ON u.id=r.unit_id AND u.org_id=$1
         WHERE r.org_id=$1 AND r.id=ANY($2::uuid[])`, [session.orgId, ids])).rows;
      const result = Object.fromEntries(rows.map(row => [row.id, row.unit_id]));
      if (ids.some(id => !result[id])) throw new Error("Missing rental turn unit");
      return result;
    })), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}
async function monthlyContext(session: Session) {
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.view", async () => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    const row = (await client.query<{ period: string; currency: string }>(
      "SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM') AS period, default_currency AS currency FROM organizations WHERE id=$1", [session.orgId])).rows[0];
    if (!row) throw new Error("Missing monthly context");
    return row;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}
type MonthlyDeps = { context: typeof monthlyContext; rows: (session: Session) => Promise<(BillRow & { lease_id: string | null })[]>;
  /** MGT-157-AC15: what leases that are over add to the rent roll; nothing without lease_end_invoices. */
  ended?: typeof readEndedBills;
  /** MGT-169-AC5 (R35-TODAY-NOBILL, billing_previews): only the default deps read it, so callers passing their own deps
   * get exactly today's result. */
  bills?: typeof todayBillsNotice;
  /** MGT-233: only the default deps read it, for the same reason; a failure only drops the sentence. */
  counts?: (session: Session) => Promise<Awaited<ReturnType<typeof readLeasesWithoutBill>> | undefined> };
export type TodayFigure<T> = { state: "ready"; data: T } | { state: "off" } | { state: "unavailable" };
const MONTHLY_READS: MonthlyDeps = { context: monthlyContext, rows: readMonthBills, ended: readEndedBills, bills: todayBillsNotice, counts: async session => await billPreviewEnabledForOrg(session.orgId) ? readLeasesWithoutBill(session) : undefined };
export async function readTodayMonthly(session: Session, deps: MonthlyDeps = MONTHLY_READS): Promise<TodayMonthly | undefined> {
  const read = await readTodayMonthlyTurn(session, deps);
  return read.state === "ready" ? read.data : undefined;
}
/** The same read with a failure kept apart from "not for this person", so 今天 can say it in place (MGT-193-AC1). */
export async function readTodayMonthlyTurn(session: Session, deps: MonthlyDeps = MONTHLY_READS): Promise<TodayFigure<TodayMonthly>> {
  if (!can(session, "stmt.view")) return { state: "off" };
  try {
    // Bracket the bills with the company's calendar; omit across month rollover.
    const before = await deps.context(session);
    const roll = await deps.rows(session), rows = deps.ended ? withEndedBills(roll, await deps.ended(session)) : roll;
    const counts = deps.counts ? await deps.counts(session).catch(error => { logServerError("leases_without_bill", error); return undefined; }) : undefined;
    const after = await deps.context(session);
    if (before.period !== after.period || before.currency !== after.currency) return { state: "off" };
    const monthly: TodayMonthly = { rows, month: Number(before.period.slice(5)), defaultCurrency: before.currency, ...(counts ? { counts } : {}) };
    // A failed flag lookup is OFF inside todayBillsNotice; any other failure only drops the sentence.
    const noBills = deps.bills ? await deps.bills(session, monthly).catch(() => undefined) : undefined;
    return { state: "ready", data: noBills ? { ...monthly, noBills } : monthly };
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "off" };
    logServerError("b3_today_monthly", error);
    return { state: "unavailable" };
  }
}
/** Configuration-only service helper; today_dash includes today_home and allowlist admission. */
async function todayOperationsEnabled(session: Session): Promise<boolean> {
  const row = (await query<{ enabled: boolean }>(
    "SELECT app.b042_flag_on('today_dash', $1::uuid) AS enabled",
    [session.environment === "sandbox" ? session.liveOrgId : session.orgId])).rows[0];
  if (!row) throw new Error("Missing Today configuration");
  return row.enabled === true;
}
export type TodayReadDeps = {
  enabled: typeof todayOperationsEnabled; payments: typeof staffPaymentTurns; rentals: typeof staffRentalTurns;
  overdue: typeof staffOverdueTurns; roomUnits: typeof roomUnitsFor; repairs?: typeof todayRepairRows;
  bank?: typeof todayBankTurn; monthClose?: typeof todayMonthCloseTurn; reply?: typeof todayReplyTurn;
  /** B-077: only the default deps read snoozes, so callers passing their own deps get exactly today's result. */
  snoozes?: typeof readTodaySnoozes;
  inviteFailures?: typeof import("./esign/create-signing-state").readInviteFailureTurns;
  /** MGT-229: only the default deps read it, as with the snoozes. */
  reminders?: typeof remindersNotSentTurn;
};
export const TODAY_READS: Required<TodayReadDeps> = {
  enabled: todayOperationsEnabled, payments: staffPaymentTurns, rentals: staffRentalTurns,
  overdue: staffOverdueTurns, roomUnits: roomUnitsFor, repairs: todayRepairRows,
  bank: todayBankTurn, monthClose: todayMonthCloseTurn, reply: todayReplyTurn, snoozes: readTodaySnoozes, inviteFailures: async session => (await import("./esign/create-signing-state")).readInviteFailureTurns(session),
  reminders: remindersNotSentTurn,
};
/** Which lists this session's role may have at all. The 今天 page (today-page-load.ts) asks the same question here. */
export function todayAccess(session: Session) {
  const staffLead = session.role === "admin" || session.role === "manager";
  return {
    paymentAllowed: can(session, "pay.record"),
    rentalAllowed: staffLead && can(session, "leases.edit") && can(session, "props.view"),
    // T-REPAIR: P-ADM and P-MGR only; the accountant and maintenance see no repair rows (MGT-149-AC7).
    repairAllowed: staffLead && can(session, "tickets.update"),
    // T-ROWS-2: the accountant keeps only money rows (bank, month-close); 待你回覆 is admin/manager (messages.send).
    bankAllowed: can(session, "bank.reconcile"),
    monthCloseAllowed: can(session, "month.close") && can(session, "stmt.view"),
    replyAllowed: staffLead && can(session, "messages.send"),
    remindersAllowed: remindersNotSentAllowed(session), // MGT-229-AC5
  };
}
export async function readTodayTurns(session: Session, deps: TodayReadDeps = TODAY_READS): Promise<TodayTurns> {
  const { paymentAllowed, rentalAllowed, repairAllowed, bankAllowed, monthCloseAllowed, replyAllowed, remindersAllowed } = todayAccess(session);
  const none = { payments: { state: "off" as const }, rentals: { state: "off" as const }, overdue: { state: "off" as const }, repairs: { state: "off" as const },
    bank: { state: "off" as const }, monthClose: { state: "off" as const }, reply: { state: "off" as const }, roomUnits: {} };
  if (!paymentAllowed && !rentalAllowed && !repairAllowed && !bankAllowed && !monthCloseAllowed && !replyAllowed && !remindersAllowed) return none;
  const gate = await readTodayTurn(async () => ({ state: "ready" as const, enabled: await deps.enabled(session) }), "gate");
  if (gate.state !== "ready" || !gate.enabled) {
    const state = gate.state === "unavailable" ? "unavailable" as const : "off" as const;
    return { payments: { state }, rentals: { state }, overdue: { state }, repairs: { state }, bank: { state }, monthClose: { state }, reply: { state }, roomUnits: {} };
  }
  const off = { state: "off" as const };
  const [payments, initialRentals, overdue, repairs, bank, monthClose, reply] = await Promise.all([
    paymentAllowed ? readTodayTurn(() => deps.payments(session), "payments") : off,
    rentalAllowed ? readTodayTurn(() => deps.rentals(session), "rentals") : off,
    paymentAllowed ? readTodayTurn(() => deps.overdue(session), "overdue") : off,
    repairAllowed ? readTodayTurn(() => (deps.repairs ?? todayRepairRows)(session), "repairs") : off,
    bankAllowed ? readTodayTurn(() => (deps.bank ?? todayBankTurn)(session), "bank") : off,
    monthCloseAllowed ? readTodayTurn(() => (deps.monthClose ?? todayMonthCloseTurn)(session), "month_close") : off,
    replyAllowed ? readTodayTurn(() => (deps.reply ?? todayReplyTurn)(session), "reply") : off,
  ]);
  let rentals = initialRentals;
  let roomUnits: Record<string, string> = {};
  if (rentals.state === "ready") {
    const result = await readTodayTurn(async () => ({ state: "ready" as const, units: await deps.roomUnits(session, rentals) }), "room_units");
    if (result.state === "ready") roomUnits = result.units;
    else rentals = result;
  }
  const inviteFailures = rentalAllowed && deps.inviteFailures
    ? await readTodayTurn(()=>deps.inviteFailures!(session), "invites") : undefined;
  const reminders = remindersAllowed && deps.reminders ? await readTodayTurn(() => deps.reminders!(session), "reminders") : undefined;
  const turns: TodayTurns = { payments, rentals, overdue, repairs, bank, monthClose, reply, roomUnits,
    ...(inviteFailures && inviteFailures.state !== "off" ? {inviteFailures} : {}), ...(reminders && reminders.state !== "off" ? { reminders } : {}) };
  // B-077 / MGT-142-AC7: after the readers, one list call for the viewer's current candidates; a failure fails open.
  const readSnoozes = deps.snoozes;
  if (!readSnoozes) return turns;
  const candidates = snoozeCandidates(turns).map(x => x.candidate);
  return { ...turns, snoozes: await readTodayTurn(() => readSnoozes(session, candidates), "snoozes") };
}
