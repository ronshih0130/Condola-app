import type { Client } from "pg";
import { typedReading } from "../lib/typed-readings";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, tx } from "./db";
import { FlowError } from "./errors";
import { monthBounds } from "./money";
import { requireOrgScope } from "./org-guard";
import { addMonth } from "./owner-fee-rules";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { rateMajorFromStored } from "./utility-post";

/** The last registered 本期度數 of a room (or whole unit): its month, and whether the same tenant is there in the month being registered. */
export type LastReading = { kwh: number; month: string; sameTenant: boolean };
/** A billed registration can't change. next: keeping its 本期度數 as the next 上期度數 makes up the difference. contact: it wouldn't. */
export type BilledHelp = { kind: "next"; month: string; runId: string | null } | { kind: "contact" };
export type ReadingView = { last: Record<string, LastReading>; billed: BilledHelp | null; typed: Record<string, { prev: string; curr: string }>; rate: string | null };
type Request = { unitId: string; spaceIds: string[]; month: string; error?: string; typed?: string | string[]; rate?: string; total?: string };

type Reading = { spaceId: string; leaseId: string | null; previousKwh: number | null; currentKwh: number | null };
type Run = { id: string; status: string; month: string; rate: string; inputs: unknown; billed: string[] | null };

function readings(inputs: unknown): Reading[] {
  const rows = inputs && typeof inputs === "object" ? (inputs as { readings?: unknown }).readings : null;
  if (!Array.isArray(rows)) return [];
  const kwh = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  return rows.flatMap(row => row && typeof row === "object" && typeof row.spaceId === "string"
    ? [{ spaceId: row.spaceId, leaseId: typeof row.leaseId === "string" ? row.leaseId : null, previousKwh: kwh(row.previousKwh), currentKwh: kwh(row.currentKwh) }] : []);
}

/** Who is in each space during the month. null: a stay whose end nobody confirmed, so nobody can say. */
async function tenants(client: Client, orgId: string, unitId: string, month: string) {
  const { start, end } = monthBounds(month);
  const rows = await many<{ space: string; contact: string; ask: string | null }>(client, `SELECT coalesce(s.room_id, s.unit_id)::text AS space, lp.contact_id::text AS contact, s.ask
    FROM app.electricity_stays($1, ARRAY[$2::uuid], $3::date, $4::date) s JOIN lease_parties lp ON lp.lease_id = s.lease_id AND lp.role = 'primary'`, [orgId, unitId, start, end]);
  return (space: string) => rows.some(row => row.space === space && row.ask) ? null : new Set(rows.filter(row => row.space === space).map(row => row.contact));
}

const same = (a: Set<string> | null, b: Set<string> | null) => a !== null && b !== null && a.size <= 1 && a.size === b.size && [...a].every(id => b.has(id));

/** 電費登記 in 3.0: the figures to continue from, and the way on after a refusal. null outside 3.0. */
export async function readingView(session: Session, request: Request): Promise<ReadingView | null> {
  if (!await brandV3ReadForOrg(session.orgId)) return null;
  session = await guardEffectiveSession(session, "stmt.view");
  if (!isUuid(request.unitId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(request.month)) throw new FlowError("errors.notFound");
  const typed = Object.fromEntries(request.spaceIds.flatMap(id => { const row = typedReading(request.typed, id); return row ? [[id, row]] : []; }));
  return tx(session.userId, async client => withEffectiveAuthority(client, session, "stmt.view", async () => {
    // The unit's meter in use: figures of a replaced main meter are never continued. A draft was never registered.
    const runs = await many<Run>(client, `SELECT r.id::text, r.status::text, to_char(r.period_start, 'YYYY-MM') AS month, r.rate_minor_per_unit::text AS rate, r.inputs,
        (SELECT array_agg(coalesce(l.room_id, r.unit_id)::text) FROM utility_allocation_lines l WHERE l.run_id = r.id AND l.bearer = 'tenant'
          AND (l.posted_invoice_line_id IS NOT NULL OR l.posted_ledger_transaction_id IS NOT NULL)) AS billed
      FROM utility_allocation_runs r JOIN meters m ON m.org_id = r.org_id AND m.id = r.meter_id
      WHERE r.org_id = $1 AND r.unit_id = $2 AND m.unit_id = $2 AND m.utility = 'electricity' AND m.room_id IS NULL AND m.archived_at IS NULL
        AND r.status IN ('approved', 'posted', 'pending_repost') ORDER BY r.period_start DESC, r.computed_at DESC`, [session.orgId, request.unitId]);
    const leases = [...new Set(runs.flatMap(run => readings(run.inputs).flatMap(row => row.leaseId ?? [])))];
    const contact = new Map(leases.length ? (await many<{ lease: string; contact: string }>(client,
      "SELECT lease_id::text AS lease, contact_id::text AS contact FROM lease_parties WHERE org_id = $1 AND lease_id = ANY($2::uuid[]) AND role = 'primary'", [session.orgId, leases])).map(row => [row.lease, row.contact]) : []);
    const were = (run: Run, space: string) => new Set(readings(run.inputs).flatMap(row => row.spaceId === space && row.leaseId ? contact.get(row.leaseId) ?? row.leaseId : []));

    const now = await tenants(client, session.orgId, request.unitId, request.month);
    const last: ReadingView["last"] = {};
    for (const id of request.spaceIds) {
      const run = runs.find(run => run.month < request.month && readings(run.inputs).some(row => row.spaceId === id));
      const kwh = run && readings(run.inputs).find(row => row.spaceId === id)!.currentKwh;
      // Nothing certain to continue from: a correction that isn't registered yet replaced the figures, or that month was 平均分攤.
      if (run?.status !== "posted" || kwh == null) continue;
      last[id] = { kwh, month: run.month, sameTenant: same(were(run, id), now(id)) };
    }

    const help = async (): Promise<BilledHelp> => {
      const contactUs = { kind: "contact" } as const, run = runs.find(run => run.month === request.month && run.status === "posted");
      if (!run || (request.rate !== undefined && Number(request.rate) !== rateMajorFromStored(run.rate))) return contactUs; // A wrong price isn't made up by readings.
      const stored = run.inputs as { sharedMeter?: unknown; totalKwh?: unknown };
      if (stored.sharedMeter && request.total !== undefined && Number(request.total) !== stored.totalKwh) return contactUs;
      const before = (id: string) => readings(run.inputs).find(row => row.spaceId === id);
      const changed = request.spaceIds.filter(id => run.billed?.includes(id) && typed[id] && (Number(typed[id].prev) !== before(id)?.previousKwh || Number(typed[id].curr) !== before(id)?.currentKwh));
      const later = runs.filter(other => other.month > run.month);
      // Billed again since: that bill already continued from this figure, or from another one.
      if (!changed.length || later.length > 1 || later[0]?.billed?.some(id => changed.includes(id))) return contactUs;
      const month = later[0]?.month ?? addMonth(run.month), then = await tenants(client, session.orgId, request.unitId, month);
      // Only a wrong 本期度數 continues into the next month, and only for the tenant who paid for it: 平均分攤 has no readings.
      const continues = (id: string) => before(id)?.currentKwh != null && Number(typed[id].prev) === before(id)!.previousKwh && were(run, id).size === 1 && same(were(run, id), then(id));
      return changed.every(continues) ? { kind: "next", month, runId: later[0]?.id ?? null } : contactUs;
    };
    return { last, billed: request.error === "errors.utilityBilled" ? await help() : null, typed, rate: request.error && request.rate !== undefined ? request.rate : null };
  }), requireOrgScope(session));
}
