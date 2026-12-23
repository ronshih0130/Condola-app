import type { Client } from "pg";
import { typedReading } from "../lib/typed-readings";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { readRunSharedConfig } from "./b109b-run-split";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { monthBounds } from "./money";
import { requireOrgScope } from "./org-guard";
import { addMonth } from "./owner-fee-rules";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { rateMajorFromStored } from "./utility-post";

/** The last registered 本期度數 of a room (or whole unit): its month, and whether the same tenant is there in the month being registered.
 *  blank: a review nobody confirmed yet may start from it too, so it is shown and compared but not filled in. */
export type LastReading = { kwh: number; month: string; sameTenant: boolean; blank?: true };
/** A billed registration can't change. next: keeping its 本期度數 as the next 上期度數 makes up the difference. contact: it wouldn't. */
export type BilledHelp = { kind: "next"; month: string; runId: string | null } | { kind: "contact" };
/** MGT-219: another month (`other`) is registered from the same 上期度數 as `month` in these spaces, so confirming `month` would charge the
 *  same kWh twice. later: it can still be corrected. billed: it is a later month on a bill; `tenant` says whether the same tenant has both
 *  months, or null when that isn't certain. earlier: an earlier month, registered after `month` was reviewed. */
export type OrderHelp = { month: string; other: string; runId: string; spaces: string[] } & ({ kind: "later" | "earlier" } | { kind: "billed"; tenant: "same" | "other" | null });
export type ReadingView = { last: Record<string, LastReading>; billed: BilledHelp | null; order?: OrderHelp | null; typed: Record<string, { prev: string; curr: string }>; rate: string | null };
type Request = { unitId: string; spaceIds: string[]; month: string; error?: string; typed?: string | string[]; rate?: string };

type Reading = { spaceId: string; leaseId: string | null; previousKwh: number | null; currentKwh: number | null; kwh: number | null };
type Run = { id: string; status: string; month: string; rate: string; inputs: unknown; billed: string[] | null };

function readings(inputs: unknown): Reading[] {
  const rows = inputs && typeof inputs === "object" ? (inputs as { readings?: unknown }).readings : null;
  if (!Array.isArray(rows)) return [];
  const kwh = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  return rows.flatMap(row => row && typeof row === "object" && typeof row.spaceId === "string"
    ? [{ spaceId: row.spaceId, leaseId: typeof row.leaseId === "string" ? row.leaseId : null, previousKwh: kwh(row.previousKwh), currentKwh: kwh(row.currentKwh), kwh: kwh(row.kwh) }] : []);
}

/**
 * The spaces where both months of one meter use electricity from the same 上期度數: the later one already contains the earlier
 * one's kWh. A month of 0 kWh takes nothing, and 平均分攤 has no readings. Whoever lives there.
 */
export function chargedTwice(inputs: unknown, other: unknown): string[] {
  const starts = (value: unknown) => new Map(readings(value).flatMap(row => row.previousKwh !== null && (row.kwh ?? 0) > 0 ? [[row.spaceId, Math.round(row.previousKwh * 1000)] as const] : []));
  const others = starts(other);
  return [...starts(inputs)].filter(([space, start]) => others.get(space) === start).map(([space]) => space);
}

