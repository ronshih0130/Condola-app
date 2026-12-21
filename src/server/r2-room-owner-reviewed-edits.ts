/**
 * Audit R-2 (hub prop-audit-1214 review.md §5): the room/unit and property edit pages' 屋主 select must keep the
 * property's current owner even when that owner contact was archived. listOwners gains an optional propertyId whose
 * current primary owner (same firm, is_owner) stays listed; archived co-owners do not. Byte-for-byte pins of queries.ts (today-v3, b090 flag-off parity)
 * apply exactly this edit, once, after the earlier reviewed sets; both sides are pinned, so any other change to
 * queries.ts still fails those pins.
 */
export const R2_ROOM_OWNER_QUERIES_EDITS: ReadonlyArray<readonly [string, string]> = [
  [
    "export async function listOwners(session: Session) {\n  session = await guardEffectiveSession(session, \"props.view\");\n  await admitCustomRead(session, \"props.view\");\n  return tx(session.userId, async (client) =>\n    withEffectiveReadAuthority(client, session, \"props.view\", async () => many<{ id: string; name: string }>(\n      client,\n      `SELECT id::text, display_name AS name FROM contacts\n        WHERE org_id = $1 AND is_owner AND archived_at IS NULL\n        ORDER BY display_name`,\n      [session.orgId],\n    ), true), requireOrgScope(session), effectiveReadOptions(session),\n  );\n}\n",
    "/** Active 屋主 contacts in the signed-in firm. With `propertyId`, the\n * property's current primary owner is kept even when archived, so an edit form\n * can show (and resubmit unchanged) the owner it preselects (audit R-2). */\nexport async function listOwners(session: Session, propertyId?: string) {\n  session = await guardEffectiveSession(session, \"props.view\");\n  await admitCustomRead(session, \"props.view\");\n  return tx(session.userId, async (client) =>\n    withEffectiveReadAuthority(client, session, \"props.view\", async () => many<{ id: string; name: string }>(\n      client,\n      `SELECT c.id::text, c.display_name AS name FROM contacts c\n        WHERE c.org_id = $1 AND c.is_owner\n          AND (c.archived_at IS NULL\n            OR ($2::uuid IS NOT NULL AND EXISTS (\n              SELECT 1 FROM property_owners po\n               WHERE po.org_id = $1 AND po.property_id = $2::uuid AND po.owner_contact_id = c.id AND po.is_primary)))\n        ORDER BY c.display_name`,\n      [session.orgId, propertyId ?? null],\n    ), true), requireOrgScope(session), effectiveReadOptions(session),\n  );\n}\n",
  ],
];

export function withR2RoomOwnerQueriesEdits(text: string): string {
  return R2_ROOM_OWNER_QUERIES_EDITS.reduce((out, [from, to]) => {
    if (out.split(from).length - 1 !== 1) throw new Error(`R-2 queries.ts edit does not apply exactly once: ${from.trim().slice(0, 60)}`);
    return out.replace(from, to);
  }, text);
}

/** Audit R-2: the room/unit edit pages load the editor first, then the owner list scoped to its property. Byte pins of
 * those pages (mgt172-ui host pin) reverse exactly these replacements, each once, before comparing to their base. */
export const R2_ROOM_OWNER_PAGE_REVERSALS: ReadonlyArray<readonly [string, string]> = [
  ["  const [space, properties, repairs] = await Promise.all([\n", "  const [space, properties, owners, repairs] = await Promise.all([\n"],
  ["    listProperties(session),\n    spaceRepairs(", "    listProperties(session),\n    listOwners(session),\n    spaceRepairs("],
  ["  if (!space) notFound();\n  const owners = await listOwners(session, space.propertyId);\n", "  if (!space) notFound();\n"],
];
