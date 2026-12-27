import type { Client } from "pg";
import { isPeriodKey, periodFrom, periodKey, periodOf, type BillPeriod } from "../lib/bill-period";
import { typedReading } from "../lib/typed-readings";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { readRunSharedConfig } from "./b109b-run-split";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { addDays } from "./money";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { rateMajorFromStored } from "./utility-post";

/** In this file a "month" is a period's word (lib/bill-period.ts): `2026-11`, or both days for any other period (MGT-198-AC4c). */
/** The last registered 本期度數 of a room (or whole unit): its month, and whether the same tenant is there in the month being registered.
 *  blank: a review nobody confirmed yet may start from it too, or an earlier month was registered beyond it, so it is shown and
 *  compared but not filled in. */
export type LastReading = { kwh: number; month: string; sameTenant: boolean; blank?: true; /** MGT-220-AC6: a whole unit's figure that is the sum of two meters. */ sums?: true };
/** A billed registration can't change. next: keeping its 本期度數 as the next 上期度數 makes up the difference. contact: it wouldn't. */
export type BilledHelp = { kind: "next"; month: string; runId: string | null } | { kind: "contact" };
/** MGT-219: another month (`other`) is registered from the same 上期度數 as `month` in these spaces, so confirming `month` would charge the
 *  same kWh twice. later: it can still be corrected. billed: it is a later month on a bill; `tenant` says whether the same tenant has both
 *  months, or null when that isn't certain. earlier: an earlier month, registered after `month` was reviewed. restart: whichever of
 *  the two is later ends below the other, so its sub-meter was replaced and no figure of one month continues in the other. */
export type OrderHelp = { month: string; other: string; runId: string; spaces: string[] } & ({ kind: "later" | "earlier"; restart?: true; /** With restart: the later month is on a bill. */ billed?: true }
  | { /** A later month that overlaps in another way, registered after `month` was reviewed. */ kind: "since" } | { kind: "billed"; tenant: "same" | "other" | null });
/** below: a later month is registered, and the month reviewed here starts below the last registered 本期度數 in these spaces.
 *  overlaps (MGT-219-AC5): per space, every other month that has some of the kWh reviewed here, except one that 確認登記電費 refuses anyway. */
export type ReadingView = { last: Record<string, LastReading>; /** MGT-220-AC6: the month whose registration was one of two meters: this one, or else the last one before it. */ sums?: string; /** The draft of this month says that there is one meter now. */ one?: true;
  below?: string[]; overlaps?: Record<string, string[]>; billed: BilledHelp | null; order?: OrderHelp | null; typed: Record<string, { prev: string; curr: string; rate?: string }>; rate: string | null;
  /** MGT-241-AC3: per space the price in its newest confirmed registration, of any meter. 平均分攤 has none. */ lastRates?: Record<string, number> };
type Request = { unitId: string; spaceIds: string[]; month: string; error?: string; typed?: string | string[]; rate?: string; /** MGT-220: the figures of a 試算 of a registered month, which aren't registered. */ reviewed?: unknown };

type Reading = { spaceId: string; leaseId: string | null; previousKwh: number | null; currentKwh: number | null; kwh: number | null; /** Before MGT-241 only the registration has one. */ rate: number | null };
type Run = MeterMonth & { rate: string; billed: string[] | null };

function readings(inputs: unknown): Reading[] {
  const rows = inputs && typeof inputs === "object" ? (inputs as { readings?: unknown }).readings : null;
  if (!Array.isArray(rows)) return [];
  const kwh = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  return rows.flatMap(row => row && typeof row === "object" && typeof row.spaceId === "string"
    ? [{ spaceId: row.spaceId, leaseId: typeof row.leaseId === "string" ? row.leaseId : null, previousKwh: kwh(row.previousKwh), currentKwh: kwh(row.currentKwh), kwh: kwh(row.kwh), rate: kwh(row.rate) }] : []);
}