/** Who is in each space during the month (null: a stay whose end nobody confirmed, so nobody can say), and whether a lease there runs to the end of it, as far as an end is known. */
async function tenants(client: Client, orgId: string, unitId: string, month: string) {
  const { start, end } = monthBounds(month);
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

/** Whether a shared meter would take part in the month's registration. Not being able to tell counts as yes: nothing is promised then. */
async function sharedMeterIn(client: Client, session: Session, unitId: string, month: string) {
  const { start, end } = monthBounds(month);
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
  if (!isUuid(request.unitId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(request.month)) throw new FlowError("errors.notFound");
  const typed = Object.fromEntries(request.spaceIds.flatMap(id => { const row = typedReading(request.typed, id); return row ? [[id, row]] : []; }));
  return tx(session.userId, async client => withEffectiveAuthority(client, session, "stmt.view", async () => {
    // The unit's meter in use: figures of a replaced main meter are never continued. A draft is not registered.
    const all = await many<Run>(client, `SELECT r.id::text, r.status::text, to_char(r.period_start, 'YYYY-MM') AS month, r.rate_minor_per_unit::text AS rate, r.inputs,
        (SELECT array_agg(coalesce(l.room_id, r.unit_id)::text) FROM utility_allocation_lines l WHERE l.run_id = r.id AND l.bearer = 'tenant'
          AND (l.posted_invoice_line_id IS NOT NULL OR l.posted_ledger_transaction_id IS NOT NULL)) AS billed
      FROM utility_allocation_runs r JOIN meters m ON m.org_id = r.org_id AND m.id = r.meter_id
      WHERE r.org_id = $1 AND r.unit_id = $2 AND m.unit_id = $2 AND m.utility = 'electricity' AND m.room_id IS NULL AND m.archived_at IS NULL
        AND r.status IN ('draft', 'approved', 'posted', 'pending_repost') ORDER BY r.period_start DESC, r.computed_at DESC`, [session.orgId, request.unitId]);
    const runs = all.filter(run => run.status !== "draft");
    const leases = [...new Set(all.flatMap(run => readings(run.inputs).flatMap(row => row.leaseId ?? [])))];
    const contact = new Map(leases.length ? (await many<{ lease: string; contact: string }>(client,
      "SELECT lease_id::text AS lease, contact_id::text AS contact FROM lease_parties WHERE org_id = $1 AND lease_id = ANY($2::uuid[]) AND role = 'primary'", [session.orgId, leases])).map(row => [row.lease, row.contact]) : []);
    const were = (run: Run, space: string) => new Set(readings(run.inputs).flatMap(row => row.spaceId === space && row.leaseId ? contact.get(row.leaseId) ?? row.leaseId : []));

    const now = await tenants(client, session.orgId, request.unitId, request.month);
    const last: ReadingView["last"] = {};
    // Out of order: a later registered month already starts from a figure. Continuing from the same one would charge the same kWh twice.
    const later = runs.some(run => run.month > request.month);
    for (const id of later ? [] : request.spaceIds) {
      const run = runs.find(run => run.month < request.month && readings(run.inputs).some(row => row.spaceId === id));
      const kwh = run && readings(run.inputs).find(row => row.spaceId === id)!.currentKwh;
      // Nothing certain to continue from: a correction that isn't registered yet replaced the figures, or that month was 平均分攤.
      if (run?.status !== "posted" || kwh == null) continue;
      // A later or in-between month that was only reviewed: leave the field to the person, and still say what the last figure was.
      const reviewed = all.some(other => other.status === "draft" && other.month > run.month && other.month !== request.month);
      last[id] = { kwh, month: run.month, sameTenant: same(were(run, id), now.who(id)), ...(reviewed && { blank: true as const }) };
    }

    const help = async (): Promise<BilledHelp> => {
      const contactUs = { kind: "contact" } as const, run = runs.find(run => run.month === request.month && run.status === "posted");
      if (!run || (request.rate !== undefined && Number(request.rate) !== rateMajorFromStored(run.rate))) return contactUs; // A wrong price isn't made up by readings.
      const before = (id: string) => readings(run.inputs).find(row => row.spaceId === id);
      const changed = request.spaceIds.filter(id => run.billed?.includes(id) && typed[id] && (Number(typed[id].prev) !== before(id)?.previousKwh || Number(typed[id].curr) !== before(id)?.currentKwh));
      const later = runs.filter(other => other.month > run.month), month = addMonth(run.month);
      // The month after next is registered or reviewed, or the next one is billed: another registration already continued from this figure.
      if (!changed.length || all.some(other => other.month > month) || later.some(other => other.billed?.some(id => changed.includes(id)))) return contactUs;
      // A shared meter's part moves between the rooms with every reading, so the next month doesn't restore it.
      if ([run, ...later].some(other => (other.inputs as { sharedMeter?: unknown }).sharedMeter)) return contactUs;
      const then = await tenants(client, session.orgId, request.unitId, month), byReading = await readSpaces(client, session.orgId, request.unitId);
      // Only a wrong 本期度數 continues into the next month, only by readings (平均分攤 has none), and only for the tenant who paid for it and stays through that month.
      const continues = (id: string) => before(id)?.currentKwh != null && Number(typed[id].prev) === before(id)!.previousKwh && byReading.has(id)
        && were(run, id).size === 1 && same(were(run, id), then.who(id)) && then.stays(id);
      return changed.every(continues) && !await sharedMeterIn(client, session, request.unitId, month) ? { kind: "next", month, runId: later[0]?.id ?? null } : contactUs;
    };
    /** Read again, not taken from the address: once the order is right, the notice is gone. */
    const order = async (): Promise<OrderHelp | null> => {
      const run = all.find(run => run.month === request.month);
      if (!run) return null;
      for (const other of [...runs.filter(other => other.month > run.month).reverse(), ...runs.filter(other => other.month < run.month)]) {
        const spaces = chargedTwice(run.inputs, other.inputs), found = { month: run.month, other: other.month, runId: other.id, spaces };
        if (!spaces.length) continue;
        if (other.month < run.month) return { ...found, kind: "earlier" };
        if (!spaces.some(id => other.billed?.includes(id))) return { ...found, kind: "later" };
        const then = await tenants(client, session.orgId, request.unitId, other.month);
        // Certain only when one lease has the whole share of the month, and the leases still say the same person.
        const one = (month: Run, at: typeof now, id: string) => { const [person, ...more] = were(month, id); return readings(month.inputs).filter(row => row.spaceId === id).length === 1 && !more.length && same(new Set([person]), at.who(id)) ? person : null; };
        const pairs = spaces.map(id => [one(run, now, id), one(other, then, id)]), certain = pairs.every(([a, b]) => a && b);
        return { ...found, kind: "billed", tenant: certain && pairs.every(([a, b]) => a === b) ? "same" : certain && pairs.every(([a, b]) => a !== b) ? "other" : null };
      }
      return null;
    };
    return { last, billed: request.error === "errors.utilityBilled" ? await help() : null, ...(request.error === "errors.utilityOrder" ? { order: await order() } : {}), typed, rate: request.error && request.rate !== undefined ? request.rate : null };
  }), requireOrgScope(session));
}
