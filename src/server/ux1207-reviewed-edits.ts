/**
 * UX review 12/07 item (a): property list and hero count the same rentable targets and occupying lease statuses.
 * Byte-for-byte pins of queries.ts apply these exact edits, each exactly once, after the earlier reviewed sets.
 */
export const UX1207_QUERIES_EDITS: ReadonlyArray<readonly [string, string]> = [
  [
    "import { ownerPropertyScope, ownerStatementScope } from \"./owner-scope\";\n",
    "import { propertyOccupancySql } from \"./property-occupancy\";\nimport { ownerPropertyScope, ownerStatementScope } from \"./owner-scope\";\n",
  ],
  [
    "              (\n                (SELECT count(*) FROM rooms r JOIN units u ON u.id = r.unit_id\n                  WHERE u.property_id = p.id AND r.archived_at IS NULL AND u.archived_at IS NULL AND u.rental_mode = 'by_room')\n                + (SELECT count(*) FROM units u\n                    WHERE u.property_id = p.id AND u.archived_at IS NULL AND u.rental_mode = 'whole_unit')\n              )::text AS rooms,\n              (\n                (SELECT count(DISTINCT l.target_room_id) FROM leases l\n                   JOIN rooms r ON r.id = l.target_room_id\n                   JOIN units u ON u.id = r.unit_id\n                  WHERE l.property_id = p.id AND l.status IN ('pending_signature','active') AND u.rental_mode = 'by_room')\n                + (SELECT count(DISTINCT l.target_unit_id) FROM leases l\n                    JOIN units u ON u.id = l.target_unit_id\n                   WHERE l.property_id = p.id AND l.status IN ('pending_signature','active') AND u.rental_mode = 'whole_unit')\n              )::text AS occupied,\n              (SELECT c.display_name FROM property_owners po JOIN contacts c ON c.id = po.owner_contact_id\n                WHERE po.property_id = p.id AND po.is_primary LIMIT 1) AS owner_name\n         FROM properties p\n",
    "              occupancy.rooms::text AS rooms, occupancy.occupied::text AS occupied,\n              (SELECT c.display_name FROM property_owners po JOIN contacts c ON c.id = po.owner_contact_id\n                WHERE po.property_id = p.id AND po.is_primary LIMIT 1) AS owner_name\n         FROM properties p CROSS JOIN LATERAL (${propertyOccupancySql(\"p.org_id\", \"p.id\")}) occupancy\n",
  ],
];

export function withUx1207QueriesEdits(text: string): string {
  return UX1207_QUERIES_EDITS.reduce((out, [from, to]) => {
    if (out.split(from).length - 1 !== 1) throw new Error(`UX 12/07 queries.ts edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
    return out.replace(from, to);
  }, text);
}
