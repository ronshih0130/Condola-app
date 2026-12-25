import { customAuthorityAllowsOn, guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { TENANTS_ADMISSION_SQL } from "./b3-tenants";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import { directoryContactEditView, editDirectoryContact } from "./tenant-directory-edit";
import type { Session } from "./types";

/**
 * B-057 S3: R3-PANEL lease drawer and 待補資料 (MGT-113-AC1…AC7, MGT-112-AC3; Round 10 Q15/Q17/Q61, design note §5).
 * 待補資料 counts exactly one existing, non-hard-gate field: 租客 Email (public.contacts.email of every TENANT party,
 * lease_parties.role primary or co_tenant — never an occupant or guarantor, Codex S3 r1 — of an active or
 * pending_signature lease, NULL or blank). Never the phone, the ID number, an address, 緊急聯絡人 or
 * any create / send-sign gate item. Reads are projections of existing tables (no new SQL object). The only write is the
 * existing B-015 contact gateway (app.b015_edit_contact via editDirectoryContact): admin / manager, tenants.contact and
 * tenant_directory_edit ON; the name and phone are passed back exactly as stored, so only the email can change.
 * P-ACC reads read only (Round 10 Q17) and never receives a contact value. 0 outbound.
 */

export const GAP_STATUSES = ["active", "pending_signature"] as const;
/** $1 org. A lease counts when it is in the R3-LIST population (primary tenant), active or pending, with a tenant
 * party whose email is missing. */
const GAP_EXISTS = `l.status IN ('active','pending_signature') AND EXISTS (SELECT 1 FROM lease_parties gp
   JOIN contacts gc ON gc.id = gp.contact_id AND gc.org_id = gp.org_id
   WHERE gp.lease_id = l.id AND gp.org_id = l.org_id AND gp.role IN ('primary','co_tenant')
     AND nullif(btrim(coalesce(gc.email::text, '')), '') IS NULL)`;
export const LEASE_GAP_COUNT_SQL = `SELECT count(*)::int AS k FROM leases l
 WHERE l.org_id = $1 AND EXISTS (SELECT 1 FROM lease_parties lp WHERE lp.lease_id = l.id AND lp.org_id = l.org_id AND lp.role = 'primary')
   AND ${GAP_EXISTS}`;
/** $1 org, $2 lease ids (the listed page). */
export const LEASE_GAP_IDS_SQL = `SELECT l.id::text FROM leases l WHERE l.org_id = $1 AND l.id = ANY($2::uuid[]) AND ${GAP_EXISTS}`;
/** $1 org, $2 lease ids. */
export const LEASE_PANEL_SQL = `SELECT l.id::text, l.status::text AS status, l.start_date::text AS "startDate", l.end_date::text AS "endDate",
 p.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place
 FROM leases l JOIN properties p ON p.id = l.property_id AND p.org_id = l.org_id
 JOIN units u ON u.id = l.unit_id AND u.org_id = l.org_id
 LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = l.org_id
 WHERE l.org_id = $1 AND l.id = ANY($2::uuid[])`;
/** $1 org, $2 lease ids. Tenant parties of each lease, primary first; only whether the email is missing, never its value.
 * "OFFSET 0" looks each person up once per lease party; without it PostgreSQL may go through all contacts of the company first. */
export const LEASE_PARTIES_SQL = `SELECT lp.lease_id::text AS "leaseId", c.id::text AS "contactId", c.display_name AS name, lp.role::text AS role, c."missingEmail"
 FROM lease_parties lp CROSS JOIN LATERAL (SELECT c.id, c.display_name, nullif(btrim(coalesce(c.email::text, '')), '') IS NULL AS "missingEmail"
   FROM contacts c WHERE c.id = lp.contact_id AND c.org_id = lp.org_id OFFSET 0) c
 WHERE lp.org_id = $1 AND lp.lease_id = ANY($2::uuid[]) AND lp.role IN ('primary','co_tenant')
 ORDER BY CASE lp.role WHEN 'primary' THEN 0 ELSE 1 END, lp.created_at, c.id`;

export type LeaseGaps = { k: number; ids: string[] };
export type LeaseParty = { contactId: string; name: string; primary: boolean; missingEmail: boolean };
export type LeasePanel = { state: "unavailable" | "not_found" | "forbidden" } | {
  state: "ready"; id: string; tenant: string; startDate: string; endDate: string | null; place: string;
  parties: LeaseParty[]; counted: boolean; gaps: LeaseParty[]; canFill: boolean;
};
type Deps = { transaction?: typeof tx };
const READ = { isolation: "repeatable read" as const, readOnly: true };
const native = (s: Session) => s.customRole?.nativeRole ?? s.role;

async function admit(session: Session) {
  const admitted = await guardEffectiveSession(session, "props.view");
  assertPerm(admitted, "props.view");
  if (admitted.kind !== "staff" || admitted.needsSandbox || !["admin", "manager", "accountant"].includes(native(admitted) ?? ""))
    throw new FlowError("errors.forbidden");
  return admitted;
}

/** The R3-LIST lead's k and which listed leases show 待補資料 / 補資料. */
export async function brandLeaseGaps(session: Session, leaseIds: string[], deps: Deps = {}): Promise<LeaseGaps | null> {
  const admitted = await admit(session);
  const ids = leaseIds.filter(isUuid).slice(0, 100);
  try {
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "props.view", async () => {
        const context = (await client.query<{ role: string }>(TENANTS_ADMISSION_SQL,
          [admitted.orgId, admitted.sessionId, admitted.userId, admitted.environment, admitted.liveOrgId])).rows[0];
        if (!context) throw new FlowError("errors.forbidden");
        const k = (await client.query<{ k: number }>(LEASE_GAP_COUNT_SQL, [admitted.orgId])).rows[0]?.k ?? 0;
        const found = ids.length ? (await client.query<{ id: string }>(LEASE_GAP_IDS_SQL, [admitted.orgId, ids])).rows.map(r => r.id) : [];
        return { k, ids: found };
      });
    }, requireOrgScope(admitted), READ);
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") throw error;
    logServerError("b3_lease_gaps", error);
    return null;
  }
}

