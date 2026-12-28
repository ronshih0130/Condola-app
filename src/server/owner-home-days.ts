import type { Client } from "pg";
import { assertCustomAuthorityOn } from "./b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { spaceKey } from "./own39-next-lease";
import type { Session } from "./types";

/**
 * PLT-60: what 我的物件 gets from app.owner_space_month and app.owner_space_repairs, the readers that also answer in a LINE group of owners, so that both
 * say the same: how a rent stands with its day, and the finished repairs. Its own switch: owner_home_days. `day` = when it was paid, reported or is due.
 * Where a reader can't tell, there is no row and the page keeps the words it has.
 */
export type PaymentDay = { state: "paid" | "reported" | "partial" | "open"; day: string; today: boolean };
const STATES: readonly string[] = ["paid", "reported", "partial", "open"];
type Row = { unitId: string; roomId: string | null; month: string; state: string; day: string | null; today: boolean };

/** Runs inside the owner reader's own transaction, for homes its gateway has just admitted. `months` null = the current one, by the home's own day. */
export async function paymentDays(client: Client, session: Session, homes: { propertyIds: readonly string[] } | { unitId: string }, months: readonly string[] | null): Promise<Map<string, PaymentDay>> {
  if (session.kind !== "owner" || months?.length === 0) return new Map();
  await assertCustomAuthorityOn(client, session, null);
  const { rows } = await client.query<Row>(`SELECT m.unit_id::text AS "unitId", m.room_id::text AS "roomId", to_char(m.month,'YYYY-MM') AS month, m.state, m.day::text AS day, m.day=m.today AS today
    FROM (${DAILY_OPS_FLAG_SQL}) f CROSS JOIN LATERAL app.owner_space_month($1, coalesce($3::uuid[], ARRAY(SELECT u.property_id FROM units u WHERE u.org_id=$1 AND u.id=$4::uuid)), $5::date[]) m
    WHERE f."on"`, [session.orgId, "owner_home_days", "propertyIds" in homes ? homes.propertyIds : null, "unitId" in homes ? homes.unitId : null, months && months.map(month => `${month}-01`)]);
  return new Map(rows.filter(row => row.day !== null && STATES.includes(row.state)).map(row => [paymentKey(row.unitId, row.roomId, months && row.month), { state: row.state as PaymentDay["state"], day: row.day!, today: row.today }]));
}
/** A repair that is finished. Its title stands on this page, as the open ones' do; `day` = when it was solved or closed. */
export type FinishedRepair = { id: string; title: string; status: "resolved" | "closed"; day: string };
/** The repairs of one home that were finished while this owner had it, for a home the gateway has just admitted. The newest five, as many as it shows of the open ones. */
export async function finishedRepairs(client: Client, session: Session, unitId: string, roomId: string | null): Promise<FinishedRepair[]> {
  if (session.kind !== "owner") return [];
  await assertCustomAuthorityOn(client, session, null);
  return (await client.query<FinishedRepair>(`SELECT r.id::text AS id, t.title, r.status, r.done::text AS day FROM (${DAILY_OPS_FLAG_SQL}) f
    CROSS JOIN LATERAL app.owner_space_repairs($1, ARRAY(SELECT u.property_id FROM units u WHERE u.org_id=$1 AND u.id=$3::uuid), ARRAY(SELECT c.id FROM contacts c WHERE c.org_id=$1 AND c.user_id=$5::uuid AND c.is_owner AND c.archived_at IS NULL)) r JOIN maintenance_tickets t ON t.org_id=$1 AND t.id=r.id
    WHERE f."on" AND r.done IS NOT NULL AND r.unit_id=$3::uuid AND ($4::uuid IS NULL OR r.room_id=$4::uuid) ORDER BY r.done DESC, r.id LIMIT 5`, [session.orgId, "owner_home_days", unitId, roomId, session.userId])).rows;
}
export const paymentKey = (unitId: string, roomId: string | null, month: string | null) => `${spaceKey(unitId.toLowerCase(), roomId?.toLowerCase() ?? null)}:${month ?? ""}`;
