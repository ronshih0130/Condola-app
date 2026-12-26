import type { BillRow, MonthBills, TodayMonthly, TodayTurns } from "../lib/b3-today";
import { customRolesAdmitted, guardEffectiveSession } from "./b017-custom-role-governance";
import { readTodaySnoozes, snoozeCandidates } from "./b077-today-snooze";
import { todayBillsNotice } from "./b169-bills";
import { BANK_ADMISSION_SQL_FOR_TEST } from "./b3-bank-month";
import { reportBillsFrom, reportBillsParams, reportBillsSql, type ReportBill, type ReportBillRow } from "./b3-money-month";
import { OVERDUE_TURN_LIST_LIMIT, OVERDUE_TURNS_SQL, overdueTurnsFrom, type OverdueTurnListRow } from "./b3-overdue-turns";
import { PAYMENT_TURN_LIST_LIMIT, PAYMENT_TURNS_SQL, paymentTurnsFrom, type PaymentTurnCount, type PaymentTurnListRow } from "./b3-payment-turns";
import { RENTAL_TURN_LIST_LIMIT, RENTAL_TURNS_SQL, rentalToday, rentalTurnsFrom, type RentalTurnCount, type RentalTurnListRow } from "./b3-rental-turns";
import { staffRepairTodayTurns } from "./b3-repair-turns";
import { monthCloseFrom, TODAY_BANK_SQL_FOR_TEST, TODAY_KIND_FLAGS, TODAY_MONTH_CLOSE_SQL_FOR_TEST, TODAY_REPLY_SQL_FOR_TEST, type MonthCloseSqlRow } from "./b3-today-kinds";
import { repairFactsFrom, repairFactsSql, todayRepairRows, type RepairFactRow, type RepairJobFacts } from "./b3-today-repairs";
import { companySwitchOn, leaseEndSwitchOn, ownSwitch, readCompanySwitches, type CompanySwitches } from "./company-switches";
import { svcOn, txOn, type svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { companySigningsToday3 } from "./esign/signer-ui";
import { readTodaySignings } from "./esign/today-reads";
import { readLeaseSteps } from "./today-lease-steps";
import { isMoveOutNoticeGloballyEnabled, moveOutNoticeAdmitted } from "./move-out-notice";
import { requireOrgScope } from "./org-guard";
import { RENTED_LEASE_SQL } from "./property-occupancy";
import { PageConnection } from "./page-connection";
import { can } from "./perms";
import { dashboard } from "./queries";
import { remindersNamed } from "./reminders-not-sent";
import { SharedRead, type Answers, type Ask, type ReadSettings } from "./shared-read";
import { tenantThreadCreateOn } from "./tenant-thread";
import { LEASES_WITHOUT_BILL_SQL } from "./leases-without-bill";
import { ENDED_BILLS_SQL, withEndedBills, type EndedBill } from "./today-ended-bills";
import { readTodayMonthlyTurn, readTodayTurn, readTodayTurns, TODAY_READS, todayAccess, type TodayFigure } from "./today-v3";
import type { Session } from "./types";
import { vendorLinkOn } from "./vendor-link-rules";

/**
 * Everything 今天 (/m, Brand 3.0) reads besides the setup card, for one page load.
 *
 * Each list's own reader opens its own transaction and asks again who the viewer is: about 190 statements for one page,
 * ten at once. Here the lists of one load take turns on ONE connection, in three short transactions one after the other:
 *  - the service gateway's repairs, which share-lock the viewer's session row until it commits, so nothing waits in it;
 *  - the signed-in person's (row security, one read-only snapshot, one admission): payments, rentals, overdue bills, bank,
 *    month close, replies, the month's bills, the small numbers and the repairs' titles;
 *  - the service gateway's signings, failed signing invitations, reminders that weren't sent and 「稍後再說」.
 * With the company's switch `today_pipeline` the statements of one transaction leave together instead of each waiting for
 * the answer to the one before (page-connection.ts, shared-read.ts). The first group is the opening statements and the
 * role check; no list is sent before all of them have been answered. Without the switch the same statements go one by one.
 * A load holds that one connection and never waits for another while it does, so any number of loads finish on a small pool.
 * The SQL, the row rules, the role each list asks for (app.has_role in the same snapshot as the rows) and the failure
 * rule (refused is an absent list, a failure is that list's own "can't read") are the readers' own; they still answer
 * every other page. The answers live as long as this call: nothing is kept for the next request or another person.
 * A company with custom roles keeps the separate readers, whose guards re-resolve the role before and inside each read.
 */
export type TodayPageData = {
  turns: TodayTurns; monthly: TodayMonthly | undefined;
  interim: { tickets: number; rooms: number; occupied: number } | undefined;
  /** A figure that could not be read, as opposed to one that is not for this person (MGT-193-AC1). */
  failed: { monthly: boolean; interim: boolean };
  signings: Awaited<ReturnType<typeof companySigningsToday3>> | { state: "off" } | { state: "unavailable" };
  /** MGT-191: the leases that still need a step before they are signed. */
  leaseSteps: Awaited<ReturnType<typeof readLeaseSteps>> | { state: "off" } | { state: "unavailable" };
};

/** A list that errors or meets its own limit (2 s, repairs 5 s) takes out only itself: the next one starts in a fresh
 * transaction. This bounds their sum when the whole database is slow: what has not started by then is "can't read".
 * The signings and 「稍後再說」 come last and count from their own start, so slow lists before them do not take them away. */
const TODAY_READ_MS = 10_000;
/** The month's bills and the small numbers never had a limit of their own. They get 5 s, and later than the lists. The
 * months of the reported bills are asked behind them, so they may start as late: a slow figure does not take them away. */
const FIGURES_MS = 15_000;
const LIST: ReadSettings = { limit: "2s", seqscan: "on" }, FIGURE: ReadSettings = { limit: "5s", seqscan: "on" };
/** The payment reports and their bills' months keep the planner hint of b3-payment-turns.ts. */
const PAYMENT: ReadSettings = { limit: "2s", seqscan: "off" };
const off = { state: "off" as const };

export async function readTodayPage(input: Session): Promise<TodayPageData> {
  const session = await guardEffectiveSession(input, "dash.view");
  return session.customRole || customRolesAdmitted(session.liveOrgId ?? session.orgId) ? readTodaySeparately(session) : readTodayTogether(session);
}

/** The readers of the other pages, at most two at a time (the shell and the setup card are the other two). */
export async function readTodaySeparately(session: Session): Promise<TodayPageData> {
  let free = 2;
  const waiting: (() => void)[] = [];
  const turn = async <T>(read: () => Promise<T>): Promise<T> => {
    if (free) free -= 1; else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await read(); } finally { const next = waiting.shift(); if (next) next(); else free += 1; }
  };
  const [turns, monthly, legacy, signings, leaseSteps] = await Promise.all([
    readTodayTurns(session, {
      enabled: s => turn(() => TODAY_READS.enabled(s)), payments: s => turn(() => TODAY_READS.payments(s)),
      rentals: s => turn(() => TODAY_READS.rentals(s)), overdue: s => turn(() => TODAY_READS.overdue(s)),
      roomUnits: (s, rentals) => turn(() => TODAY_READS.roomUnits(s, rentals)), repairs: s => turn(() => TODAY_READS.repairs(s)),
      bank: s => turn(() => TODAY_READS.bank(s)), monthClose: s => turn(() => TODAY_READS.monthClose(s)),
      reply: s => turn(() => TODAY_READS.reply(s)), inviteFailures: s => turn(() => TODAY_READS.inviteFailures(s)), reminders: s => turn(() => TODAY_READS.reminders(s)),
      snoozes: (s, candidates) => turn(() => TODAY_READS.snoozes(s, candidates)),
    }),
    turn(() => readTodayMonthlyTurn(session)),
    readTodayTurn(() => turn(async () => ({ state: "ready" as const, data: await dashboard(session) })), "interim"),
    // MGT-158-AC6: independent of the operations rows; a failed read is T-FAIL, never "all done".
    readTodayTurn(() => turn(() => companySigningsToday3(session)), "signings"),
    readTodayTurn(() => turn(() => readLeaseSteps(session)), "leaseSteps"),
  ]);
  return { turns, monthly: monthly.state === "ready" ? monthly.data : undefined, signings, leaseSteps,
    interim: legacy.state === "ready" ? { tickets: legacy.data.tickets, rooms: legacy.data.rooms, occupied: legacy.data.occupied } : undefined,
    failed: { monthly: monthly.state === "unavailable", interim: legacy.state === "unavailable" } };
}

