import type { Client } from "pg";
import { guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { formerOwedSql, propertyLeaseStatusSql, propertyTargetsSql } from "./property-occupancy";
import { assertPerm, can } from "./perms";
import { isUuid } from "./repair-rules";
import { admitActiveArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import type { Session } from "./types";
import {
  MGT178_ELECTRICITY, MGT178_ROOM_TYPES, validateRoomValues,
  type Mgt178FieldError, type Mgt178Kind, type Mgt178Leases, type Mgt178Values,
} from "../components/v3/m/properties/room-page-rules";

/** MGT-178: one room (or 整層出租 unit) as stored. Read under props.view with the live role (custom roles included). */
export type Mgt178Space = {
  kind: Mgt178Kind; id: string; propertyId: string; propertyName: string; currency: string;
  unitId: string; unitLabel: string; label: string; floor: string | null; roomType: string | null;
  area: string | null; rentMinor: string | null; electricity: string | null; notes: string | null;
  /** Imported as in the rent; and the home's own way, which a room without one follows. */ electricityIncluded?: boolean | null; unitElectricity?: string | null;
  rate: string | null; rateReason: string | null; country: string;
};

const ROOM_SQL = `SELECT 'room'::text AS kind, r.id::text, u.property_id::text AS "propertyId", p.name AS "propertyName", p.currency,
  u.id::text AS "unitId", u.label AS "unitLabel", r.label, u.floor, r.room_type::text AS "roomType",
  r.area_value::text AS area, r.base_rent_minor::text AS "rentMinor", r.electricity_method AS electricity, r.notes,
  r.electricity_included AS "electricityIncluded", u.electricity_method AS "unitElectricity",
  r.rate_per_kwh::text AS rate, r.rate_cap_reason AS "rateReason", p.country_code AS country
 FROM rooms r JOIN units u ON u.id=r.unit_id AND u.org_id=r.org_id JOIN properties p ON p.id=u.property_id AND p.org_id=u.org_id
 WHERE r.id=$1::uuid AND r.org_id=$2 AND r.archived_at IS NULL AND u.archived_at IS NULL AND p.archived_at IS NULL AND u.rental_mode='by_room'`;
const UNIT_SQL = `SELECT 'whole_unit'::text AS kind, u.id::text, u.property_id::text AS "propertyId", p.name AS "propertyName", p.currency,
  u.id::text AS "unitId", u.label AS "unitLabel", u.label, u.floor, NULL::text AS "roomType",
  u.area_value::text AS area, u.base_rent_minor::text AS "rentMinor", u.electricity_method AS electricity, u.notes,
  u.electricity_included AS "electricityIncluded",
  u.rate_per_kwh::text AS rate, u.rate_cap_reason AS "rateReason", p.country_code AS country
 FROM units u JOIN properties p ON p.id=u.property_id AND p.org_id=u.org_id
 WHERE u.id=$1::uuid AND u.org_id=$2 AND u.archived_at IS NULL AND p.archived_at IS NULL AND u.rental_mode='whole_unit'`;
const PRIMARY = (lease: string) => `(SELECT c.display_name FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id AND c.org_id=lp.org_id
    WHERE lp.org_id=$1 AND lp.lease_id=${lease} AND lp.role='primary' ORDER BY lp.id LIMIT 1)`;
/** The row's lease (MGT-172 precedence is applied by the caller's leaseId) with its primary tenant (MGT-178-AC1), and in the same statement the
 * neighbours of MGT-202-AC5c: who comes next while somebody lives there today, and the last tenant who has left. For those who may see bills also
 * what is still owed or reported, the same lease, amount and report as in the room's row (formerOwedSql): theirs, or a tenant's before them (earlier). */
const REPORTED = `CASE WHEN o.debt->>'reported'='true' THEN '{"reported":true}'::jsonb ELSE '{}'::jsonb END`;
const LEASES_SQL = `SELECT (SELECT jsonb_build_object('status',l.status::text,'startDate',l.start_date::text,'endDate',l.end_date::text,'tenant',${PRIMARY("l.id")})
    FROM leases l WHERE l.org_id=$1 AND l.id=$2::uuid AND l.status IN ('draft','pending_signature','active')) AS lease,
  CASE WHEN present.turn=0 THEN (SELECT jsonb_build_object('leaseId',n."leaseId",'day',n."startDate",'tenant',${PRIMARY('n."leaseId"::uuid')})
    FROM ${propertyLeaseStatusSql("$1", "$3::uuid", "row", true)} n) END AS next,
  CASE WHEN f.id IS NOT NULL THEN jsonb_build_object('leaseId',f.id::text,'day',f.day::text,'tenant',${PRIMARY("f.id")},
    'owed',CASE WHEN o.debt->>'leaseId'=f.id::text THEN o.debt->>'amount' END)||CASE WHEN o.debt->>'leaseId'=f.id::text THEN ${REPORTED} ELSE '{}'::jsonb END END AS former,
  CASE WHEN o.debt IS NOT NULL AND o.debt->>'leaseId' IS DISTINCT FROM f.id::text THEN jsonb_build_object('leaseId',o.debt->>'leaseId','owed',o.debt->>'amount')||${REPORTED} END AS earlier
 FROM (${propertyTargetsSql("$1", "$3::uuid")}) t
 CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE timezone)::date AS today FROM properties WHERE org_id=$1 AND id=$3::uuid) p
 LEFT JOIN LATERAL ${propertyLeaseStatusSql("$1", "$3::uuid", "row")} present ON true
 CROSS JOIN LATERAL (SELECT CASE WHEN $5::boolean THEN ${formerOwedSql("$1", "p.today", "false", "$6::boolean")} END AS debt OFFSET 0) o
 LEFT JOIN LATERAL (SELECT l.id,coalesce(l.moved_out_on,l.terminated_on) AS day FROM leases l
    WHERE l.org_id=$1 AND l.unit_id=t.unit_id AND CASE t.kind WHEN 'room' THEN l.target_room_id=t.id ELSE l.target_unit_id=t.id END
      AND l.status IN ('active','ended','terminated') AND l.start_date<=coalesce(l.moved_out_on,l.terminated_on) AND coalesce(l.moved_out_on,l.terminated_on)<=p.today
      AND app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,p.today)
    ORDER BY day DESC,l.start_date DESC,l.id LIMIT 1) f ON true
 WHERE t.id=$4::uuid`;

async function readAs<T>(session: Session, read: (client: Client, session: Session) => Promise<T>) {
  const admitted = await guardEffectiveSession(session, "props.view");
  assertPerm(admitted, "props.view");
  if (admitted.needsSandbox) throw new FlowError("errors.forbidden");
  return tx(admitted.userId, client => withEffectiveReadAuthority(client, admitted, "props.view", () => read(client, admitted)),
    requireOrgScope(admitted), { readOnly: true });
}

export async function readMgt178Space(session: Session, kind: Mgt178Kind, id: string): Promise<Mgt178Space | null> {
  if (!isUuid(id)) return null;
  return readAs(session, async (client, admitted) =>
    (await client.query<Mgt178Space>(kind === "room" ? ROOM_SQL : UNIT_SQL, [id, admitted.orgId])).rows[0] ?? null);
}

/** money: this person may see bills; then the former tenant's line says what is still owed, or that a payment is reported. */
export async function readMgt178Leases(session: Session, space: Pick<Mgt178Space, "id" | "propertyId">, leaseId: string | null, money: boolean): Promise<Mgt178Leases> {
  if (leaseId && !isUuid(leaseId)) leaseId = null;
  return readAs(session, async (client, admitted) => {
    const row = (await client.query<Mgt178Leases>(LEASES_SQL, [admitted.orgId, leaseId, space.propertyId, space.id, money && mgt178MoneyAllowed(admitted), can(admitted, "pay.record")])).rows[0];
    return row ?? { lease: null, next: null, former: null };
  });
}

/** The room rows' money gate (mgt172MoneyAllowed in mgt172-room-rows.ts): 月租 is shown, prefilled and written only
 * with it (MGT-178-AC3/AC4). Repeated here so the writer does not load the row projection's readers. */
export function mgt178MoneyAllowed(session: Session) {
  return session.kind === "staff" && can(session, "stmt.view");
}

/** MGT-178-AC4/AC7: only P-ADM and P-MGR edit, with the live role (never the session snapshot). */
export function mgt178CanEdit(session: Session) {
  return session.kind === "staff" && session.role !== "accountant" && can(session, "props.edit");
}

export type Mgt178SaveResult = { state: "saved" } | { state: "invalid"; errors: Mgt178FieldError };

/** MGT-178-AC4. Writes only the dialog's fields. The owner, 樓層, 總度數 and 台電帳單金額 are never written here
 * (AC5: they live elsewhere or stay as imported), so a save can never change the property's primary owner (audit R-2). */
export async function saveMgt178Space(session: Session, kind: Mgt178Kind, id: string, values: Mgt178Values): Promise<Mgt178SaveResult> {
  session = await guardEffectiveSession(session, "props.edit");
  assertPerm(session, "props.edit");
  if (!mgt178CanEdit(session) || session.needsSandbox) throw new FlowError("errors.forbidden");
  if (!isUuid(id)) throw new FlowError("errors.notFound");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "props.edit", async () => {
    await admitActiveArchiveAncestry(client, session.orgId, { kind: kind === "room" ? "room" : "unit", id });
    await assertCurrentArchiveCaller(client, session);
    const current = (await client.query<Mgt178Space>(`${kind === "room" ? ROOM_SQL : UNIT_SQL} FOR UPDATE OF ${kind === "room" ? "r" : "u"}`, [id, session.orgId])).rows[0];
    if (!current) throw new FlowError("errors.notFound");
    const leased = (await client.query(`SELECT 1 FROM leases WHERE org_id=$1 AND status IN ('draft','pending_signature','active')
      AND ${kind === "room" ? "target_room_id" : "target_unit_id"}=$2::uuid LIMIT 1`, [session.orgId, id])).rowCount !== 0;
    const rentShown = !leased && mgt178MoneyAllowed(session);
    const errors = validateRoomValues(kind, values, rentShown);
    const label = values.label.trim();
    if (!errors.label && label !== current.label) {
      // 「此房號已在使用。」: the same 戶 (a whole unit: the same property), archived rooms included.
      const taken = kind === "room"
        ? await client.query(`SELECT 1 FROM rooms WHERE org_id=$1 AND unit_id=$2::uuid AND label=$3 AND id<>$4::uuid`, [session.orgId, current.unitId, label, id])
        : await client.query(`SELECT 1 FROM units WHERE org_id=$1 AND property_id=$2::uuid AND label=$3 AND id<>$4::uuid`, [session.orgId, current.propertyId, label, id]);
      if (taken.rowCount) errors.label = "taken";
    }
    // 房型 「—」 (offered only when nothing is stored) keeps the stored value, as B-042b's edit keeps stored empties;
    // room_type is NOT NULL, so it is never cleared. A picked value must be an option or the stored one.
    const roomType = kind !== "room" || values.roomType === "" ? null : values.roomType;
    if (roomType !== null && !(MGT178_ROOM_TYPES as readonly string[]).includes(roomType) && roomType !== current.roomType) errors.roomType = "invalid";
    const electricity = values.electricity === "" ? null : values.electricity;
    if (electricity !== null && !(MGT178_ELECTRICITY as readonly string[]).includes(electricity) && electricity !== current.electricity) errors.electricity = "invalid";
    if (Object.keys(errors).length) return { state: "invalid" as const, errors };
    const area = values.area.trim() ? Number(values.area.trim()) : null;
    const rent = values.rent.trim().replace(/,/g, "");
    // 月租 hidden (a lease that has not ended, or no money permission): the stored list price is kept.
    const rentMinor = !rentShown ? current.rentMinor : rent ? String(BigInt(rent) * BigInt(100)) : null;
    const rate = values.rate.trim() ? values.rate.trim() : null;
    // The legacy create/edit unit rule: 坪 in Taiwan, otherwise sq ft. A stored unit is kept.
    const areaUnit = current.country === "TW" ? "ping" : "sqft";
    const common = [id, session.orgId, label, area, rentMinor, electricity, values.notes.trim() || null, rate, values.rateReason.trim() || null, areaUnit];
    const set = `label=$3, area_value=$4::numeric, area_unit=CASE WHEN $4::numeric IS NULL THEN area_unit ELSE coalesce(area_unit,$10) END,
        base_rent_minor=$5::bigint, electricity_method=$6, notes=$7, rate_per_kwh=$8::numeric, rate_cap_reason=$9, updated_at=now()`;
    if (kind === "room") await client.query(`UPDATE rooms SET ${set}, room_type=coalesce($11::room_type, room_type) WHERE id=$1::uuid AND org_id=$2`, [...common, roomType]);
    else await client.query(`UPDATE units SET ${set} WHERE id=$1::uuid AND org_id=$2 AND rental_mode='whole_unit'`, common);
    await assertCurrentArchiveCaller(client, session);
    return { state: "saved" as const };
  }), requireOrgScope(session));
}
