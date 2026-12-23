import type { Client } from "pg";
import type { BillRow, TodayMonthly, TodayTurns } from "../lib/b3-today";
import { customRolesAdmitted, guardEffectiveSession } from "./b017-custom-role-governance";
import { readTodaySnoozes, snoozeCandidates } from "./b077-today-snooze";
import { todayBillsNotice } from "./b169-bills";
import { BANK_ADMISSION_SQL_FOR_TEST } from "./b3-bank-month";
import { OVERDUE_TURN_LIST_LIMIT, OVERDUE_TURNS_SQL, overdueTurnsFrom, type OverdueTurnListRow } from "./b3-overdue-turns";
import { PAYMENT_TURN_LIST_LIMIT, PAYMENT_TURNS_SQL, paymentTurnsFrom, type PaymentTurnCount, type PaymentTurnListRow } from "./b3-payment-turns";
import { RENTAL_TURN_LIST_LIMIT, RENTAL_TURNS_SQL, rentalToday, rentalTurnsFrom, type RentalTurnCount, type RentalTurnListRow } from "./b3-rental-turns";
import { staffRepairTodayTurns } from "./b3-repair-turns";
import { monthCloseFrom, TODAY_BANK_SQL_FOR_TEST, TODAY_KIND_FLAGS, TODAY_MONTH_CLOSE_SQL_FOR_TEST, TODAY_REPLY_SQL_FOR_TEST, type MonthCloseSqlRow } from "./b3-today-kinds";
import { repairFactsOn, todayRepairRows } from "./b3-today-repairs";
import { companySwitchOn, ownSwitch, readCompanySwitches } from "./company-switches";
import { svc, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { companySigningsToday3 } from "./esign/signer-ui";
import { readTodaySignings } from "./esign/today-reads";
import { helperUrgentAudience, urgentItemsOn, type UrgentItem } from "./helper-urgent";
import { isMoveOutNoticeGloballyEnabled, moveOutNoticeAdmitted } from "./move-out-notice";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import { dashboard } from "./queries";
import { SharedRead } from "./shared-read";
import { tenantThreadCreateOn } from "./tenant-thread";
import { readTodayMonthly, readTodayTurn, readTodayTurns, TODAY_READS, todayAccess } from "./today-v3";
import type { Session } from "./types";
import { vendorLinkOn } from "./vendor-link-rules";

/**
 * Everything 今天 (/m, Brand 3.0) reads besides the setup card, for one page load.
 *
 * Each list's own reader opens its own transaction and asks again who the viewer is: about 190 statements for one page,
 * ten at once. Here the lists of one load share two transactions and one admission, and run one after another:
 *  - the signed-in person's (row security, one read-only snapshot): payments, rentals, overdue bills, bank, month close,
 *    replies, the month's bills, the small numbers, urgent items and the repairs' titles;
 *  - the service gateway's: repairs, signings, failed signing invitations and 「稍後再說」.
 * The SQL, the row rules, the role each list asks for (app.has_role in the same snapshot as the rows) and the failure
 * rule (refused is an absent list, a failure is that list's own "can't read") are the readers' own; they still answer
 * every other page. The answers live as long as this call: nothing is kept for the next request or another person.
 * A company with custom roles keeps the separate readers, whose guards re-resolve the role before and inside each read.
 */
export type TodayPageData = {
  turns: TodayTurns; monthly: TodayMonthly | undefined;
  interim: { tickets: number; rooms: number; occupied: number } | undefined;
  signings: Awaited<ReturnType<typeof companySigningsToday3>> | { state: "off" } | { state: "unavailable" };
  /** Urgent items read with the rest; undefined = the section reads for itself. */
  urgent?: () => Promise<UrgentItem[] | null>;
};

/** A list that errors or meets its own limit (2 s, repairs 5 s) takes out only itself: the next one starts in a fresh
 * transaction. This bounds their sum when the whole database is slow: what has not started by then is "can't read". */
const TODAY_READ_MS = 10_000;
/** The repair gateway keeps the viewer's session row share-locked until its transaction ends. */
const HOLD_FOR_SNOOZES_MS = 1_000;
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
  const [turns, monthly, legacy, signings] = await Promise.all([
    readTodayTurns(session, {
      enabled: s => turn(() => TODAY_READS.enabled(s)), payments: s => turn(() => TODAY_READS.payments(s)),
      rentals: s => turn(() => TODAY_READS.rentals(s)), overdue: s => turn(() => TODAY_READS.overdue(s)),
      roomUnits: (s, rentals) => turn(() => TODAY_READS.roomUnits(s, rentals)), repairs: s => turn(() => TODAY_READS.repairs(s)),
      bank: s => turn(() => TODAY_READS.bank(s)), monthClose: s => turn(() => TODAY_READS.monthClose(s)),
      reply: s => turn(() => TODAY_READS.reply(s)), inviteFailures: s => turn(() => TODAY_READS.inviteFailures(s)),
      snoozes: (s, candidates) => turn(() => TODAY_READS.snoozes(s, candidates)),
    }),
    turn(() => readTodayMonthly(session)),
    readTodayTurn(() => turn(async () => ({ state: "ready" as const, data: await dashboard(session) })), "interim"),
    // MGT-158-AC6: independent of the operations rows; a failed read is T-FAIL, never "all done".
    readTodayTurn(() => turn(() => companySigningsToday3(session)), "signings"),
  ]);
  return { turns, monthly, signings, interim: legacy.state === "ready"
    ? { tickets: legacy.data.tickets, rooms: legacy.data.rooms, occupied: legacy.data.occupied } : undefined };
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
/** The one-row answers in one statement. $1 org, $2 now (null = the database clock), $3 to $6 which are asked. */
const NUMBERS_SQL = `SELECT
  CASE WHEN $3::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_BANK_SQL_FOR_TEST}) x) END AS bank,
  CASE WHEN $4::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_MONTH_CLOSE_SQL_FOR_TEST}) x) END AS "monthClose",
  CASE WHEN $5::boolean THEN (SELECT to_jsonb(x) FROM (${TODAY_REPLY_SQL_FOR_TEST}) x) END AS reply,
  CASE WHEN $6::boolean THEN (SELECT to_jsonb(x) FROM (${INTERIM_SQL}) x) END AS interim`;
type Numbers = {
  bank: { count: number; oldestMonth: string | null; since: string | null } | null; monthClose: MonthCloseSqlRow | null;
  reply: { threads: number; oldest: string | null } | null; interim: { tickets: number; rooms: number; occupied: number } | null;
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
  const org = session.orgId, deadline = Date.now() + TODAY_READ_MS;
  const access = todayAccess(session), settled = !session.needsSandbox;
  // Off, or a failed switch read: every list is absent, or every list is "can't read". Nothing below is asked for them.
  const gate = Object.values(access).some(Boolean)
    ? await readTodayTurn(async () => ({ state: "ready" as const, switches: await readCompanySwitches(org) }), "gate") : off;
  const switches = gate.state === "ready" && gate.switches.today ? gate.switches : null;
  const absent = gate.state === "unavailable" ? { state: "unavailable" as const } : off;

  let paymentsNext = switches !== null && access.paymentAllowed;
  const person = new SharedRead<Admission>(
    async work => tx(session.userId, work, requireOrgScope(session), { isolation: "repeatable read", readOnly: true }),
    async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      const row = (await client.query<Admission>(ADMISSION_SQL,
        [org, session.sessionId, session.userId, session.environment, session.liveOrgId, paymentsNext ? "off" : "on"])).rows[0];
      if (!row) throw new Error("Missing Today admission");
      return row;
    }, deadline);
  let repairsNext = switches !== null && access.repairAllowed;
  const service = new SharedRead<{ limit: string }>(work => svc(session.userId, work, { isolation: "repeatable read" }), async client => {
    // beginRepairSnapshot's and the snooze reader's limits; 5 s is the repair gateway's own (see there).
    const limit = repairsNext ? "5s" : "2s";
    await client.query(`SELECT set_config('statement_timeout', $3, true), set_config('lock_timeout', '1s', true),
      set_config('app.active_org_id', $1, true), set_config('app.env', $2, true)`, [org, session.environment, limit]);
    return { limit };
  }, deadline);
  const gateway: typeof svc = (_user, work) => service.read(work);
  const snoozeGateway: typeof svc = (_user, work) => service.read(async (client, open) => {
    if (open.limit !== "2s") await client.query("SET LOCAL statement_timeout = '2s'");
    return work(client);
  });

  /** One list: the role in this snapshot first, then its rows. */
  const list = <T extends { state: string }>(source: string, allowed: boolean, role: (viewer: Admission) => boolean | null, read: (client: Client, viewer: Admission) => Promise<T>) =>
    switches && allowed ? readTodayTurn(() => person.read(async (client, viewer) => {
      if (role(viewer) !== true) throw refused();
      return read(client, viewer);
    }), source) : absent;

  async function readLists() {
    const payments = await list("payments", access.paymentAllowed, viewer => viewer.money, async client => {
      const row = (await client.query<{ counts: PaymentTurnCount[]; rows: PaymentTurnListRow[] }>(
        `SELECT p.counts, p.rows, set_config('enable_seqscan', 'on', true) FROM (${PAYMENT_TURNS_SQL}) p`, [org, PAYMENT_TURN_LIST_LIMIT])).rows[0];
      return paymentTurnsFrom(row.counts, row.rows);
    });
    paymentsNext = false;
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
    return { payments, overdue, rentals, roomUnits, ...await readNumbers(), monthly: await readMonthly() };
  }

  async function readNumbers() {
    const ask = (client: Client, keys: NumberKey[]) => client.query<Numbers>(NUMBERS_SQL, [org, null,
      ...(["bank", "monthClose", "reply", "interim"] as const).map(key => keys.includes(key))]).then(r => r.rows[0]);
    const replying = switches !== null && ownSwitch(switches, TODAY_KIND_FLAGS.reply) && tenantThreadCreateOn(switches.tenant_thread, switches.flags, org);
    // Refused or switched off is decided here, exactly as each reader decides it; undefined = to be read below.
    const admitted = await readTodayTurn(() => person.read(async (_client, viewer) => ({ state: "ready" as const, viewer })), "numbers");
    const viewer = admitted.state === "ready" ? admitted.viewer : null;
    const wanted: Record<Exclude<NumberKey, "interim">, boolean> = {
      bank: switches !== null && settled && access.bankAllowed && viewer?.books === true && viewer.live && viewer.bank,
      monthClose: switches !== null && settled && access.monthCloseAllowed && viewer?.books === true,
      reply: switches !== null && settled && access.replyAllowed && viewer?.lead === true && replying,
    };
    const keys = viewer ? (["bank", "monthClose", "reply", "interim"] as const).filter(key => key === "interim" || wanted[key]) : [];
    // One statement for all; when it fails, each on its own, so one broken number leaves the others.
    const all = keys.length > 1 ? await person.read(client => ask(client, keys)).catch(() => null) : null;
    const one = async <K extends NumberKey>(key: K): Promise<NonNullable<Numbers[K]>> => {
      const value = (all ?? await person.read(client => ask(client, [key])))[key];
      if (!value) throw new Error(`Missing Today number ${key}`);
      return value;
    };
    const number = async <T extends { state: string }>(key: Exclude<NumberKey, "interim">, allowed: boolean, read: () => Promise<T>) =>
      !switches || !allowed ? absent : !viewer ? { state: admitted.state as "off" | "unavailable" } : wanted[key] ? readTodayTurn(read, key === "monthClose" ? "month_close" : key) : off;
    const bank = await number("bank", access.bankAllowed, async () => { const { count, oldestMonth, since }: NonNullable<Numbers["bank"]> = await one("bank"); return { state: "ready" as const, count, oldestMonth, since }; });
    const monthClose = await number("monthClose", access.monthCloseAllowed, async () => monthCloseFrom(await one("monthClose")));
    const reply = await number("reply", access.replyAllowed, async () => { const { threads, oldest }: NonNullable<Numbers["reply"]> = await one("reply"); return { state: "ready" as const, threads, oldest }; });
    const interim = viewer ? await readTodayTurn(async () => ({ state: "ready" as const, data: await one("interim") }), "interim") : off;
    return { bank, monthClose, reply, interim: interim.state === "ready" ? interim.data : undefined };
  }

  /** The large number: readTodayMonthly, whose three transactions become one snapshot, so the month cannot turn in between. */
  async function readMonthly(): Promise<TodayMonthly | undefined> {
    if (!can(session, "stmt.view")) return undefined;
    try {
      const monthly = await person.read(async (client, viewer): Promise<TodayMonthly> => {
        if (!viewer.period || !viewer.currency) throw new Error("Missing monthly context");
        const rows = (await client.query<BillRow & { lease_id: string }>(MONTH_BILLS_SQL, [org])).rows;
        return { rows, month: Number(viewer.period.slice(5)), defaultCurrency: viewer.currency };
      });
      const noBills = await todayBillsNotice(session, monthly, id => companySwitchOn(id, "billing_previews")).catch(() => undefined);
      return noBills ? { ...monthly, noBills } : monthly;
    } catch (error) {
      if (!(error instanceof FlowError && error.key === "errors.forbidden")) logServerError("b3_today_monthly", error);
      return undefined;
    }
  }

  try { return await together(); }
  finally { await Promise.all([person.close(), service.close()]); }

  async function together(): Promise<TodayPageData> {
    // The gateway's own read comes first in its transaction: it needs a fresh snapshot for the lock it takes.
    let gatewayRead = () => {};
    const afterGateway = new Promise<void>(resolve => { gatewayRead = () => { repairsNext = false; resolve(); }; });
    const readRepairs = async () => readTodayTurn(() => todayRepairRows(session, {
      turns: s => staffRepairTodayTurns(s, { v3: async () => true, transaction: gateway, begun: true }).finally(gatewayRead),
      facts: async (_session, ids) => ({ enhanced: vendorLinkOn(switches!.vendor_link, switches!.flags, org), facts: await person.read(client => repairFactsOn(client, org, ids)) }),
    }), "repairs");
    if (!repairsNext) gatewayRead();
    const repairs = repairsNext ? readRepairs() : Promise.resolve(absent);
    const lists = readLists();
    const urgentRead: Promise<PromiseSettledResult<UrgentItem[] | null>> | undefined = helperUrgentAudience(session)
      ? readCompanySwitches(org).then(row => ownSwitch(row, "helper_group_test"), () => false)
        .then(on => on ? person.read(client => urgentItemsOn(client, org)) : null)
        .then(value => ({ status: "fulfilled" as const, value }), reason => ({ status: "rejected" as const, reason })) : undefined;
    const signed = afterGateway.then(() => readTodaySignings(session, switches !== null && access.rentalAllowed, work => service.read(async (client, open) => {
      const rows = await work(client);
      open.limit = "2s"; // The first signing statement sets it.
      return rows;
    }))).catch(reason => { const failed = { status: "rejected" as const, reason }; return { signings: failed, inviteFailures: failed }; });

    const rest = Promise.all([lists, repairs]);
    const signing = await signed;
    // The gateway's lock on the viewer's session row would hold back their next click: do not keep it for a slow list.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const inTime = await Promise.race([rest.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), HOLD_FOR_SNOOZES_MS); })]);
    clearTimeout(timer);
    if (!inTime) await service.close();
    const [{ monthly, interim, ...read }, repairRows] = await rest;
    const urgent = await urgentRead;
    await person.close();

    const inviteFailures = switches && access.rentalAllowed
      ? await readTodayTurn(async () => { if (signing.inviteFailures.status === "rejected") throw signing.inviteFailures.reason; return signing.inviteFailures.value; }, "invites") : off;
    const turns: TodayTurns = { ...read, repairs: repairRows, ...(inviteFailures.state !== "off" ? { inviteFailures } : {}) };
    // B-077 / MGT-142-AC7: after the lists, one read for the viewer's current candidates; a failure fails open.
    const snoozes = async () => readTodaySnoozes(session, snoozeCandidates(turns).map(x => x.candidate), { transaction: snoozeGateway, begun: true });
    // In its own transaction this read waited for a parallel page load of the same viewer; here it asks once more instead.
    const withSnoozes = switches ? { ...turns, snoozes: await readTodayTurn(() => snoozes().catch(error => { if (conflict(error)) return snoozes(); throw error; }), "snoozes") } : turns;
    await service.close();
    return {
      turns: withSnoozes, monthly, interim,
      signings: await readTodayTurn(async () => { if (signing.signings.status === "rejected") throw signing.signings.reason; return signing.signings.value; }, "signings"),
      ...(urgent ? { urgent: async () => { if (urgent.status === "rejected") throw urgent.reason; return urgent.value; } } : {}),
    };
  }
}
