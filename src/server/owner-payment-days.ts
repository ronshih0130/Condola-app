import type { Client } from "pg";
import { assertCustomAuthorityOn } from "./b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { spaceKey } from "./own39-next-lease";
import type { Session } from "./types";

/**
 * PLT-60: how a rent stands with its day, for 我的物件. `day` = when it was paid, reported or is due. The words come from app.owner_space_month, the reader that
 * also answers in a LINE group of owners, so both say the same. Its own switch: owner_payment_days. Where that reader can't tell, there is no row and the
 * page keeps the words it has.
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
    WHERE f."on"`, [session.orgId, "owner_payment_days", "propertyIds" in homes ? homes.propertyIds : null, "unitId" in homes ? homes.unitId : null, months && months.map(month => `${month}-01`)]);
  return new Map(rows.filter(row => row.day !== null && STATES.includes(row.state)).map(row => [paymentKey(row.unitId, row.roomId, months && row.month), { state: row.state as PaymentDay["state"], day: row.day!, today: row.today }]));
}
export const paymentKey = (unitId: string, roomId: string | null, month: string | null) => `${spaceKey(unitId.toLowerCase(), roomId?.toLowerCase() ?? null)}:${month ?? ""}`;
