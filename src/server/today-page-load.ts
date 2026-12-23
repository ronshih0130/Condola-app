import type { Client } from "pg";
import type { BillRow, TodayMonthly, TodayTurns } from "../lib/b3-today";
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
import { companySwitchOn, leaseEndSwitchOn, ownSwitch, readCompanySwitches } from "./company-switches";
import { svcOn, txOn, type svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { companySigningsToday3 } from "./esign/signer-ui";
import { readTodaySignings } from "./esign/today-reads";
import { readLeaseSteps } from "./today-lease-steps";
import { helperUrgentAudience, URGENT_ITEMS_SQL, type UrgentItem } from "./helper-urgent";
import { isMoveOutNoticeGloballyEnabled, moveOutNoticeAdmitted } from "./move-out-notice";
import { requireOrgScope } from "./org-guard";
import { PageConnection } from "./page-connection";
import { can } from "./perms";
import { dashboard } from "./queries";
import { SharedRead } from "./shared-read";
import { tenantThreadCreateOn } from "./tenant-thread";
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
 *    month close, replies, the month's bills, the small numbers, urgent items and the repairs' titles;
 *  - the service gateway's signings, failed signing invitations and 「稍後再說」.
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
  /** Urgent items read with the rest; undefined = the section reads for itself. */
  urgent?: () => Promise<UrgentItem[] | null>;
};

/** A list that errors or meets its own limit (2 s, repairs 5 s) takes out only itself: the next one starts in a fresh
 * transaction. This bounds their sum when the whole database is slow: what has not started by then is "can't read".
 * The signings and 「稍後再說」 come last and count from their own start, so slow lists before them do not take them away. */