/** Who the viewer is in this company now, for every list, plus the month of the bills figure. $1 org, $2 session, $3 user,
 * $4 environment, $5 live org, $6 the planner hint the first list runs under (see PAYMENT). */
const ADMISSION_SQL = `SELECT app.has_role($1::uuid, '{admin,manager,accountant}'::org_role[]) AS money,
  app.has_role($1::uuid, '{admin,manager}'::org_role[]) AS lead, app.has_role($1::uuid, '{admin,accountant}'::org_role[]) AS books,
  bank.valid_scope AND bank.valid_session AS live, bank.enabled AS bank,
  (SELECT to_char(current_date, 'YYYY-MM') FROM organizations WHERE id = $1) AS period,
  (SELECT default_currency FROM organizations WHERE id = $1) AS currency,
  set_config('enable_seqscan', $6::text, true)
 FROM (${BANK_ADMISSION_SQL_FOR_TEST}) bank`;
type Admission = { money: boolean | null; lead: boolean | null; books: boolean | null; live: boolean; bank: boolean; period: string | null; currency: string | null };

/** 報修 and 出租: dashboard()'s own counts, without its money, property and lease lists, which the 3.0 page does not show. */
const INTERIM_SQL = `SELECT
  (SELECT count(*)::int FROM maintenance_tickets WHERE org_id = $1 AND status NOT IN ('resolved','closed','cancelled')) AS tickets,
  ((SELECT count(*) FROM rooms r JOIN units u ON u.id = r.unit_id
     WHERE r.org_id = $1 AND r.archived_at IS NULL AND u.archived_at IS NULL AND u.rental_mode = 'by_room')
   + (SELECT count(*) FROM units u WHERE u.org_id = $1 AND u.archived_at IS NULL AND u.rental_mode = 'whole_unit'))::int AS rooms,
  ((SELECT count(DISTINCT l.target_room_id) FROM leases l JOIN rooms r ON r.id = l.target_room_id JOIN units u ON u.id = r.unit_id
     WHERE l.org_id = $1 AND ${RENTED_LEASE_SQL} AND u.rental_mode = 'by_room')
   + (SELECT count(DISTINCT l.target_unit_id) FROM leases l JOIN units u ON u.id = l.target_unit_id
     WHERE l.org_id = $1 AND ${RENTED_LEASE_SQL} AND u.rental_mode = 'whole_unit'))::int AS occupied`;