/** Throws errors.forbidden for P-MNT or a portal session; callers render it as the drawer's 403. */
export async function brandLeasePanel(session: Session, leaseId: string, deps: Deps = {}): Promise<LeasePanel> {
  const panels = await brandLeasePanels(session, [leaseId], deps);
  return panels.get(leaseId)!;
}
/** The same for every lease asked for, on one connection and with the same number of statements for one lease or thirty.
 * A lease that can't be read here is "not_found" on its own; a failed read is "unavailable" for all of them. */
export async function brandLeasePanels(session: Session, leaseIds: string[], deps: Deps = {}): Promise<Map<string, LeasePanel>> {
  const admitted = await admit(session);
  const ids = leaseIds.filter(isUuid), all = (state: "forbidden" | "unavailable") =>
    new Map(leaseIds.map((id): [string, LeasePanel] => [id, { state: isUuid(id) ? state : "not_found" }]));
  if (!ids.length) return all("unavailable");
  try {
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "props.view", async () => {
        const context = (await client.query<{ role: string; directory: boolean }>(TENANTS_ADMISSION_SQL,
          [admitted.orgId, admitted.sessionId, admitted.userId, admitted.environment, admitted.liveOrgId])).rows[0];
        if (!context) return all("forbidden");
        const leases = (await client.query<{ id: string; status: string; startDate: string; endDate: string | null; place: string }>(LEASE_PANEL_SQL, [admitted.orgId, ids])).rows;
        const people = leases.length ? (await client.query<{ leaseId: string; contactId: string; name: string; role: string; missingEmail: boolean }>(LEASE_PARTIES_SQL, [admitted.orgId, ids])).rows : [];
        const manages = ["admin", "manager"].includes(context.role);
        let mayFill: boolean | undefined;
        const panels = new Map<string, LeasePanel>();
        for (const leaseId of leaseIds) {
          // The address may carry the id in capitals.
          const lease = leases.find(l => l.id === leaseId.toLowerCase());
          if (!lease) { panels.set(leaseId, { state: "not_found" }); continue; }
          const parties = people.filter(r => r.leaseId === lease.id).map(r => ({ contactId: r.contactId, name: r.name, primary: r.role === "primary", missingEmail: r.missingEmail === true }));
          const counted = (GAP_STATUSES as readonly string[]).includes(lease.status);
          const gaps = counted ? parties.filter(p => p.missingEmail) : [];
          const canFill = manages && gaps.length > 0 && context.directory === true && (mayFill ??= await customAuthorityAllowsOn(client, admitted, "tenants.contact")
            && await customAuthorityAllowsOn(client, admitted, "leases.edit"));
          panels.set(leaseId, { state: "ready", id: lease.id, tenant: parties[0]?.name ?? "", startDate: lease.startDate, endDate: lease.endDate,
            place: lease.place, parties, counted, gaps, canFill });
        }
        return panels;
      });
    }, requireOrgScope(admitted), READ);
  } catch (error) {
    logServerError("b3_lease_panel", error);
    return all("unavailable");
  }
}

export type LeaseGapSave = { ok: true } | { ok: false; reason: "failed" | "exists" | "invalid" | "busy" | "forbidden" };

/** 補這筆資料: only the email of a tenant party of this lease that is still missing it. requestId is the client's. */
export async function saveLeaseGapEmail(session: Session, input: { leaseId: string; contactId: string; email: string; requestId: string }): Promise<LeaseGapSave> {
  const admitted = await guardEffectiveSession(session, "leases.edit");
  assertPerm(admitted, "leases.edit");
  const panel = await brandLeasePanel(admitted, input.leaseId);
  if (panel.state !== "ready" || !panel.canFill) return { ok: false, reason: "forbidden" };
  const gap = panel.gaps.find(p => p.contactId === input.contactId);
  if (!gap || !isUuid(input.requestId)) return { ok: false, reason: "forbidden" };
  const email = input.email.trim();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, reason: "invalid" };
  const view = await directoryContactEditView(admitted, input.contactId);
  if (view.state !== "enabled") return { ok: false, reason: view.state === "busy" ? "busy" : "failed" };
  if (view.email && view.email.trim()) return { ok: true }; // filled meanwhile; nothing to write
  const result = await editDirectoryContact(admitted, { requestId: input.requestId, contactId: input.contactId, expected: view.expected,
    name: view.name, email, phone: view.phone ?? "" });
  if (result.status === "recorded" && (result.outcome === "changed" || result.outcome === "no_change")) return { ok: true };
  if (result.status === "recorded" && result.outcome === "rejected_email_exists") return { ok: false, reason: "exists" };
  if (result.status === "recorded" && result.outcome === "rejected_invalid") return { ok: false, reason: "invalid" };
  if (result.status === "busy") return { ok: false, reason: "busy" };
  return { ok: false, reason: "failed" };
}