/** A meter's registered months, the newest first: every one that isn't a draft or void. One being corrected counts with what is typed now. */
export type MeterMonth = { id: string; status: string; month: string; inputs: unknown };
/** From one reading to the other, in Wh. */
type Span = { from: number; to: number };
/** Kept in a 3.0 review (`inputs.order`), so that 確認登記電費 compares figures, never times. Per space, seen: the other months that were
 *  registered over the reviewed figures already, so that the review could warn. before, in a correction: the figures it replaces, and
 *  the months that were registered over those. sums: the last registration, when it was one of two meters (MGT-220-AC6). */
export type ReviewOrder = { sums?: string; seen: Record<string, (Span & { run: string })[]>; before?: Record<string, Span & { beside: string[] }> };

/** What each space used by readings. A month of 0 kWh takes nothing, and 平均分攤 has no readings. Whoever lives there. */
const spans = (inputs: unknown) => new Map(readings(inputs).flatMap(row => row.previousKwh !== null && (row.kwh ?? 0) > 0
  ? [[row.spaceId, { from: Math.round(row.previousKwh * 1000), to: Math.round((row.currentKwh ?? row.previousKwh + row.kwh!) * 1000) }] as const] : []));
const overlap = (a: Span | undefined, b: Span | undefined) => !!a && !!b && a.from < b.to && b.from < a.to;
/** MGT-220: 2 when the figures of the main meter are the sums of two. */
export const metersOf = (inputs: unknown) => (inputs as { meters?: unknown } | null)?.meters === 2 ? 2 : 1;
/** Two months' figures of a space are of the same meter. A room has a sub-meter of its own, however many main meters there are; only the
 *  whole unit's own reading is that of the main meter, and the sum of two says nothing about one of them. */
const comparable = (unitId: string, space: string, a: unknown, b: unknown) => space !== unitId || metersOf(a) === metersOf(b);
const orderOf = (inputs: unknown) => (inputs as { order?: ReviewOrder } | null)?.order;
/** Whether the page names `run` beside a review of `month`: as registered. A later month being corrected counts with what is typed now, for its own confirmation is compared with `month`. */
const shownIn = (run: MeterMonth, month: string) => run.status === "posted" || run.month > month;

/** The `inputs.order` of a review of `month`. `prior` is the registration it corrects, read under the unit's settlement lock. */
export function reviewOrder(months: MeterMonth[], unitId: string, month: string, inputs: unknown, prior?: MeterMonth): ReviewOrder {
  const [last] = months.filter(run => run.month < month), others = months.filter(run => run.month !== month);
  const seen = Object.fromEntries([...spans(inputs)].map(([space, span]) => [space, others.flatMap(run => {
    const other = spans(run.inputs).get(space);
    return other && shownIn(run, month) && comparable(unitId, space, inputs, run.inputs) && overlap(span, other) ? [{ run: run.id, ...other }] : [];
  })]));
  const now = { seen, ...(last && metersOf(last.inputs) === 2 && { sums: last.id }) };
  if (!prior) return now;
  // Corrected again before it was registered: the figures to go back to stay those of the registration.
  if (prior.status !== "posted") return { ...now, ...(orderOf(prior.inputs)?.before && { before: orderOf(prior.inputs)!.before }) };
  const registered = (run: MeterMonth, space: string) => run.status !== "posted" && orderOf(run.inputs)?.before?.[space] || spans(run.inputs).get(space);
  return { ...now, before: Object.fromEntries([...spans(prior.inputs)].map(([space, span]) => [space, { ...span,
    beside: others.filter(run => comparable(unitId, space, prior.inputs, run.inputs) && overlap(span, registered(run, space))).map(run => run.id) }])) };
}

type Clash = { run: MeterMonth; space: string; /** A later month from the same 上期度數: the way on is to correct that one. */ same: boolean; /** 確認登記電費 is refused, whatever the review shows (`same`), or because it didn't show this. */ refused: boolean; unseen: boolean };
/** The months that have kWh of `own`, per space. */
function clashes(own: MeterMonth, months: MeterMonth[], unitId: string): Clash[] {
  const order = orderOf(own.inputs);
  return [...spans(own.inputs)].flatMap(([space, span]) => months.flatMap(run => {
    const other = spans(run.inputs).get(space);
    if (run.month === own.month || !other || !comparable(unitId, space, own.inputs, run.inputs) || !overlap(span, other)) return [];
    const before = own.status === "pending_repost" ? order?.before?.[space] : undefined;
    const kept = !!before?.beside.includes(run.id) && Math.max(span.from, other.from) >= before.from && Math.min(span.to, other.to) <= before.to;
    const same = run.month > own.month && other.from === span.from;
    const seen = shownIn(run, own.month) && order?.seen[space]?.some(one => one.run === run.id && one.from === other.from && one.to === other.to);
    return [{ run, space, same, refused: !kept && same, unseen: !kept && !seen }];
  }));
}

