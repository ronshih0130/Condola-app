import { brandV3ReadForOrg } from "./brand-v3";
import { TENANTS_ADMISSION_SQL } from "./b3-tenants";
import { guardEffectiveSession, withEffectiveReadAuthority, customAuthorityAllowsOn } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { ilikePattern, parseListQuery, textSearch } from "./list-search";
import type { Session } from "./types";

/** B116/MGT-153 read-source preparation. No route, write, send, new flag or gate resolver is enabled by this module.
 * The future host must pass the approved server-side item gate; omitted gate is always OFF. */
export type InvitedRosterInput = { q?: string; cursor?: string };
export type InvitedRosterRow = { id: string; leaseId: string; name: string; place: string; invitedAt: string };
export type InvitedRoster = { state: "off" | "forbidden" | "unavailable" } | {
  state: "ready"; total: number; waitingOlderThan3d: number; filteredCount: number; q: string; rows: InvitedRosterRow[]; nextCursor: string | null;
};
type Deps = { /** Trusted selected-org server flag provider; never a request argument. */ itemGate?: (orgId: string) => Promise<boolean>;
  v3?: typeof brandV3ReadForOrg; transaction?: typeof tx };
export const INVITED_PAGE_SIZE = 50;

// The approved bounded prep uses #433's exact non-lock primary/co-tenant predicate. Keep this in parity with
// portalTenantPartyAllowedOn; the unmerged #433 parent is pinned. Draft/current-status convention still needs PE
// host confirmation; terminal leases never become current due to a stale invite. No LINE/account readiness inference.
export const B116_PARTY_PREDICATE = `EXISTS (SELECT 1 FROM lease_parties lp JOIN organizations o ON o.id=lp.org_id
  WHERE lp.org_id=i.org_id AND lp.lease_id=i.lease_id AND lp.contact_id=i.contact_id
    AND (lp.role='primary' OR (lp.role='co_tenant' AND o.feature_flags->'cotenant_portal_invite'='true'::jsonb)))`;
const POPULATION = `WITH current_pending AS MATERIALIZED (
 SELECT i.contact_id,i.org_id,i.lease_id,i.kind,i.created_at,i.accepted_at,i.accepted_by,
        count(*) OVER (PARTITION BY i.contact_id) AS pending_count
 FROM invitations i
 WHERE i.org_id=$1 AND i.contact_id IS NOT NULL
   AND i.status='pending' AND i.kind IN ('tenant','owner') AND i.expires_at>now()
), malformed AS (
 SELECT 1 FROM current_pending i WHERE i.kind='tenant'
   AND (i.pending_count<>1 OR i.accepted_at IS NOT NULL OR i.accepted_by IS NOT NULL OR i.lease_id IS NULL)
), population AS MATERIALIZED (
 SELECT c.id,c.display_name AS name,l.id AS "leaseId",
   p.name || ' ' || u.label || coalesce(' ' || r.label,'') AS place,i.created_at AS "invitedAt"
 FROM current_pending i
 JOIN contacts c ON c.id=i.contact_id AND c.org_id=i.org_id
 JOIN leases l ON l.id=i.lease_id AND l.org_id=i.org_id
 JOIN properties p ON p.id=l.property_id AND p.org_id=l.org_id
 JOIN units u ON u.id=l.unit_id AND u.org_id=l.org_id
 LEFT JOIN rooms r ON r.id=l.target_room_id AND r.org_id=l.org_id
 WHERE i.kind='tenant' AND i.pending_count=1 AND i.accepted_at IS NULL AND i.accepted_by IS NULL
   AND c.is_tenant AND c.archived_at IS NULL AND p.archived_at IS NULL AND u.archived_at IS NULL
   AND (l.target_room_id IS NULL OR (r.id IS NOT NULL AND r.archived_at IS NULL))
   AND l.status IN ('draft','pending_signature','active')
   AND ${B116_PARTY_PREDICATE}
), filtered AS (
 SELECT * FROM population WHERE ($2::text IS NULL OR ${textSearch(["name", "place"])})
)`;
export const INVITED_SUMMARY_SQL = `${POPULATION}
 SELECT (SELECT count(*)::int FROM population) AS total,
        (SELECT count(*)::int FROM population WHERE "invitedAt" < now() - interval '72 hours') AS "waitingOlderThan3d",
        (SELECT count(*)::int FROM filtered) AS "filteredCount", EXISTS(SELECT 1 FROM malformed) AS malformed`;
export const INVITED_LIST_SQL = `${POPULATION}
 SELECT id::text,name,"leaseId"::text,place,"invitedAt" FROM filtered
 WHERE ($3::text IS NULL OR (name,id)>($3::text,$4::uuid))
 ORDER BY name,id LIMIT $5`;

