// One rentable-target population and lease-status precedence for the list and property hero.
// Both parameters are internal SQL expressions, never values from the request.
const occupyingStatuses = ["pending_signature", "active"];

// R41 P-4 / #557 M2. Join property_owners po to contacts c by org and contact id.
// The first day counts and the end date is exclusive (PR-015).
export const CURRENT_PRIMARY_OWNER_SQL = `po.is_primary AND c.archived_at IS NULL
     AND po.effective_from<=current_date AND (po.effective_to IS NULL OR po.effective_to>current_date)`;

export function isPropertyOccupyingLease(status: string | null) {
  return status !== null && occupyingStatuses.includes(status);
}

/** "Rented today" for every shown count 「出租 x／y」, on lease `l`: signed or being signed, and not ended (app.b124_lease_ended, the rule of
 * the bills). The move-out day itself still counts, on the property's calendar. Only a count: which lease a room shows, and whether it can be
 * let again, stay with propertyLeaseStatusSql. The CASE keeps leases without such a date, nearly all of them, free of further reads. */
export const RENTED_LEASE_SQL = `l.status IN (${occupyingStatuses.map(status => `'${status}'`).join(",")}) AND CASE WHEN l.moved_out_on IS NULL AND l.terminated_on IS NULL THEN true
 ELSE NOT app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,(SELECT (now() AT TIME ZONE rp.timezone)::date FROM properties rp WHERE rp.id=l.property_id)) END`;

/** MGT-231: the tenant of lease `l` has left, by the same rule and the same calendar as RENTED_LEASE_SQL. */
const TENANT_LEFT_SQL = `CASE WHEN l.moved_out_on IS NULL AND l.terminated_on IS NULL THEN false
 ELSE app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,(SELECT (now() AT TIME ZONE rp.timezone)::date FROM properties rp WHERE rp.id=l.property_id)) END`;

/** Lease `l` has started, on the same calendar. The property is read only for a start within two days, where the calendars can differ. */
const STARTED_SQL = `CASE WHEN l.start_date < current_date-2 THEN true WHEN l.start_date > current_date+2 THEN false
 ELSE l.start_date <= (SELECT (now() AT TIME ZONE rp.timezone)::date FROM properties rp WHERE rp.id=l.property_id) END`;

export function propertyTargetsSql(org: string, property: string) {
  return `SELECT r.id,r.unit_id,u.label AS unit_label,r.label,r.room_type::text AS room_type,'room' AS kind,u.floor
 FROM rooms r JOIN units u ON u.id=r.unit_id AND u.org_id=r.org_id
 WHERE r.org_id=${org} AND u.property_id=${property} AND u.rental_mode = 'by_room'
 AND r.archived_at IS NULL AND u.archived_at IS NULL
 UNION ALL
 SELECT u.id,u.id,u.label,u.label,NULL,'whole_unit',u.floor FROM units u
 WHERE u.org_id=${org} AND u.property_id=${property} AND u.rental_mode = 'whole_unit' AND u.archived_at IS NULL`;
}

/** What a room's row says of its lease, in one read. "startsOn": it hasn't started (MGT-202-AC5c). "leavesOn": the recorded move-out day is today or later (AC5b). */
const LEASE_ROW_SQL = `l.id::text AS "leaseId",l.status::text AS "leaseStatus",l.start_date::text AS "startDate",l.end_date::text AS "endDate",l.renewal_status::text AS "renewalStatus",o.turn,
 CASE WHEN NOT (${STARTED_SQL}) THEN l.start_date::text END AS "startsOn",
 CASE WHEN l.status='active' AND l.moved_out_on IS NOT NULL AND o.turn<>3 THEN l.moved_out_on::text END AS "leavesOn"`;

/** What is still to be collected on lease `lease`: `amount` is all of its open bills, 「已退租・待收」; `late` is the due day of the oldest one if that is
 * before `today`, the property's own day. null when nothing is owed. For those who may see bills only. */
export type LeaseOwed = { amount: string; late: string | null };
export const leaseOwedSql = (org: string, lease: string, today: string) => `(SELECT CASE WHEN count(*)>0 THEN
   jsonb_build_object('amount',sum(i.balance_minor)::text,'late',CASE WHEN min(i.due_date)<${today} THEN min(i.due_date)::text END) END FROM invoices i
 WHERE i.org_id=${org} AND i.lease_id=${lease} AND i.status IN ('open','partially_paid') AND i.balance_minor>0)`;

/** The one lease a room shows (MGT-202-AC5c). 0: who lives there today, an active lease that has started and whose tenant hasn't left; of several the
 * last to start. 1: who comes next, signed for a later start or being signed, the earliest start first. 2: a draft, the earliest start first; it never
 * hides a lease that somebody is bound by, and the counts 「出租 x／y」 go on agreeing. 3: only a tenant who has left (MGT-231). The number of
 * the lease decides nothing but a full tie. For a LATERAL join: "row" is everything the row says, "owed" the
 * lease and what it still owes once its tenant has left. coming: only who comes next, 1 and 2. */
export function propertyLeaseStatusSql(org: string, property: string, projection: "status" | "id" | "row" | "owed" = "status", coming = false) {
  return `(SELECT ${projection === "row" ? LEASE_ROW_SQL : projection === "owed" ? `l.id::text AS lease_id,CASE WHEN o.turn=3 THEN ${leaseOwedSql(org, "l.id", "(SELECT (now() AT TIME ZONE rp.timezone)::date FROM properties rp WHERE rp.id=l.property_id)")} END AS owed` : `l.${projection}::text`} FROM leases l CROSS JOIN LATERAL (SELECT CASE l.status WHEN 'draft' THEN 2 WHEN 'pending_signature' THEN 1 ELSE CASE WHEN ${TENANT_LEFT_SQL} THEN 3 WHEN ${STARTED_SQL} THEN 0 ELSE 1 END END AS turn OFFSET 0) o WHERE l.org_id=${org} AND l.property_id=${property} AND l.unit_id=t.unit_id
 AND ((t.kind='room' AND l.target_room_id=t.id) OR (t.kind='whole_unit' AND l.target_unit_id=t.id))
 AND l.status IN ('draft','pending_signature','active')${coming ? " AND o.turn IN (1,2)" : ""}
 ORDER BY o.turn,CASE WHEN o.turn IN (1,2) THEN l.start_date-date '2000-01-01' ELSE date '2000-01-01'-l.start_date END,
 CASE l.status WHEN 'active' THEN 0 ELSE 1 END,l.id LIMIT 1)`;
}

/** One target `t` of propertyTargetsSql is rented today. */
export function propertyRentedSql(org: string, property: string) {
  return `EXISTS (SELECT 1 FROM leases l WHERE l.org_id=${org} AND l.property_id=${property} AND l.unit_id=t.unit_id
 AND ((t.kind='room' AND l.target_room_id=t.id) OR (t.kind='whole_unit' AND l.target_unit_id=t.id)) AND ${RENTED_LEASE_SQL})`;
}

export function propertyOccupancySql(org: string, property: string) {
  return `SELECT count(*) AS rooms,
 count(*) FILTER (WHERE ${propertyRentedSql(org, property)}) AS occupied
 FROM (${propertyTargetsSql(org, property)}) t`;
}
