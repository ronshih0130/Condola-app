import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { svc, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { bigintMinor } from "../lib/deposit-topup";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { displaySampleName } from "../sample-name";
import type { Session } from "./types";

/** MGT-151-AC7: one lease whose sent 退租結算 the tenant still owes something of (應補 less 已補, by the version sent last). */
export type OpenTopup = { leaseId: string; amountMinor: string; currency: string; minorUnit: number; tenant: string; spaceLabel: string; propertyName: string };
export type OpenTopups = { state: "off" | "forbidden" | "unavailable" } | { state: "ready"; rows: OpenTopup[] };
type Deps = { v3?: typeof brandV3ReadForOrg; transaction?: typeof svc; names?: typeof tx };

/**
 * Every open top-up of the company, the oldest settlement first, for those who may read 退租結算 (pay.record, the same right that
 * recording needs). The amounts come from app.b011_topup_view, which checks the session, the right and the switch itself and reads the
 * sent settlements only; the names are an ordinary read of exactly these leases under row security.
 */
export async function openTopups(input: Session, deps: Deps = {}): Promise<OpenTopups> {
  if (!can(input, "pay.record")) return { state: "forbidden" };
  try {
    if (!(await (deps.v3 ?? brandV3ReadForOrg)(input.orgId))) return { state: "off" };
    const session = await guardEffectiveSession(input, "pay.record");
    if (session.kind !== "staff" || !can(session, "pay.record") || ![session.orgId, session.liveOrgId, session.sessionId].every(id => typeof id === "string" && isUuid(id)))
      return { state: "forbidden" };
    const result = await (deps.transaction ?? svc)(session.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      return (await client.query<{ result: { open?: unknown } | null }>("SELECT app.b011_topup_view($1::uuid,$2::uuid,$3::text,$4::uuid,'staff',NULL) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId])).rows[0]?.result;
    }, { isolation: "repeatable read" });
    if (result === null) return { state: "off" };
    if (!result || !Array.isArray(result.open)) throw new Error("Invalid open top-ups");
    const open = result.open as Pick<OpenTopup, "leaseId" | "amountMinor" | "currency" | "minorUnit">[];
    if (!open.every(row => row && isUuid(row.leaseId) && bigintMinor(row.amountMinor) && BigInt(row.amountMinor) > BigInt(0) && /^[A-Z]{3}$/.test(row.currency)
      && Number.isInteger(row.minorUnit))) throw new Error("Invalid open top-up");
    if (!open.length) return { state: "ready", rows: [] };
    const names = await (deps.names ?? tx)(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", async () => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return (await client.query<{ leaseId: string; tenant: string; spaceLabel: string; propertyName: string }>(`SELECT l.id::text AS "leaseId",
        coalesce((SELECT string_agg(c.display_name, '、' ORDER BY c.display_name, c.id) FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
          WHERE lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role = 'primary'), '') AS tenant,
        CASE WHEN r.id IS NULL THEN u.label ELSE u.label || '-' || r.label END AS "spaceLabel", p.name AS "propertyName"
        FROM leases l JOIN properties p ON p.id = l.property_id AND p.org_id = l.org_id JOIN units u ON u.id = l.unit_id AND u.org_id = l.org_id
        LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = l.org_id
       WHERE l.org_id = $1 AND l.id = ANY($2::uuid[])`, [session.orgId, open.map(row => row.leaseId)])).rows;
    }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    const of = new Map(names.map(row => [row.leaseId, row]));
    // The total is the sum of the list, so a lease without its names is no reason to leave its amount out.
    if (open.some(row => !of.has(row.leaseId))) throw new Error("Open top-up without its lease");
    return { state: "ready", rows: open.map(row => { const name = of.get(row.leaseId)!;
      return { leaseId: row.leaseId, amountMinor: row.amountMinor, currency: row.currency, minorUnit: row.minorUnit, tenant: displaySampleName(name.tenant), spaceLabel: name.spaceLabel, propertyName: name.propertyName }; }) };
  } catch (error) {
    if ((error instanceof FlowError && error.key === "errors.forbidden") || [(error as { code?: unknown })?.code, (error as { cause?: { code?: unknown } })?.cause?.code].includes("42501")) return { state: "forbidden" };
    logServerError("open_topups", error);
    return { state: "unavailable" };
  }
}