const TODAY_READ_MS = 10_000;
/** The month's bills and the small numbers never had a limit of their own. They get 5 s, and later than the lists. */
const FIGURES_MS = 15_000;
type Limit = "2s" | "5s";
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
      reply: s => turn(() => TODAY_READS.reply(s)), inviteFailures: s => turn(() => TODAY_READS.inviteFailures(s)),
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
 * $4 environment, $5 live org, $6 whether the payment list is next (see its planner hint in b3-payment-turns.ts). */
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
     WHERE l.org_id = $1 AND l.status IN ('pending_signature','active') AND u.rental_mode = 'by_room')
   + (SELECT count(DISTINCT l.target_unit_id) FROM leases l JOIN units u ON u.id = l.target_unit_id
     WHERE l.org_id = $1 AND l.status IN ('pending_signature','active') AND u.rental_mode = 'whole_unit'))::int AS occupied`;
/** The one-row answers in one statement. $1 org, $2 now (null = the database clock), $3 to $7 which are asked, $8 the repairs
 * whose titles are asked (null = none), $9 the limit of the statement after this one. */
const NUMBERS_SQL = `SELECT
  CASE WHEN $3::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_BANK_SQL_FOR_TEST}) x) END AS bank,
  CASE WHEN $4::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_MONTH_CLOSE_SQL_FOR_TEST}) x) END AS "monthClose",
  CASE WHEN $5::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_REPLY_SQL_FOR_TEST}) x) END AS reply,
  CASE WHEN $6::boolean THEN (SELECT to_jsonb(x) FROM (${INTERIM_SQL}) x) END AS interim,
  CASE WHEN $7::boolean THEN (${URGENT_ITEMS_SQL}) END AS urgent,
  CASE WHEN $8::uuid[] IS NOT NULL THEN (SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) FROM (${repairFactsSql("$1", "$8")}) x) END AS repairs,
  set_config('statement_timeout', $9::text, true)`;
type Numbers = {
  bank: { count: number; oldestMonth: string | null; since: string | null } | null; monthClose: MonthCloseSqlRow | null;
  reply: { threads: number; oldest: string | null; onlyThread: string | null } | null; interim: { tickets: number; rooms: number; occupied: number } | null;
  urgent: UrgentItem[] | null; repairs: RepairFactRow[] | null;
};
type NumberKey = keyof Numbers;
/** This month's bill of every rented space: rentRoll()'s rows, joins and amounts, with only the columns the figure adds up. */
const MONTH_BILLS_SQL = `SELECT p.currency, l.id::text AS lease_id, coalesce(inv.due, 0)::text AS due, coalesce(inv.received, 0)::text AS received
  FROM properties p
  JOIN units u ON u.property_id = p.id
  LEFT JOIN rooms r ON r.unit_id = u.id AND r.archived_at IS NULL AND u.rental_mode = 'by_room'
  JOIN leases l ON l.status IN ('pending_signature','active')
   AND ((r.id IS NOT NULL AND l.target_room_id = r.id) OR (r.id IS NULL AND l.target_unit_id = u.id))
  LEFT JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
  LEFT JOIN (SELECT i.lease_id, sum(i.total_minor) AS due, sum(i.paid_minor) AS received FROM invoices i
     WHERE i.org_id = $1 AND i.status NOT IN ('void','written_off') AND i.period_start >= date_trunc('month', current_date)::date
       AND i.period_start < (date_trunc('month', current_date) + interval '1 month')::date
     GROUP BY i.lease_id) inv ON inv.lease_id = l.id
 WHERE p.org_id = $1 AND p.archived_at IS NULL
   AND (u.rental_mode = 'whole_unit' OR r.id IS NOT NULL OR NOT EXISTS (
     SELECT 1 FROM rooms rx WHERE rx.unit_id = u.id AND rx.archived_at IS NULL AND u.rental_mode = 'by_room'))
 ORDER BY p.name, u.label, r.label, l.id`;

const refused = () => new FlowError("errors.forbidden");
const conflict = (error: unknown) => (error as { cause?: { code?: unknown } } | null)?.cause?.code === "40001";

async function readTodayTogether(session: Session): Promise<TodayPageData> {
  const org = session.orgId, deadline = Date.now() + TODAY_READ_MS, figuresBy = Date.now() + FIGURES_MS;
  const access = todayAccess(session), settled = !session.needsSandbox;
  // Off, or a failed switch read: every list is absent, or every list is "can't read". Nothing below is asked for them.
  const gate = Object.values(access).some(Boolean)
    ? await readTodayTurn(async () => ({ state: "ready" as const, switches: await readCompanySwitches(org) }), "gate") : off;
  const switches = gate.state === "ready" && gate.switches.today ? gate.switches : null;
  const absent = gate.state === "unavailable" ? { state: "unavailable" as const } : off;

  const connection = new PageConnection();
  let paymentsNext = switches !== null && access.paymentAllowed;
  const person = new SharedRead<{ viewer: Admission; limit: Limit }>(
    work => connection.use(client => txOn(client, session.userId, work, requireOrgScope(session), { isolation: "repeatable read", readOnly: true, statementLimitMs: 2_000 })),
    async client => {
      const viewer = (await client.query<Admission>(ADMISSION_SQL,
        [org, session.sessionId, session.userId, session.environment, session.liveOrgId, paymentsNext ? "off" : "on"])).rows[0];
      if (!viewer) throw new Error("Missing Today admission");
      return { viewer, limit: "2s" };
    }, deadline);
  const limited = async (client: Client, open: { limit: Limit | null }, limit: Limit) => {
    if (open.limit !== limit) await client.query("SELECT set_config('statement_timeout', $1, true)", [limit]);
    open.limit = limit;
  };
  const service = new SharedRead<{ limit: Limit | null }>(work => connection.use(client => svcOn(client, session.userId, work, { isolation: "repeatable read" })), async () => ({ limit: null }), deadline);
  let serviceBy = deadline;
  /** The gateway readers' own limits, company and environment (beginRepairSnapshot, and the snooze reader's). */
  const gateway = (limit: Limit): typeof svc => (_user, work) => service.read(async (client, open) => {
    if (open.limit === null) await client.query(`SELECT set_config('statement_timeout', $3, true), set_config('lock_timeout', '1s', true),
      set_config('app.active_org_id', $1, true), set_config('app.env', $2, true)`, [org, session.environment, limit]);
    else await limited(client, open, limit);
    open.limit = limit;
    return work(client);
  }, serviceBy);

  /** One list: the role in this snapshot first, then its rows. */
  const list = <T extends { state: string }>(source: string, allowed: boolean, role: (viewer: Admission) => boolean | null, read: (client: Client, viewer: Admission) => Promise<T>) =>
    switches && allowed ? readTodayTurn(() => person.read(async (client, { viewer }) => {
      if (role(viewer) !== true) throw refused();
      return read(client, viewer);
    }), source) : absent;

  async function readLists() {
    const reports: { row?: { counts: PaymentTurnCount[]; rows: PaymentTurnListRow[] } } = {};
    const listed = await list("payments", access.paymentAllowed, viewer => viewer.money, async client => {
      const row = (await client.query<{ counts: PaymentTurnCount[]; rows: PaymentTurnListRow[] }>(
        // The planner hint stays for the bills' months, which end it; with no report it ends here.
        `SELECT p.counts, p.rows, set_config('enable_seqscan', CASE WHEN jsonb_array_length(p.rows) > 0 THEN 'off' ELSE 'on' END, true)
           FROM (${PAYMENT_TURNS_SQL}) p`, [org, PAYMENT_TURN_LIST_LIMIT])).rows[0];
      const turns = paymentTurnsFrom(row.counts, row.rows, new Map());
      reports.row = row;
      return turns;
    });
    paymentsNext = false;
    const payments = reports.row?.rows.length ? await withBills(reports.row) : listed;
    const overdue = await list("overdue", access.paymentAllowed, viewer => viewer.money, async client => {
      const row = (await client.query<{ counts: { count: number }[]; rows: OverdueTurnListRow[] }>(OVERDUE_TURNS_SQL,
        [org, new Date().toISOString(), session.environment, OVERDUE_TURN_LIST_LIMIT])).rows[0];
      return overdueTurnsFrom(row.counts[0]?.count, row.rows);
    });
    let roomUnits: Record<string, string> = {};
    const rentals = await list("rentals", access.rentalAllowed, viewer => viewer.lead, async client => {
      const row = (await client.query<{ counts: RentalTurnCount[]; rows: (RentalTurnListRow & { unit_id: string | null })[] }>(RENTAL_TURNS_SQL,
        [org, rentalToday(new Date()), session.environment, ownSwitch(switches!, "today_dash_vacant"),
          isMoveOutNoticeGloballyEnabled() && moveOutNoticeAdmitted(switches!.move_out, switches!.flags, org), switches!.renewal === true, RENTAL_TURN_LIST_LIMIT])).rows[0];
      const rooms = row.rows.filter(r => r.target_kind === "room" && r.kind !== "renewal_ask");
      if (rooms.some(r => !r.unit_id)) throw new Error("Missing rental turn unit");
      roomUnits = Object.fromEntries(rooms.map(r => [r.target_id, r.unit_id!]));
      return rentalTurnsFrom(row.counts, row.rows);
    });
    return { payments, overdue, rentals, roomUnits };
  }

  /** The month of each report's bill, which only decides where its row's link opens. When it can't be read, the rows and
   * counts stand without it, as in staffPaymentTurns. */
  async function withBills({ counts, rows }: { counts: PaymentTurnCount[]; rows: PaymentTurnListRow[] }) {
    const bills = await person.read(async (client, { viewer }) => {
      if (viewer.money !== true) throw refused();
      return reportBillsFrom((await client.query<{ bills: ReportBillRow[] }>(
        `SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]'::jsonb) AS bills, set_config('enable_seqscan', 'on', true)
           FROM (${reportBillsSql(leaseEndSwitchOn(switches!))}) b`,
        reportBillsParams(org, rows.map(row => ({ id: row.id, lease: row.lease_id })), new Date()))).rows[0].bills);
    }).catch(error => { logServerError("b3_today_payment_bills", error); return new Map<string, ReportBill>(); });
    return paymentTurnsFrom(counts, rows, bills);
  }

  /** `repairIds`: the repairs whose titles are still to be read, or null. */
  async function readNumbers(repairIds: string[] | null) {
    const ask = (client: Client, open: { limit: Limit }, keys: NumberKey[], next: Limit) => client.query<Numbers>(NUMBERS_SQL, [org, null,
      ...(["bank", "monthClose", "reply", "interim", "urgent"] as const).map(key => keys.includes(key)), keys.includes("repairs") ? repairIds : null, next])
      .then(result => { open.limit = next; return result.rows[0]; });
    const replying = switches !== null && ownSwitch(switches, TODAY_KIND_FLAGS.reply) && tenantThreadCreateOn(switches.tenant_thread, switches.flags, org);
    const urgentOn = helperUrgentAudience(session) && gate.state === "ready" && ownSwitch(gate.switches, "helper_group_test");
    // Refused or switched off is decided here, exactly as each reader decides it; undefined = to be read below.
    const admitted = await readTodayTurn(() => person.read(async (_client, { viewer }) => ({ state: "ready" as const, viewer }), figuresBy), "numbers");
    const viewer = admitted.state === "ready" ? admitted.viewer : null;
    /** The role each number needs, asked of the snapshot it is read in. The small numbers rest on row security alone, and
     * app.helper_urgent_list checks the role itself. */
    const admits: Record<NumberKey, (role: Admission) => boolean> = {
      bank: role => role.books === true && role.live && role.bank, monthClose: role => role.books === true,
      reply: role => role.lead === true, repairs: role => role.lead === true, interim: () => true, urgent: () => true,
    };
    const asked: Record<NumberKey, boolean> = {
      bank: switches !== null && settled && access.bankAllowed, monthClose: switches !== null && settled && access.monthCloseAllowed,
      reply: switches !== null && settled && access.replyAllowed && replying, interim: true, urgent: urgentOn, repairs: repairIds !== null,
    };
    const wanted = (key: NumberKey) => asked[key] && viewer !== null && admits[key](viewer);
    const keys = (Object.keys(asked) as NumberKey[]).filter(wanted);
    // One statement for all; when it fails, each on its own, so one broken number leaves the others. That is a new
    // transaction, so the role is the one it reads, not the one of the failed statement.
    const all = keys.length > 1 ? await person.read((client, open) => ask(client, open, keys, "5s")).catch(() => null) : null;
    const one = async <K extends NumberKey>(key: K): Promise<NonNullable<Numbers[K]>> => {
      const limit = key === "interim" ? "5s" : "2s";
      const value = (all ?? await person.read(async (client, open) => {
        if (!admits[key](open.viewer)) throw refused();
        await limited(client, open, limit);
        return ask(client, open, [key], limit);
      }, key === "interim" ? figuresBy : deadline))[key];
      if (!value) throw new Error(`Missing Today number ${key}`);
      return value;
    };
    const number = async <T extends { state: string }>(key: "bank" | "monthClose" | "reply", allowed: boolean, read: () => Promise<T>) =>
      !switches || !allowed ? absent : !viewer ? { state: admitted.state as "off" | "unavailable" } : wanted(key) ? readTodayTurn(read, key === "monthClose" ? "month_close" : key) : off;
    const bank = await number("bank", access.bankAllowed, async () => { const { count, oldestMonth, since }: NonNullable<Numbers["bank"]> = await one("bank"); return { state: "ready" as const, count, oldestMonth, since }; });
    const monthClose = await number("monthClose", access.monthCloseAllowed, async () => monthCloseFrom(await one("monthClose")));
    const reply = await number("reply", access.replyAllowed, async () => { const { threads, oldest, onlyThread }: NonNullable<Numbers["reply"]> = await one("reply"); return { state: "ready" as const, threads, oldest, ...(onlyThread ? { onlyThread } : {}) }; });
    const interim: TodayFigure<NonNullable<Numbers["interim"]>> = viewer
      ? await readTodayTurn(async () => ({ state: "ready" as const, data: await one("interim") }), "interim") : { state: admitted.state as "off" | "unavailable" };
    const unread = () => new Error("Missing Today admission");
    const [urgent, facts] = await Promise.allSettled([
      !urgentOn ? null : viewer ? one("urgent") : Promise.reject(unread()),
      !repairIds ? {} : viewer ? one("repairs").then(rows => repairFactsFrom(repairIds, rows)) : Promise.reject(unread()),
    ]);
    return { bank, monthClose, reply, interim, urgent, facts };
  }

  /** The large number: readTodayMonthly, whose three transactions become one snapshot, so the month cannot turn in between. */
  async function readMonthly(): Promise<TodayFigure<TodayMonthly>> {
    if (!can(session, "stmt.view")) return off;
    return readTodayTurn(async () => {
      const data = await person.read(async (client, open): Promise<TodayMonthly> => {
        const { period, currency } = open.viewer;
        if (!period || !currency) throw new Error("Missing monthly context");
        await limited(client, open, "5s");
        const rows = (await client.query<BillRow & { lease_id: string }>(MONTH_BILLS_SQL, [org])).rows;
        return { rows, month: Number(period.slice(5)), defaultCurrency: currency };
      }, figuresBy);
      return { state: "ready" as const, data };
    }, "monthly");
  }

  try { return await inTurn(); }
  finally { await Promise.all([person.close(), service.close()]); await connection.close(); }

  async function inTurn(): Promise<TodayPageData> {
    // 1. The repairs. Their titles are the signed-in person's to read, so they wait for the next transaction.
    let askTitles: (ids: string[]) => void = () => {}, answerTitles: (read: PromiseSettledResult<Record<string, RepairJobFacts>>) => void = () => {};
    const asked = new Promise<string[]>(resolve => { askTitles = resolve; });
    const titles = new Promise<PromiseSettledResult<Record<string, RepairJobFacts>>>(resolve => { answerTitles = resolve; });
    const repairs = switches && access.repairAllowed ? readTodayTurn(() => todayRepairRows(session, {
      turns: s => staffRepairTodayTurns(s, { v3: async () => true, transaction: gateway("5s"), begun: true }),
      facts: async (_session, ids) => {
        askTitles(ids);
        const read = await titles;
        if (read.status === "rejected") throw read.reason;
        return { enhanced: vendorLinkOn(switches.vendor_link, switches.flags, org), facts: read.value };
      },
    }), "repairs") : Promise.resolve(absent);
    const repairIds = await Promise.race([asked, repairs.then(() => null)]);
    await service.close();

    // 2. The signed-in person's lists and figures.
    const lists = await readLists();
    const { interim, urgent, facts, ...numbers } = await readNumbers(repairIds);
    answerTitles(facts);
    const monthly = await readMonthly();
    await person.close();

    // 3. The signings, and last 「稍後再說」 for the rows that are there: its lock on the session row ends with the commit.
    serviceBy = Date.now() + TODAY_READ_MS;
    const signing = await readTodaySignings(session, switches !== null && access.rentalAllowed, work => gateway("2s")(session.userId, work));
    const inviteFailures = switches && access.rentalAllowed
      ? await readTodayTurn(async () => { if (signing.inviteFailures.status === "rejected") throw signing.inviteFailures.reason; return signing.inviteFailures.value; }, "invites") : off;
    const turns: TodayTurns = { ...lists, ...numbers, repairs: await repairs, ...(inviteFailures.state !== "off" ? { inviteFailures } : {}) };
    // B-077 / MGT-142-AC7: after the lists, one read for the viewer's current candidates; a failure fails open.
    const snoozes = async () => readTodaySnoozes(session, snoozeCandidates(turns).map(x => x.candidate), { transaction: gateway("2s"), begun: true });
    // In its own transaction this read waited for a parallel page load of the same viewer; here it asks once more instead.
    const withSnoozes = switches ? { ...turns, snoozes: await readTodayTurn(() => snoozes().catch(error => { if (conflict(error)) return snoozes(); throw error; }), "snoozes") } : turns;
    await service.close();
    await connection.close();
    // Its switch is the one this request already read; were it read again, no connection is held any more.
    const noBills = monthly.state === "ready" ? await todayBillsNotice(session, monthly.data, id => companySwitchOn(id, "billing_previews")).catch(() => undefined) : undefined;
    return {
      turns: withSnoozes, monthly: monthly.state === "ready" ? { ...monthly.data, ...(noBills ? { noBills } : {}) } : undefined, interim: interim.state === "ready" ? interim.data : undefined,
      failed: { monthly: monthly.state === "unavailable", interim: interim.state === "unavailable" },
      signings: await readTodayTurn(async () => { if (signing.signings.status === "rejected") throw signing.signings.reason; return signing.signings.value; }, "signings"),
      leaseSteps: await readTodayTurn(async () => { if (signing.leaseSteps.status === "rejected") throw signing.leaseSteps.reason; return signing.leaseSteps.value; }, "leaseSteps"),
      ...(helperUrgentAudience(session) ? { urgent: async () => { if (urgent.status === "rejected") throw urgent.reason; return urgent.value; } } : {}),
    };
  }
}