/**
 * The months that already have kWh of `own` and stop 確認登記電費, per month the spaces: a later one from the same 上期度數 (`same`), or any
 * other one that wasn't registered with these figures when `own` was reviewed. Reviewed again beside that month, it is the person's decision.
 * A correction is only stopped for kWh that weren't in both months before: the figures it replaces can always be put back, and a
 * replaced sub-meter's month can still be corrected.
 */
export function chargedTwice(own: MeterMonth, months: MeterMonth[], unitId: string): { run: MeterMonth; spaces: string[]; same: boolean }[] {
  const found = new Map<MeterMonth, { spaces: string[]; same: boolean }>();
  for (const { run, space, same } of clashes(own, months, unitId).filter(({ refused, unseen }) => refused || unseen)) {
    const one = found.get(run);
    // The way out through that month's 上期度數 is only right for the spaces that share it.
    if (!one || (same && !one.same)) found.set(run, { spaces: [space], same });
    else if (one.same === same) one.spaces.push(space);
  }
  // The nearest later month from the same 上期度數 first, then the nearest other later one, then the nearest earlier one.
  const all = [...found].map(([run, one]) => ({ run, ...one })).sort((a, b) => a.run.month < b.run.month ? -1 : 1), later = all.filter(({ run }) => run.month > own.month);
  return [...later.filter(({ same }) => same), ...later.filter(({ same }) => !same), ...all.filter(({ run }) => run.month < own.month).reverse()];
}

/** The last registration before `own` became one of two meters after `own` was reviewed: its figures don't continue from it, and nothing said so. */
export function secondMeterSince(own: MeterMonth, months: MeterMonth[]) {
  const [last] = months.filter(run => run.month < own.month);
  return !!last && metersOf(last.inputs) === 2 && metersOf(own.inputs) === 1 && orderOf(own.inputs)?.sums !== last.id;
}

/** Who is in each space during the period (null: a stay whose end nobody confirmed, so nobody can say), and whether a lease there runs to the end of it, as far as an end is known. */
async function tenants(client: Client, orgId: string, unitId: string, { start, end }: BillPeriod) {
  const rows = await many<{ space: string; contact: string; ask: string | null; until: string }>(client, `SELECT coalesce(s.room_id, s.unit_id)::text AS space, lp.contact_id::text AS contact, s.ask,
      coalesce(least(s.last_day, l.end_date), 'infinity')::text AS until
    FROM app.electricity_stays($1, ARRAY[$2::uuid], $3::date, $4::date) s JOIN leases l ON l.org_id = $1 AND l.id = s.lease_id
    JOIN lease_parties lp ON lp.lease_id = s.lease_id AND lp.role = 'primary'`, [orgId, unitId, start, end]);
  const of = (space: string) => rows.filter(row => row.space === space);
  return { who: (space: string) => of(space).some(row => row.ask) ? null : new Set(of(space).map(row => row.contact)), stays: (space: string) => of(space).some(row => row.until === "infinity" || row.until >= end) };
}

/** The spaces of the unit that are registered by a reading today. */
const readSpaces = async (client: Client, orgId: string, unitId: string) => new Set((await many<{ space: string }>(client, `SELECT coalesce(r.id, u.id)::text AS space
    FROM units u JOIN properties p ON p.org_id = u.org_id AND p.id = u.property_id
    LEFT JOIN rooms r ON r.unit_id = u.id AND r.archived_at IS NULL AND u.rental_mode = 'by_room'
   WHERE u.org_id = $1 AND u.id = $2 AND u.archived_at IS NULL AND p.archived_at IS NULL AND (u.rental_mode = 'whole_unit' OR r.id IS NOT NULL)
     AND coalesce(r.electricity_method, u.electricity_method) IN ('submeter', 'by_reading')`, [orgId, unitId])).map(row => row.space));