/** The one-row answers in one statement. $1 org, $2 now (null = the database clock), $3 to $6 which are asked, $7 the repairs
 * whose titles are asked (null = none). */
const NUMBERS_SQL = `SELECT
  CASE WHEN $3::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_BANK_SQL_FOR_TEST}) x) END AS bank,
  CASE WHEN $4::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_MONTH_CLOSE_SQL_FOR_TEST}) x) END AS "monthClose",
  CASE WHEN $5::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_REPLY_SQL_FOR_TEST}) x) END AS reply,
  CASE WHEN $6::boolean THEN (SELECT to_jsonb(x) FROM (${INTERIM_SQL}) x) END AS interim,
  CASE WHEN $7::uuid[] IS NOT NULL THEN (SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) FROM (${repairFactsSql("$1", "$7")}) x) END AS repairs`;
export const INTERIM_SQL_FOR_TEST = INTERIM_SQL;
type Numbers = {
  bank: { count: number; oldestMonth: string | null; since: string | null } | null; monthClose: MonthCloseSqlRow | null;
  reply: { threads: number; oldest: string | null; onlyThread: string | null } | null; interim: { tickets: number; rooms: number; occupied: number } | null;
  repairs: RepairFactRow[] | null;
};
type NumberKey = keyof Numbers;
/** This month's bill of every rented space: rentRoll()'s rows, joins and amounts, with only the columns the figure adds up. */
const MONTH_BILLS_SQL = `SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]'::jsonb) AS bills FROM (SELECT p.currency, l.id::text AS lease_id, coalesce(inv.due, 0)::text AS due, coalesce(inv.received, 0)::text AS received
  FROM properties p
  JOIN units u ON u.property_id = p.id
  LEFT JOIN rooms r ON r.unit_id = u.id AND r.archived_at IS NULL AND u.rental_mode = 'by_room'
  JOIN leases l ON l.status IN ('pending_signature','active')
   AND ((r.id IS NOT NULL AND l.target_room_id = r.id) OR (r.id IS NULL AND l.target_unit_id = u.id))
  LEFT JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
  LEFT JOIN (SELECT i.lease_id, sum(i.total_minor - i.deposit_settled_minor) AS due, sum(i.paid_minor) AS received FROM invoices i
     WHERE i.org_id = $1 AND i.status NOT IN ('void','written_off') AND i.period_start >= date_trunc('month', current_date)::date
       AND i.period_start < (date_trunc('month', current_date) + interval '1 month')::date
     GROUP BY i.lease_id) inv ON inv.lease_id = l.id
 WHERE p.org_id = $1 AND p.archived_at IS NULL
   AND (u.rental_mode = 'whole_unit' OR r.id IS NOT NULL OR NOT EXISTS (
     SELECT 1 FROM rooms rx WHERE rx.unit_id = u.id AND rx.archived_at IS NULL AND u.rental_mode = 'by_room'))
 ORDER BY p.name, u.label, r.label, l.id) b`;
