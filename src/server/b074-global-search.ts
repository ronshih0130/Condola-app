import { TENANTS_ADMISSION_SQL } from "./b3-tenants";
import { brandV3EnabledForOrg } from "./brand-v3";
import { customAuthorityAllowsOn, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { ilikePattern, textSearch } from "./list-search";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import type { Session } from "./types";
import { SEARCH_GROUPS, SEARCH_PAGE_LIMIT, SEARCH_PREVIEW_LIMIT, searchTerms, type SearchGroup, type SearchInput, type SearchResult, type SearchRow } from "@/lib/global-search";

// MGT-139: the existing management route authority, not a new permission.
export function canGlobalSearch(s: Session) {
  return s.kind === "staff" && !s.needsSandbox && can(s, "props.view");
}
export function canSearchPhone(s: Session) {
  return canGlobalSearch(s) && (s.role === "admin" || s.role === "manager") && can(s, "tenants.contact");
}
export function canSearchOwners(s: Session) {
  return canGlobalSearch(s) && can(s, "props.edit");
}

// Reuse the tenant list's admission and directory population (R2-TEN). The
// destination is /m/tenants/[id], whose reader excludes archived contacts.
// Unlike the ordinary list, global search never matches email, LINE or legal names.
// The phone-authorized predicate recognizes Taiwan mobile numbers in both E.164
// digit form (8869...) and local digit form (09...), using the same bound pattern.
const tenantMatches = (includePhone: boolean) => `SELECT c.id::text AS id, c.display_name AS name, history.place AS detail,
  history.end_date::text AS "endDate", '/m/tenants/' || c.id AS href
 FROM contacts c
 LEFT JOIN LATERAL (
   SELECT (array_agg(h.place ORDER BY h.created_at DESC,h.id DESC))[1] AS place,
     (array_agg(h.end_date ORDER BY h.created_at DESC,h.id DESC) FILTER (WHERE h.status='active'))[1] AS end_date,
     string_agg(h.place,' ') AS places, count(*) AS n
   FROM (
     SELECT DISTINCT l.id,l.created_at,l.status,l.end_date,p.name || ' ' || u.label || coalesce(' ' || r.label,'') AS place
     FROM lease_parties lp JOIN leases l ON l.id=lp.lease_id AND l.org_id=lp.org_id
     JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
     JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
     LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
     WHERE lp.org_id=$1 AND lp.contact_id=c.id AND (lp.role='primary' OR ($3::boolean AND lp.role='co_tenant'))
   ) h
 ) history ON true
 WHERE c.org_id=$1 AND c.is_tenant AND c.archived_at IS NULL AND ($3::boolean OR history.n>0)
 AND (${textSearch(["c.display_name","coalesce(history.places,'')"])}
   ${includePhone ? "OR regexp_replace(c.phone_e164,'[^0-9]','','g') LIKE $4 OR regexp_replace(regexp_replace(c.phone_e164,'[^0-9]','','g'), '^8869', '09') LIKE $4" : ""})`;
const TENANTS = tenantMatches(false);
const TENANTS_PHONE = tenantMatches(true);

// A place match opens the existing property detail, which shows its rentable
// units and rooms. One result per property even if several of its units match.
const PROPERTIES = `SELECT p.id::text AS id,p.name,coalesce(p.address_display,'') AS detail,
 '/m/properties/' || p.id AS href,
 (SELECT count(*)::int FROM units u WHERE u.org_id=$1 AND u.property_id=p.id AND u.archived_at IS NULL AND u.rental_mode='whole_unit')
 + (SELECT count(*)::int FROM rooms r JOIN units u ON u.org_id=r.org_id AND u.id=r.unit_id
     WHERE r.org_id=$1 AND u.property_id=p.id AND u.archived_at IS NULL AND r.archived_at IS NULL AND u.rental_mode='by_room') AS rooms,
 (SELECT count(DISTINCT l.target_unit_id)::int FROM leases l JOIN units u ON u.org_id=l.org_id AND u.id=l.target_unit_id
     WHERE l.org_id=$1 AND l.property_id=p.id AND l.status IN ('active','pending_signature') AND u.archived_at IS NULL AND u.rental_mode='whole_unit')
 + (SELECT count(DISTINCT l.target_room_id)::int FROM leases l JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
     JOIN units u ON u.org_id=r.org_id AND u.id=r.unit_id
     WHERE l.org_id=$1 AND l.property_id=p.id AND l.status IN ('active','pending_signature') AND r.archived_at IS NULL AND u.archived_at IS NULL AND u.rental_mode='by_room') AS occupied
 FROM properties p WHERE p.org_id=$1 AND p.archived_at IS NULL AND (
 ${textSearch(["p.name","coalesce(p.address_display,'')"])} OR EXISTS (
 SELECT 1 FROM units u LEFT JOIN rooms r ON r.org_id=u.org_id AND r.unit_id=u.id AND r.archived_at IS NULL AND u.rental_mode='by_room'
 WHERE u.org_id=$1 AND u.property_id=p.id AND u.archived_at IS NULL
 AND (${textSearch(["u.label","coalesce(u.floor,'')","coalesce(r.label,'')","p.name || ' ' || u.label || coalesce(' ' || r.label,'')"])})))`;

const OWNERS = `SELECT c.id::text AS id,c.display_name AS name,NULL::text AS detail,
 '/m/owners/' || c.id AS href,
 (SELECT count(DISTINCT po.property_id)::int FROM property_owners po JOIN properties p ON p.org_id=po.org_id AND p.id=po.property_id
  WHERE po.org_id=$1 AND po.owner_contact_id=c.id AND p.archived_at IS NULL) AS "propertyCount"
 FROM contacts c WHERE c.org_id=$1 AND c.is_owner AND c.archived_at IS NULL AND ${textSearch(["c.display_name"])}`;

// The archive reader's population includes inherited archive state for units
// and rooms. Archived destinations must never link to an active editor.
const ARCHIVED = `SELECT p.id::text AS id,p.name,NULL::text AS detail,'/m/archive/property/' || p.id AS href
 FROM properties p WHERE p.org_id=$1 AND p.archived_at IS NOT NULL AND (${textSearch(["p.name","coalesce(p.address_display,'')"])})
 UNION ALL
 SELECT u.id::text,p.name || ' ' || u.label,NULL::text,'/m/archive/unit/' || u.id
 FROM units u JOIN properties p ON p.org_id=u.org_id AND p.id=u.property_id
 WHERE u.org_id=$1 AND (p.archived_at IS NOT NULL OR u.archived_at IS NOT NULL)
 AND (${textSearch(["u.label","p.name || ' ' || u.label"])})
 UNION ALL
 SELECT r.id::text,p.name || ' ' || u.label || ' ' || r.label,NULL::text,'/m/archive/room/' || r.id
 FROM rooms r JOIN units u ON u.org_id=r.org_id AND u.id=r.unit_id
 JOIN properties p ON p.org_id=u.org_id AND p.id=u.property_id
 WHERE r.org_id=$1 AND (p.archived_at IS NOT NULL OR u.archived_at IS NOT NULL OR r.archived_at IS NOT NULL)
 AND (${textSearch(["r.label","p.name || ' ' || u.label || ' ' || r.label"])})`;

export const GLOBAL_SEARCH_SQL = { tenants: TENANTS, properties: PROPERTIES, owners: OWNERS, archived: ARCHIVED };
export const GLOBAL_SEARCH_PHONE_SQL = TENANTS_PHONE;
const forbidden = () => new FlowError("errors.forbidden");

type Deps = { enabled?: typeof brandV3EnabledForOrg; transaction?: typeof tx };
export async function globalSearch(session: Session, input: SearchInput, deps: Deps = {}): Promise<SearchResult> {
  if (!canGlobalSearch(session)) throw forbidden();
  const admitted = await guardEffectiveSession(session, "props.view");
  if (!await (deps.enabled ?? brandV3EnabledForOrg)(admitted.orgId)) throw forbidden();
  if (!canGlobalSearch(admitted)) throw forbidden();
  return (deps.transaction ?? tx)(admitted.userId, async client => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    return withEffectiveReadAuthority(client, admitted, "props.view", async () => {
      const context = (await client.query<{ role: string; directory: boolean }>(TENANTS_ADMISSION_SQL,
        [admitted.orgId, admitted.sessionId, admitted.userId, admitted.environment, admitted.liveOrgId])).rows[0];
      if (!context || context.role !== admitted.role) throw forbidden();
      const phoneAllowed = canSearchPhone(admitted) && await customAuthorityAllowsOn(client, admitted, "tenants.contact");
      const ownersAllowed = canSearchOwners(admitted) && await customAuthorityAllowsOn(client, admitted, "props.edit");
      // Match the archive pages exactly (record-archive.ts archiveView/archiveList): once custom roles are
      // resolved for this session (assigned or not), they require props.edit, so the native accountant cannot open
      // archive results there and must not see them (Ron 12/04: no results the user cannot open).
      const archiveAllowed = !admitted.customRole || ownersAllowed;
      if ((input.group === "owners" && !ownersAllowed) || (input.group === "archived" && !archiveAllowed)) throw forbidden();
      const terms = searchTerms(input.q, phoneAllowed);
      if (!terms) return { sections: [] };
      const groups = SEARCH_GROUPS.filter(group =>
        (!input.group || group === input.group) &&
        (group !== "owners" || ownersAllowed) && (group !== "archived" || archiveAllowed));
      const sections = [];
      for (const group of groups) {
        const args: unknown[] = [admitted.orgId, ilikePattern(terms.q)];
        if (group === "tenants") {
          args.push(context.directory);
          if (terms.phone) args.push(`%${terms.phone}%`);
        }
        const limit = input.group ? SEARCH_PAGE_LIMIT : SEARCH_PREVIEW_LIMIT;
        const offset = input.group ? ((input.page ?? 1) - 1) * limit : 0;
        const sql = group === "tenants" && terms.phone ? TENANTS_PHONE : GLOBAL_SEARCH_SQL[group];
        const total = (await client.query<{ total: number }>(`SELECT count(*)::int AS total FROM (${sql}) matches`, args)).rows[0].total;
        const rows = total > offset ? (await client.query<SearchRow>(
          `SELECT * FROM (${sql}) matches ORDER BY name,href LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args, limit, offset])).rows : [];
        if (total || input.group) sections.push({ group: group as SearchGroup, total, rows });
      }
      return { sections };
    });
  }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
}
