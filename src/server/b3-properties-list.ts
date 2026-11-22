import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { TENANTS_ADMISSION_SQL } from "./b3-tenants";
import { LEASE_ENDING_SOON_DAYS } from "./b3-leases";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { searchProperties } from "./queries";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

// B-057 S1 (MGT-112-AC1/AC2/AC5…AC8, MGT-127-AC4, GS-39): the slim 3.0 property list. Rows, search and paging are
// exactly the legacy /m/properties reader (searchProperties: same admission, population, search terms and order).
// This module only adds two read-only projections of existing data: the organisation's 出租 totals for the header and
// which of the listed properties have an active lease ending within 60 days (即將到期, same window as R3-LIST).
// No new SQL object and no write.

export type PropertyListInput = { q?: string; page?: string };
export type PropertyListRow3 = {
  id: string; name: string; address: string; occupied: number; rooms: number; endingSoon: boolean;
};
export type PropertyListResult = { state: "unavailable" } | {
  state: "ready"; q: string; page: number; hasNext: boolean; total: number;
  totals: { occupied: number; rooms: number }; rows: PropertyListRow3[];
};
type Deps = {
  search?: typeof searchProperties; transaction?: typeof tx; now?: () => Date;
};
export const PROPERTY_LIST_PAGE_SIZE = 50;

/** $1 org. The same room / occupancy expressions as the legacy PROPERTY_LIST_SQL (src/server/queries.ts), summed
 * over the organisation's active properties. */
export const PROPERTY_TOTALS_SQL = `SELECT coalesce(sum(t.rooms),0)::int AS rooms, coalesce(sum(t.occupied),0)::int AS occupied FROM (
 SELECT
  (SELECT count(*) FROM rooms r JOIN units u ON u.id = r.unit_id
    WHERE u.property_id = p.id AND r.archived_at IS NULL AND u.archived_at IS NULL AND u.rental_mode = 'by_room')
  + (SELECT count(*) FROM units u WHERE u.property_id = p.id AND u.archived_at IS NULL AND u.rental_mode = 'whole_unit') AS rooms,
  (SELECT count(DISTINCT l.target_room_id) FROM leases l JOIN rooms r ON r.id = l.target_room_id JOIN units u ON u.id = r.unit_id
    WHERE l.property_id = p.id AND l.status IN ('pending_signature','active') AND u.rental_mode = 'by_room')
  + (SELECT count(DISTINCT l.target_unit_id) FROM leases l JOIN units u ON u.id = l.target_unit_id
    WHERE l.property_id = p.id AND l.status IN ('pending_signature','active') AND u.rental_mode = 'whole_unit') AS occupied
 FROM properties p WHERE p.org_id = $1 AND p.archived_at IS NULL) t`;

/** $1 org, $2 property ids, $3 captured instant. Active leases ending in the next 60 days of the property's calendar. */
export const PROPERTY_ENDING_SOON_SQL = `SELECT DISTINCT l.property_id::text AS id
 FROM leases l JOIN properties p ON p.id = l.property_id AND p.org_id = l.org_id
 WHERE l.org_id = $1 AND l.property_id = ANY($2::uuid[]) AND l.status = 'active' AND l.end_date IS NOT NULL
   AND l.end_date BETWEEN ($3::timestamptz AT TIME ZONE p.timezone)::date
     AND ($3::timestamptz AT TIME ZONE p.timezone)::date + ${LEASE_ENDING_SOON_DAYS}`;

const int = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
};

/** P-ADM, P-MGR, P-ACC (props.view). Maintenance never reaches the page (route permission props.view). */
export async function brandPropertyList(session: Session, input: PropertyListInput = {}, deps: Deps = {}): Promise<PropertyListResult> {
  try {
    const admitted = await guardEffectiveSession(session, "props.view");
    assertPerm(admitted, "props.view");
    if (admitted.needsSandbox) throw new FlowError("errors.forbidden");
    const list = await (deps.search ?? searchProperties)(admitted, { q: input.q, page: input.page, limit: PROPERTY_LIST_PAGE_SIZE });
    const ids = list.rows.map(row => row.id).filter(isUuid);
    const now = (deps.now ?? (() => new Date()))().toISOString();
    const extras = await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "props.view", async () => {
        const context = (await client.query<{ role: string }>(TENANTS_ADMISSION_SQL,
          [admitted.orgId, admitted.sessionId, admitted.userId, admitted.environment, admitted.liveOrgId])).rows[0];
        if (!context) throw new FlowError("errors.forbidden");
        const totals = (await client.query<{ rooms: number; occupied: number }>(PROPERTY_TOTALS_SQL, [admitted.orgId])).rows[0];
        const ending = ids.length
          ? (await client.query<{ id: string }>(PROPERTY_ENDING_SOON_SQL, [admitted.orgId, ids, now])).rows.map(row => row.id)
          : [];
        return { totals: { rooms: int(totals?.rooms), occupied: int(totals?.occupied) }, ending: new Set(ending) };
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
    return {
      state: "ready", q: list.q, page: list.page, hasNext: list.hasNext, total: list.total, totals: extras.totals,
      rows: list.rows.map(row => ({
        id: row.id, name: row.name, address: row.address_display, occupied: int(row.occupied), rooms: int(row.rooms),
        endingSoon: extras.ending.has(row.id),
      })),
    };
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError("b3_properties_list", error);
    return { state: "unavailable" };
  }
}