// Keyset cursor is never a permission grant: restrict to the same exact selected org/query; validate each scalar.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function parseCursor(value: string | undefined, org: string, q: string): { name: string; id: string } | null {
  if (value === undefined) return null;
  if (!value || value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid cursor");
  const c = JSON.parse(Buffer.from(value,"base64url").toString("utf8"));
  if (!c || c.v !== 1 || c.org !== org || c.q !== q || typeof c.name !== "string" || c.name.length > 1000
    || typeof c.id !== "string" || !UUID.test(c.id)) throw new Error("Invalid cursor scope");
  return { name: c.name, id: c.id };
}
const administrative = (role: unknown) => role === "admin" || role === "manager";
const safeCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/** Read once in the selected org snapshot. No business query before item/permission/current session admission. */
export async function readInvitedRoster(session: Session, input: InvitedRosterInput = {}, deps: Deps = {}): Promise<InvitedRoster> {
  if (!deps.itemGate) return { state: "off" };
  if (session.kind !== "staff" || !administrative(session.role) || session.needsSandbox) return { state: "forbidden" };
  try {
    if (await (deps.v3 ?? brandV3ReadForOrg)(session.orgId) !== true || await deps.itemGate(session.orgId) !== true) return { state: "off" };
    const admitted = await guardEffectiveSession(await guardEffectiveSession(session,"props.view"),"leases.edit");
    assertPerm(admitted,"props.view"); assertPerm(admitted,"leases.edit");
    if (admitted.kind !== "staff" || !administrative(admitted.role) || admitted.needsSandbox || admitted.orgId !== session.orgId
      || admitted.liveOrgId !== session.liveOrgId || admitted.environment !== session.environment
      || admitted.userId !== session.userId || admitted.sessionId !== session.sessionId) return { state: "forbidden" };
    const { q } = parseListQuery(input);
    const cursor = parseCursor(input.cursor,admitted.orgId,q);
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client,admitted,"props.view",async () => {
        const context = (await client.query<{role:string}>(TENANTS_ADMISSION_SQL,
          [admitted.orgId,admitted.sessionId,admitted.userId,admitted.environment,admitted.liveOrgId])).rows[0];
        if (!context || !administrative(context.role) || context.role !== admitted.role) throw new FlowError("errors.forbidden");
        const native = (await client.query<{allowed:boolean}>("SELECT app.has_role($1::uuid, '{admin,manager}'::org_role[]) AS allowed",[admitted.orgId])).rows[0];
        if (native?.allowed !== true || !await customAuthorityAllowsOn(client,admitted,"leases.edit")) throw new FlowError("errors.forbidden");
        const args = [admitted.orgId,ilikePattern(q)];
        const summary = (await client.query<{total:number;waitingOlderThan3d:number;filteredCount:number;malformed:boolean}>(INVITED_SUMMARY_SQL,args)).rows[0];
        if (!summary || summary.malformed !== false || !safeCount(summary.total) || !safeCount(summary.waitingOlderThan3d)
          || !safeCount(summary.filteredCount) || summary.waitingOlderThan3d>summary.total || summary.filteredCount>summary.total) throw new Error("Incomplete invited roster");
        const page = (await client.query<Omit<InvitedRosterRow,"invitedAt"> & {invitedAt:Date|string}>(INVITED_LIST_SQL,
          [...args,cursor?.name??null,cursor?.id??null,INVITED_PAGE_SIZE+1])).rows;
        if ((!cursor && page.length!==Math.min(INVITED_PAGE_SIZE+1,summary.filteredCount)) || page.length>INVITED_PAGE_SIZE+1 || page.length>summary.filteredCount || new Set(page.map(r=>r.id)).size!==page.length) throw new Error("Incomplete invited page");
        const validated = page.map(({id,leaseId,name,place,invitedAt}):InvitedRosterRow => {
          if (typeof id!=="string" || !UUID.test(id) || typeof leaseId!=="string" || !UUID.test(leaseId)
            || typeof name!=="string" || typeof place!=="string" || (typeof invitedAt!=="string" && !(invitedAt instanceof Date))) throw new Error("Invalid roster row");
          return {id,leaseId,name,place,invitedAt:new Date(invitedAt).toISOString()};
        });
        const rows = validated.slice(0,INVITED_PAGE_SIZE);
        const last = rows.at(-1);
        return {state:"ready" as const,total:summary.total,waitingOlderThan3d:summary.waitingOlderThan3d,filteredCount:summary.filteredCount,q,rows,
          nextCursor:page.length>INVITED_PAGE_SIZE && last ? Buffer.from(JSON.stringify({v:1,org:admitted.orgId,q,name:last.name,id:last.id})).toString("base64url") : null};
      });
    },requireOrgScope(admitted),{isolation:"repeatable read",readOnly:true});
  } catch (error) {
    if (error instanceof FlowError && error.key==="errors.forbidden") return {state:"forbidden"};
    return {state:"unavailable"};
  }
}