/** Whether a shared meter would take part in the period's registration. Not being able to tell counts as yes: nothing is promised then. */
async function sharedMeterIn(client: Client, session: Session, unitId: string, { start, end }: BillPeriod) {
  await client.query("SAVEPOINT shared_meter");
  try {
    await client.query("SET LOCAL lock_timeout = '1s'"); // the registration's own reader locks what it reads
    const config = await readRunSharedConfig(client, session, unitId, start, end);
    await client.query("RELEASE SAVEPOINT shared_meter");
    return config !== null && config.status !== "none";
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT shared_meter");
    logServerError("billed_reading_shared_meter", error);
    return true;
  }
}

const same = (a: Set<string> | null, b: Set<string> | null) => a !== null && b !== null && a.size <= 1 && a.size === b.size && [...a].every(id => b.has(id));

/** 電費登記 in 3.0: the figures to continue from, and the way on after a refusal. null outside 3.0. */
export async function readingView(session: Session, request: Request): Promise<ReadingView | null> {
  if (!await brandV3ReadForOrg(session.orgId)) return null;
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  if (!isUuid(request.unitId) || !isPeriodKey(request.month)) throw new FlowError("errors.notFound");
  const typed = Object.fromEntries(request.spaceIds.flatMap(id => { const row = typedReading(request.typed, id); return row ? [[id, row]] : []; }));
  return tx(session.userId, async client => withEffectiveAuthority(client, session, "stmt.view", async () => {
    // The unit's meter in use: figures of a replaced main meter are never continued. A draft is not registered.
    const all = (await many<Omit<Run, "month"> & BillPeriod>(client, `SELECT r.id::text, r.status::text, r.period_start::text AS start, r.period_end::text AS "end", r.rate_minor_per_unit::text AS rate, r.inputs,
        (SELECT array_agg(coalesce(l.room_id, r.unit_id)::text) FROM utility_allocation_lines l WHERE l.run_id = r.id AND l.bearer = 'tenant'
          AND (l.posted_invoice_line_id IS NOT NULL OR l.posted_ledger_transaction_id IS NOT NULL)) AS billed
      FROM utility_allocation_runs r JOIN meters m ON m.org_id = r.org_id AND m.id = r.meter_id
      WHERE r.org_id = $1 AND r.unit_id = $2 AND m.unit_id = $2 AND m.utility = 'electricity' AND m.room_id IS NULL AND m.archived_at IS NULL
        AND r.status IN ('draft', 'approved', 'posted', 'pending_repost') ORDER BY r.period_start DESC, r.computed_at DESC`, [session.orgId, request.unitId])).map(({ start, end, ...run }): Run => ({ ...run, month: periodKey({ start, end }) }));
    const runs = all.filter(run => run.status !== "draft");
    const leases = [...new Set(all.flatMap(run => readings(run.inputs).flatMap(row => row.leaseId ?? [])))];
    const contact = new Map(leases.length ? (await many<{ lease: string; contact: string }>(client,
      "SELECT lease_id::text AS lease, contact_id::text AS contact FROM lease_parties WHERE org_id = $1 AND lease_id = ANY($2::uuid[]) AND role = 'primary'", [session.orgId, leases])).map(row => [row.lease, row.contact]) : []);
    const were = (run: Run, space: string) => new Set(readings(run.inputs).flatMap(row => row.spaceId === space && row.leaseId ? contact.get(row.leaseId) ?? row.leaseId : []));

    const lastRates = Object.fromEntries((await many<{ space: string; rate: string }>(client, `SELECT DISTINCT ON (1) coalesce(l.room_id, r.unit_id)::text AS space, coalesce(l.explanation->>'rate_minor_per_unit', r.rate_minor_per_unit::text) AS rate
      FROM utility_allocation_runs r JOIN meters m ON m.org_id = r.org_id AND m.id = r.meter_id AND m.utility = 'electricity' JOIN utility_allocation_lines l ON l.org_id = r.org_id AND l.run_id = r.id
     WHERE r.org_id = $1 AND r.unit_id = $2 AND r.status IN ('approved', 'posted') AND coalesce(l.explanation->>'method', '') <> 'even'
     ORDER BY 1, r.period_end DESC, r.computed_at DESC, l.id`, [session.orgId, request.unitId])).map(({ space, rate }) => [space, rateMajorFromStored(rate)]));
    const now = await tenants(client, session.orgId, request.unitId, periodOf(request.month));
    const last: ReadingView["last"] = {};
    // Out of order: a later registered month already starts from a figure. Continuing from the same one would charge the same kWh twice.
    const later = runs.some(run => run.month > request.month), stored = all.find(run => run.month === request.month);
    const run = stored && request.reviewed ? { ...stored, status: "pending_repost", inputs: request.reviewed } : stored;
    const lastRun = stored && stored.status !== "draft" ? stored : runs.find(run => run.month < request.month), sums = lastRun && metersOf(lastRun.inputs) === 2 ? lastRun.month : undefined;
    const before = (id: string) => runs.find(run => run.month < request.month && readings(run.inputs).some(row => row.spaceId === id));
    for (const id of later ? [] : request.spaceIds) {
      const run = before(id);
      const kwh = run && readings(run.inputs).find(row => row.spaceId === id)!.currentKwh;
      // Nothing certain to continue from: a correction that isn't registered yet replaced the figures, or that month was 平均分攤.
      if (run?.status !== "posted" || kwh == null) continue;
      // A later or in-between month that was only reviewed: leave the field to the person, and still say what the last figure was.
      const reviewed = all.some(other => other.status === "draft" && other.month > run.month && other.month !== request.month);
      // Registered late: an earlier month went on from this figure, so it was charged from here already.
      const at = Math.round(kwh * 1000), passed = runs.some(other => other.month < request.month && other.status === "posted" && comparable(request.unitId, id, run.inputs, other.inputs) && overlap({ from: at, to: at + 1 }, spans(other.inputs).get(id)));
      last[id] = { kwh, month: run.month, sameTenant: same(were(run, id), now.who(id)), ...((reviewed || passed) && { blank: true as const }), ...(id === request.unitId && metersOf(run.inputs) === 2 && { sums: true as const }) };
    }
    // The review still says when its figures don't continue from the last registered one, or both would be charged unnoticed.
    const below = later && run ? [...spans(run.inputs)].flatMap(([id, span]) => { const last = before(id), other = last && spans(last.inputs).get(id); return last?.status === "posted" && comparable(request.unitId, id, last.inputs, run.inputs) && overlap(span, other) ? [id] : []; }) : [];
    // 確認登記電費 counts every month as shown to the person that the review was made beside, so the page names them all: those of the
    // review itself, whatever became of them since (it can be undone before 確認登記電費), and those registered over it by now.
    const overlaps: Record<string, string[]> = {}, name = (space: string, month: string) => { if (!overlaps[space]?.includes(month)) (overlaps[space] ??= []).push(month); };
    if (run && run.status !== "posted") for (const [space, seen] of Object.entries(orderOf(run.inputs)?.seen ?? {})) for (const one of seen) {
      const other = runs.find(other => other.id === one.run);
      if (other && !(other.month > run.month && one.from === spans(run.inputs).get(space)?.from)) name(space, other.month);
    }
    for (const { run: other, space, refused } of run ? clashes(run, runs, request.unitId) : []) if (!refused && shownIn(other, run!.month)) name(space, other.month);
    for (const months of Object.values(overlaps)) months.sort();

    const help = async (): Promise<BilledHelp> => {
      const contactUs = { kind: "contact" } as const, run = runs.find(run => run.month === request.month && run.status === "posted");
      if (!run) return contactUs;
      const before = (id: string) => readings(run.inputs).find(row => row.spaceId === id);
      // A wrong price isn't made up by readings.
      const price = (id: string) => typed[id]?.rate ?? request.rate;
      if (request.spaceIds.some(id => run.billed?.includes(id) && price(id) !== undefined && Number(price(id)) !== (before(id)?.rate ?? rateMajorFromStored(run.rate)))) return contactUs;
      const changed = request.spaceIds.filter(id => run.billed?.includes(id) && typed[id] && (Number(typed[id].prev) !== before(id)?.previousKwh || Number(typed[id].curr) !== before(id)?.currentKwh));
      // The next registration starts the day after this one ends, with the days it has already or the ones the page fills in.
      const first = addDays(periodOf(run.month).end, 1), month = all.find(other => periodOf(other.month).start === first)?.month ?? periodKey(periodFrom(first));
      const later = runs.filter(other => other.month > run.month);
      // The month after next is registered or reviewed, or the next one is billed: another registration already continued from this figure.
      if (!changed.length || all.some(other => other.month > month) || later.some(other => other.billed?.some(id => changed.includes(id)))) return contactUs;
      // A shared meter's part moves between the rooms with every reading, so the next month doesn't restore it.
      if ([run, ...later].some(other => (other.inputs as { sharedMeter?: unknown }).sharedMeter)) return contactUs;
      const then = await tenants(client, session.orgId, request.unitId, periodOf(month)), byReading = await readSpaces(client, session.orgId, request.unitId);
      // Only a wrong 本期度數 continues into the next month, only by readings (平均分攤 has none), and only for the tenant who paid for it and stays through that month.
      const continues = (id: string) => before(id)?.currentKwh != null && Number(typed[id].prev) === before(id)!.previousKwh && byReading.has(id)
        && were(run, id).size === 1 && same(were(run, id), then.who(id)) && then.stays(id);
      return changed.every(continues) && !await sharedMeterIn(client, session, request.unitId, periodOf(month)) ? { kind: "next", month, runId: later[0]?.id ?? null } : contactUs;
    };
    /** Read again, not taken from the address: once the order is right, the notice is gone. */
    const order = async (): Promise<OrderHelp | null> => {
      if (!run || run.status === "posted") return null;
      for (const { run: month, spaces, same: from } of chargedTwice(run, runs, request.unitId)) {
        const other = runs.find(other => other.id === month.id)!, later = other.month > run.month, found = { month: run.month, other: other.month, runId: other.id, spaces };
        if (later && !from) return { ...found, kind: "since" };
        const [first, next] = (later ? [run, other] : [other, run]).map(month => spans(month.inputs));
        if (spaces.some(id => next.get(id)!.to < first.get(id)!.to)) return { ...found, kind: later ? "later" : "earlier", restart: true, ...(later && spaces.some(id => other.billed?.includes(id)) && { billed: true as const }) };
        if (!later) return { ...found, kind: "earlier" };
        if (!spaces.some(id => other.billed?.includes(id))) return { ...found, kind: "later" };
        const then = await tenants(client, session.orgId, request.unitId, periodOf(other.month));
        // Certain only when one lease has the whole share of the month, and the leases still say the same person.
        const one = (month: Run, at: typeof now, id: string) => { const [person, ...more] = were(month, id); return readings(month.inputs).filter(row => row.spaceId === id).length === 1 && !more.length && same(new Set([person]), at.who(id)) ? person : null; };
        const pairs = spaces.map(id => [one(run, now, id), one(other, then, id)]), certain = pairs.every(([a, b]) => a && b);
        return { ...found, kind: "billed", tenant: certain && pairs.every(([a, b]) => a === b) ? "same" : certain && pairs.every(([a, b]) => a !== b) ? "other" : null };
      }
      return null;
    };
    const one = stored?.status === "draft" && metersOf(stored.inputs) === 1 && !!lastRun && orderOf(stored.inputs)?.sums === lastRun.id;
    return { last, lastRates, ...(sums && { sums }), ...(sums && one && { one: true as const }), ...(below.length && { below }), ...(Object.keys(overlaps).length && { overlaps }), billed: request.error === "errors.utilityBilled" ? await help() : null, ...(request.error === "errors.utilityOrder" ? { order: await order() } : {}), typed, rate: request.error && request.rate !== undefined ? request.rate : null };
  }), requireOrgScope(session));
}