/** MGT-233: beside them how many leases have their bill of this month and how many have none. */
const monthSql = (counts: string) => `SELECT m.bills, ${counts} AS counts FROM (${MONTH_BILLS_SQL}) m`;
/** With lease_end_invoices: also what leases that are over add to the figure. */
const monthWithEndedSql = (counts: string) => `SELECT m.bills, ${counts} AS counts, (SELECT coalesce(jsonb_agg(to_jsonb(e)), '[]'::jsonb) FROM (${ENDED_BILLS_SQL}) e) AS ended FROM (${MONTH_BILLS_SQL}) m`;

const refused = () => new FlowError("errors.forbidden");
const answer = async <T>(asked: PromiseSettledResult<T>): Promise<T> => { if (asked.status === "rejected") throw asked.reason; return asked.value; };
const conflict = (error: unknown) => (error as { cause?: { code?: unknown } } | null)?.cause?.code === "40001";

async function readTodayTogether(session: Session): Promise<TodayPageData> {
  const org = session.orgId, deadline = Date.now() + TODAY_READ_MS, figuresBy = Date.now() + FIGURES_MS;
  const access = todayAccess(session), settled = !session.needsSandbox;
  // Off, or a failed switch read: every list is absent, or every list is "can't read". Nothing below is asked for them.
  const gate = Object.values(access).some(Boolean)
    ? await readTodayTurn(async () => ({ state: "ready" as const, switches: await readCompanySwitches(org) }), "gate") : off;
  const switches = gate.state === "ready" && gate.switches.today ? gate.switches : null;
  const absent = gate.state === "unavailable" ? { state: "unavailable" as const } : off;
  const connection = new PageConnection(gate.state === "ready" && gate.switches.on.today_pipeline === true);
  const paymentsFirst = switches !== null && access.paymentAllowed;
  const person = new SharedRead<Admission>(
    work => connection.use(on => txOn(on.opening, session.userId, () => work(on), requireOrgScope(session), { isolation: "repeatable read", readOnly: true, statementLimitMs: 2_000 })),
    async client => {
      const viewer = (await client.query<Admission>(ADMISSION_SQL,
        [org, session.sessionId, session.userId, session.environment, session.liveOrgId, paymentsFirst ? "off" : "on"])).rows[0];
      if (!viewer) throw new Error("Missing Today admission");
      return viewer;
    }, deadline, paymentsFirst ? PAYMENT : LIST);
  /** The gateway readers' own limits, company and environment (beginRepairSnapshot, and the snooze reader's), with the
   * opening statements. */
  const service = (limit: "2s" | "5s", by: number) => new SharedRead<void>(
    work => connection.use(on => svcOn(on.opening, session.userId, () => work(on), { isolation: "repeatable read" })),
    async client => {
      await client.query(`SELECT set_config('statement_timeout', $3, true), set_config('lock_timeout', '1s', true),
      set_config('app.active_org_id', $1, true), set_config('app.env', $2, true)`, [org, session.environment, limit]);
    }, by);
  const gateway = (shared: SharedRead<void>): typeof svc => (_user, work) => shared.read(client => work(client));

  /** One list of the signed-in person: the role in the transaction's own snapshot first; refused, nothing is asked. */
  const list = <Row, T>(settings: ReadSettings & { by?: number }, role: (viewer: Admission) => boolean | null, ask: () => { sql: string; values: unknown[] }, from: (row: Row) => T): Ask<Admission, T> => ({
    ...settings, from: from as (row: never) => T,
    ask: viewer => { if (role(viewer) !== true) throw refused(); return ask(); },
  });
  type PaymentRow = { counts: PaymentTurnCount[]; rows: PaymentTurnListRow[] };
  const payments = () => list(PAYMENT, viewer => viewer.money, () => ({ sql: PAYMENT_TURNS_SQL, values: [org, PAYMENT_TURN_LIST_LIMIT] }), (row: PaymentRow) => row);
  const overdue = () => list(LIST, viewer => viewer.money, () => ({ sql: OVERDUE_TURNS_SQL, values: [org, new Date().toISOString(), session.environment, OVERDUE_TURN_LIST_LIMIT] }),
    (row: { counts: { count: number }[]; rows: OverdueTurnListRow[] }) => overdueTurnsFrom(row.counts[0]?.count, row.rows));
  const rentals = (on: CompanySwitches) => list(LIST, viewer => viewer.lead, () => ({ sql: RENTAL_TURNS_SQL, values: [org, rentalToday(new Date()), session.environment,
    ownSwitch(on, "today_dash_vacant"), isMoveOutNoticeGloballyEnabled() && moveOutNoticeAdmitted(on.move_out, on.flags, org), on.renewal === true, RENTAL_TURN_LIST_LIMIT] }),
  (row: { counts: RentalTurnCount[]; rows: (RentalTurnListRow & { unit_id: string | null })[] }) => {
    const rooms = row.rows.filter(r => r.target_kind === "room" && r.kind !== "renewal_ask");
    if (rooms.some(r => !r.unit_id)) throw new Error("Missing rental turn unit");
    return { turns: rentalTurnsFrom(row.counts, row.rows), roomUnits: Object.fromEntries(rooms.map(r => [r.target_id, r.unit_id!])) };
  });
  /** The month of each report's bill, which only decides where its row's link opens. */
  const bills = (on: CompanySwitches, { rows }: PaymentRow) => list({ ...PAYMENT, by: figuresBy }, viewer => viewer.money, () => ({
    sql: `SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]'::jsonb) AS bills FROM (${reportBillsSql(leaseEndSwitchOn(on))}) b`,
    values: reportBillsParams(org, rows.map(row => ({ id: row.id, lease: row.lease_id })), new Date()) }), (row: { bills: ReportBillRow[] }) => reportBillsFrom(row.bills));
  /** The large number: readTodayMonthly, whose three transactions become one snapshot, so the month cannot turn in between. */
  const month = (counts: string, settings = FIGURE): Ask<Admission, TodayMonthly> => ({ ...settings, by: figuresBy,
    ask: ({ period, currency }) => {
      if (!period || !currency) throw new Error("Missing monthly context");
      // Without the switches nobody knows whether ended leases belong in it: no number then, never a smaller one. (Whoever may see
      // the number may see one of the lists, so the switches have been asked.)
      if (gate.state !== "ready") throw new Error("Missing company switches");
      return { sql: leaseEndSwitchOn(gate.switches) ? monthWithEndedSql(counts) : monthSql(counts), values: [org] };
    },
    from: (row: { bills: (BillRow & { lease_id: string })[]; counts: MonthBills | null; ended?: EndedBill[] }, { period, currency }) => ({ ...(row.counts ? { counts: row.counts } : {}), rows: row.ended ? withEndedBills(row.bills, row.ended) : row.bills, month: Number(period!.slice(5)), defaultCurrency: currency! }) });

  /** The small numbers. Refused or switched off is decided here, exactly as each reader decides it.
   * `repairIds`: the repairs whose titles are still to be read, or null. */
  function smallNumbers(repairIds: string[] | null) {
    /** The role each number needs, asked of the snapshot it is read in. The small numbers rest on row security alone. */
    const admits: Record<NumberKey, (role: Admission) => boolean> = {
      bank: role => role.books === true && role.live && role.bank, monthClose: role => role.books === true,
      reply: role => role.lead === true, repairs: role => role.lead === true, interim: () => true,
    };
    const replying = switches !== null && ownSwitch(switches, TODAY_KIND_FLAGS.reply) && tenantThreadCreateOn(switches.tenant_thread, switches.flags, org);
    const asked: Record<NumberKey, boolean> = {
      bank: switches !== null && settled && access.bankAllowed, monthClose: switches !== null && settled && access.monthCloseAllowed,
      reply: switches !== null && settled && access.replyAllowed && replying, interim: can(session, "dash.view"), repairs: repairIds !== null,
    };
    const statement = (keys: NumberKey[]) => ({ sql: NUMBERS_SQL, values: [org, null,
      ...(["bank", "monthClose", "reply", "interim"] as const).map(key => keys.includes(key)), keys.includes("repairs") ? repairIds : null] });
    const all = (Object.keys(asked) as NumberKey[]).filter(key => asked[key]);
    let sent = false;
    /** One statement for all this role may see. */
    const together: Ask<Admission, Partial<Numbers>> = { ...LIST,
      ask: viewer => { sent = true; return statement(all.filter(key => admits[key](viewer))); },
      from: (row: Numbers, viewer) => Object.fromEntries(all.filter(key => admits[key](viewer)).map(key => [key, row[key]])) };
    /** When it fails, each on its own, so one broken number leaves the others. The role is the one of the transaction it
     * is read in, not the one of the failed statement. */
    const one = <K extends NumberKey>(key: K): Ask<Admission, Numbers[K]> => ({ ...(key === "interim" ? { ...FIGURE, by: figuresBy } : LIST),
      ask: viewer => { if (!admits[key](viewer)) throw refused(); return statement([key]); }, from: (row: Numbers) => row[key] });
    const alone = Object.fromEntries(all.map(key => [key, one(key)])) as { [K in NumberKey]?: Ask<Admission, Numbers[K]> };
    // Not sent and still in time: the transaction could not be opened, and each number would only try that once more.
    return { together, alone, again: () => sent || Date.now() > deadline ? alone : {} };
  }

  /** The signed-in person's transaction. The bills' months need the reports first, so they are asked last; so are the
   * numbers again, if their shared statement failed. */
  async function readPerson(repairIds: string[] | null) {
    const numbers = smallNumbers(repairIds), monthly = can(session, "stmt.view");
    const read = await person.all({
      ...(switches && access.paymentAllowed ? { payments: payments(), overdue: overdue() } : {}),
      ...(switches && access.rentalAllowed ? { rentals: rentals(switches) } : {}),
      numbers: numbers.together, ...(monthly ? { monthly: month(`(${LEASES_WITHOUT_BILL_SQL})`) } : {}),
    }, paymentsFirst ? PAYMENT : undefined);
    const reports = read.payments?.status === "fulfilled" && read.payments.value.rows.length ? read.payments.value : null;
    const again = read.numbers!.status === "rejected" ? numbers.again() : {};
    // The month failed, perhaps by its two counts: once more without them, so the large number doesn't go with the sentence.
    // A refusal is not asked again: it is a FlowError without a cause, a failure of the database one with it (mapDbError).
    const failed = read.monthly?.status === "rejected" && !(read.monthly.reason instanceof FlowError && !read.monthly.reason.cause) ? read.monthly : null;
    const more: Answers<{ bills: Map<string, ReportBill>; monthly: TodayMonthly } & Numbers> = await person.all({ ...(switches && reports ? { bills: bills(switches, reports) } : {}), ...again,
      ...(failed ? { monthly: month("NULL::jsonb", LIST) } : {}) });
    if (failed && more.monthly?.status === "fulfilled") logServerError("leases_without_bill", failed.reason);
    await person.close();

    // When the months can't be read, the rows and counts stand without them, as in staffPaymentTurns.
    const months = !more.bills ? new Map<string, ReportBill>()
      : await answer(more.bills).catch(error => { logServerError("b3_today_payment_bills", error); return new Map<string, ReportBill>(); });
    const turn = <T, R extends { state: string }>(source: string, asked: PromiseSettledResult<T> | undefined, to: (value: T) => R) =>
      asked ? readTodayTurn(async () => to(await answer(asked)), source) : absent;
    const number = async <K extends NumberKey>(key: K): Promise<NonNullable<Numbers[K]>> => {
      if (!numbers.alone[key]) throw refused();
      const all = read.numbers!;
      if (all.status === "fulfilled" && !(key in all.value)) throw refused();
      const value = all.status === "fulfilled" ? all.value[key] : await answer(more[key] as PromiseSettledResult<Numbers[K]> | undefined ?? all);
      if (!value) throw new Error(`Missing Today number ${key}`);
      return value;
    };
    const small = <K extends "bank" | "monthClose" | "reply", R extends { state: string }>(key: K, allowed: boolean, to: (value: NonNullable<Numbers[K]>) => R) =>
      !switches || !allowed ? absent : readTodayTurn(async () => to(await number(key)), key === "monthClose" ? "month_close" : key);
    const lent = await turn("rentals", read.rentals, value => ({ state: "ready" as const, ...value }));
    const [facts] = await Promise.allSettled([repairIds ? number("repairs").then(rows => repairFactsFrom(repairIds, rows)) : {}]);
    return {
      lists: {
        payments: await turn("payments", read.payments, ({ counts, rows }) => paymentTurnsFrom(counts, rows, months)), overdue: await turn("overdue", read.overdue, value => value),
        rentals: lent.state === "ready" ? lent.turns : lent, roomUnits: lent.state === "ready" ? lent.roomUnits : {},
        bank: await small("bank", access.bankAllowed, ({ count, oldestMonth, since }) => ({ state: "ready" as const, count, oldestMonth, since })),
        monthClose: await small("monthClose", access.monthCloseAllowed, monthCloseFrom),
        reply: await small("reply", access.replyAllowed, ({ threads, oldest, onlyThread }) => ({ state: "ready" as const, threads, oldest, ...(onlyThread ? { onlyThread } : {}) })),
      },
      interim: await readTodayTurn(async () => ({ state: "ready" as const, data: await number("interim") }), "interim") as TodayFigure<NonNullable<Numbers["interim"]>>,
      monthly: (monthly ? await readTodayTurn(async () => ({ state: "ready" as const, data: await answer(more.monthly ?? read.monthly!) }), "monthly") : off) as TodayFigure<TodayMonthly>,
      facts,
    };
  }

  try { return await inTurn(); }
  finally { await person.close(); await connection.close(); }

  async function inTurn(): Promise<TodayPageData> {
    // 1. The repairs. Their titles are the signed-in person's to read, so they wait for the next transaction.
    let askTitles: (ids: string[]) => void = () => {}, answerTitles: (read: PromiseSettledResult<Record<string, RepairJobFacts>>) => void = () => {};
    const asked = new Promise<string[]>(resolve => { askTitles = resolve; });
    const titles = new Promise<PromiseSettledResult<Record<string, RepairJobFacts>>>(resolve => { answerTitles = resolve; });
    const first = service("5s", deadline);
    const repairs = switches && access.repairAllowed ? readTodayTurn(() => todayRepairRows(session, {
      turns: s => staffRepairTodayTurns(s, { v3: async () => true, transaction: gateway(first), begun: true }),
      facts: async (_session, ids) => {
        askTitles(ids);
        const read = await titles;
        if (read.status === "rejected") throw read.reason;
        return { enhanced: vendorLinkOn(switches.vendor_link, switches.flags, org), facts: read.value };
      },
    }), "repairs") : Promise.resolve(absent);
    const repairIds = await Promise.race([asked, repairs.then(() => null)]);
    await first.close();

    // 2. The signed-in person's lists and figures.
    const { lists, interim, monthly, facts } = await readPerson(repairIds);
    answerTitles(facts);

    // 3. The signings, and last 「稍後再說」 for the rows that are there: its lock on the session row ends with the commit.
    const last = service("2s", Date.now() + TODAY_READ_MS);
    // MGT-229: a company without reminders is asked nothing about them.
    const remindersAt = switches && access.remindersAllowed && remindersNamed(switches.rent_mail, org) ? new Date() : null;
    const signing = await readTodaySignings(session, switches !== null && access.rentalAllowed, work => last.read(client => work(client)), remindersAt);
    const inviteFailures = switches && access.rentalAllowed
      ? await readTodayTurn(async () => { if (signing.inviteFailures.status === "rejected") throw signing.inviteFailures.reason; return signing.inviteFailures.value; }, "invites") : off;
    const reminders = await readTodayTurn(async () => { if (signing.reminders.status === "rejected") throw signing.reminders.reason; return signing.reminders.value; }, "reminders");
    const turns: TodayTurns = { ...lists, repairs: await repairs, ...(inviteFailures.state !== "off" ? { inviteFailures } : {}), ...(reminders.state !== "off" ? { reminders } : {}) };
    // B-077 / MGT-142-AC7: after the lists, one read for the viewer's current candidates; a failure fails open.
    const snoozes = async () => readTodaySnoozes(session, snoozeCandidates(turns).map(x => x.candidate), { transaction: gateway(last), begun: true });
    // In its own transaction this read waited for a parallel page load of the same viewer; here it asks once more instead.
    const withSnoozes = switches ? { ...turns, snoozes: await readTodayTurn(() => snoozes().catch(error => { if (conflict(error)) return snoozes(); throw error; }), "snoozes") } : turns;
    await last.close();
    await connection.close();
    // Its switch is the one this request already read; were it read again, no connection is held any more.
    const noBills = monthly.state === "ready" ? await todayBillsNotice(session, monthly.data, id => companySwitchOn(id, "billing_previews")).catch(() => undefined) : undefined;
    return {
      turns: withSnoozes, monthly: monthly.state === "ready" ? { ...monthly.data, ...(noBills ? { noBills } : {}) } : undefined, interim: interim.state === "ready" ? interim.data : undefined,
      failed: { monthly: monthly.state === "unavailable", interim: interim.state === "unavailable" },
      signings: await readTodayTurn(async () => { if (signing.signings.status === "rejected") throw signing.signings.reason; return signing.signings.value; }, "signings"),
      leaseSteps: await readTodayTurn(async () => { if (signing.leaseSteps.status === "rejected") throw signing.leaseSteps.reason; return signing.leaseSteps.value; }, "leaseSteps"),
    };
  }
}
