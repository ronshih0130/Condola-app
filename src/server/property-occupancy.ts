// One rentable-target population and lease-status precedence for the list and property hero.
// Both parameters are internal SQL expressions, never values from the request.
const occupyingStatuses = ["pending_signature", "active"];

export function isPropertyOccupyingLease(status: string | null) {
  return status !== null && occupyingStatuses.includes(status);
}

export function propertyTargetsSql(org: string, property: string) {
  return `SELECT r.id,r.unit_id,u.label AS unit_label,r.label,r.room_type::text AS room_type,'room' AS kind,u.floor
 FROM rooms r JOIN units u ON u.id=r.unit_id AND u.org_id=r.org_id
 WHERE r.org_id=${org} AND u.property_id=${property} AND u.rental_mode = 'by_room'
 AND r.archived_at IS NULL AND u.archived_at IS NULL
 UNION ALL
 SELECT u.id,u.id,u.label,u.label,NULL,'whole_unit',u.floor FROM units u
 WHERE u.org_id=${org} AND u.property_id=${property} AND u.rental_mode = 'whole_unit' AND u.archived_at IS NULL`;
}

export function propertyLeaseStatusSql(org: string, property: string, projection: "status" | "id" | "end_date" | "renewal_status" = "status") {
  return `(SELECT l.${projection}::text FROM leases l WHERE l.org_id=${org} AND l.property_id=${property} AND l.unit_id=t.unit_id
 AND ((t.kind='room' AND l.target_room_id=t.id) OR (t.kind='whole_unit' AND l.target_unit_id=t.id))
 AND l.status IN ('draft','pending_signature','active')
 ORDER BY CASE l.status WHEN 'active' THEN 0 WHEN 'pending_signature' THEN 1 ELSE 2 END,l.id LIMIT 1)`;
}

export function propertyOccupancySql(org: string, property: string) {
  return `SELECT count(*) AS rooms,
 count(*) FILTER (WHERE ${propertyLeaseStatusSql(org, property)} IN (${occupyingStatuses.map(status => `'${status}'`).join(',')})) AS occupied
 FROM (${propertyTargetsSql(org, property)}) t`;
}
