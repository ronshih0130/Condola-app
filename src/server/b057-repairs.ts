import { managerApprovalList, repairApprovalPanelPolicy, type ManagerApprovalRow } from "./repair-approval";
import type { Client } from "pg";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { maintUnitAssignEnabledForOrg } from "./b059-maint-unit-assign";
import { maybe, svc, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { staffRepairDeclines } from "./b3-repair-turns";
import { dispatchableTicket } from "./vendor-repair-rules";
import { assertPerm, canTicketPhotos } from "./perms";
import { admitTicketArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { isUuid } from "./repair-rules";
import { lockRepairAssignment } from "./b073-offboarding";
import { checkProgress, dispatchable, isTicketStatus, progressOptions, progressValue, repairBucket,
  type ProgressFacts, type ProgressTarget, type RepairBucket, type TicketStatus } from "./b057-repair-rules";
import type { Session } from "./types";

/**
 * B-057 S2 (MGT-116-AC1…AC8, MGT-112-AC1…AC8; Round 10 batch 4 Q58–Q60, Q62; design note D4/D6/D7 = A).
 * Readers: the slim 3.0 維修 list and the 派工 / 維修進度 drawers. One RLS transaction each (authenticated), so the
 * B-059 RESTRICTIVE policy b059_maint_unit_scope still narrows maintenance callers. P-ACC is 403 (Round 10 Q17):
 * the admission asserts tickets.update (admin, manager, maintenance). For managers only, M2 checks
 * the current jobs on RLS-visible tickets for actionable declines in its own lock-compatible snapshot.
 * Writer: opsRepairWrite, the drawer path only (D4 = A). It locks the ticket row, re-reads the facts and applies the
 * guard (b057-repair-rules checkProgress) inside the same transaction, then writes the status / internal handler and
 * the comments. The legacy updateTicket and its callers are untouched. The database guards stay in force
 * (b026_work_guard estimate approval, b097_supersede_completion). 0 outbound: nothing here sends or queues anything.
 */

export type OwnerApprovalState = "pending" | "approved" | "rejected" | "more_information";
export type RepairRow = {
  id: string; number: string; title: string; place: string; status: TicketStatus; bucket: RepairBucket; handler: string | null;
  reportedDate?: string | null; today?: string; waitingDays?: number | null;
  jobDeclined?: true;
  ownerApproval?: OwnerApprovalState | null;
};
export type RepairListInput = { filter?: string };
export type RepairListResult = { state: "unavailable" } | {
  state: "ready"; filter: "default" | "cancelled" | "dispatch" | "progress"; open: number; cancelled: number; rows: RepairRow[]; wideRows?: RepairRow[];
  /** MGT-116-AC4: shown to maintenance only while maint_unit_assign is ON, so the line is never false. */
  notice: boolean; canDispatch: boolean; canCreate: boolean; wideReady?: boolean; filterCounts?: { all: number; dispatch: number; progress: number; cancelled: number };
};
export type RepairMember = { id: string; name: string };
export type RepairPanel = { state: "unavailable" | "not_found" | "forbidden" } | {
  state: "ready"; kind: "dispatch" | "progress"; ticket: { id: string; number: string; title: string; place: string; status: TicketStatus };
  handler: string | null; value: ProgressTarget | null; options: ProgressTarget[]; canReassign: boolean;
  jobDeclined?: true;
  memberId: string | null; members: RepairMember[]; dispatchable: boolean;
};
type Deps = { declines?: typeof staffRepairDeclines; approvalPolicy?: typeof repairApprovalPanelPolicy; approvals?: typeof managerApprovalList; transaction?: typeof tx; maintNotice?: (orgId: string) => Promise<boolean>; estimate?: (session: Session, ticketId: string) => Promise<boolean> };

export const REPAIR_NOTE_MAX = 1000;

/** $1 org. The legacy listTickets population (every ticket of the organisation, newest first) plus the handler. */
export const REPAIR_LIST_SQL = `SELECT t.id::text, t.ticket_number::text AS number, t.title, t.status::text AS status,
 (t.created_at AT TIME ZONE p.timezone)::date::text AS "reportedDate",
 (current_timestamp AT TIME ZONE p.timezone)::date::text AS today,
 CASE WHEN t.status IN ('closed','cancelled','resolved') THEN NULL
 ELSE greatest((current_timestamp AT TIME ZONE p.timezone)::date - (t.created_at AT TIME ZONE p.timezone)::date, 0) END AS "waitingDays",
 p.name || coalesce(' ' || r.label, '') AS place,
 j.id AS "jobId", coalesce(nullif(btrim(pr.display_name), ''), CASE WHEN j.id IS NOT NULL THEN vc.display_name END) AS handler
 FROM maintenance_tickets t
 JOIN properties p ON p.id = t.property_id
 LEFT JOIN rooms r ON r.id = t.room_id
 LEFT JOIN org_members m ON m.id = t.assigned_member_id AND m.org_id = t.org_id
 LEFT JOIN profiles pr ON pr.id = m.user_id
 LEFT JOIN contacts vc ON vc.org_id = t.org_id AND vc.id = t.assigned_vendor_contact_id
 LEFT JOIN LATERAL (SELECT x.id FROM repair_vendor_jobs x
   WHERE x.ticket_id = t.id AND x.org_id = t.org_id AND x.active AND x.revoked_at IS NULL
   ORDER BY x.created_at DESC LIMIT 1) j ON true
 WHERE t.org_id = $1
 ORDER BY t.created_at DESC, t.id`;

/** $1 org, $2 ticket. The drawer's facts (no lock; the writer re-reads them under the row lock). */
export const REPAIR_TICKET_SQL = `SELECT t.id::text, t.ticket_number::text AS number, t.title, t.status::text AS status,
 p.name || coalesce(' ' || r.label, '') AS place, t.assigned_member_id::text AS "memberId",
 j.id AS "jobId", coalesce(nullif(btrim(pr.display_name), ''), CASE WHEN j.id IS NOT NULL THEN vc.display_name END) AS handler,
 j.id IS NOT NULL AS "vendorJob"
 FROM maintenance_tickets t
 JOIN properties p ON p.id = t.property_id
 LEFT JOIN rooms r ON r.id = t.room_id
 LEFT JOIN org_members m ON m.id = t.assigned_member_id AND m.org_id = t.org_id
 LEFT JOIN profiles pr ON pr.id = m.user_id
 LEFT JOIN contacts vc ON vc.org_id = t.org_id AND vc.id = t.assigned_vendor_contact_id
 LEFT JOIN LATERAL (SELECT x.id FROM repair_vendor_jobs x
   WHERE x.ticket_id = t.id AND x.org_id = t.org_id AND x.active AND x.revoked_at IS NULL
   ORDER BY x.created_at DESC LIMIT 1) j ON true
 WHERE t.org_id = $1 AND t.id = $2`;

/** $1 org. Active maintenance members: the 內部維修 choices of 「指定處理」. */
export const REPAIR_MEMBERS_SQL = `SELECT m.id::text, coalesce(nullif(btrim(pr.display_name), ''), pr.email::text, '') AS name
 FROM org_members m LEFT JOIN profiles pr ON pr.id = m.user_id
 WHERE m.org_id = $1 AND m.status = 'active' AND m.role = 'maintenance'
 ORDER BY name, m.id`;

const READ = { isolation: "repeatable read" as const, readOnly: true };

/** G5 (Codex S2 r1): the existing service-only B-013 helpers, after the caller's admission. A current estimate version
 * that b013_dispatch_allowed refuses means 處理中 / 已完成 would hit b026_work_guard, so they are not offered or written.
 * No estimate version: not pending. Read only; nothing is written. */
export async function estimatePending(session: Session, ticketId: string): Promise<boolean> {
  const admitted = await guardEffectiveSession(session, "tickets.update");
  assertPerm(admitted, "tickets.update");
  if (!isUuid(ticketId)) return false;
  return svc(admitted.userId, async client => {
    const head = (await client.query<{ head: string | null }>("SELECT app.b104_current_repair_version($1::uuid,$2::uuid)::text AS head",
      [admitted.orgId, ticketId])).rows[0]?.head ?? null;
    if (!head) return false;
    return (await client.query<{ ok: boolean }>("SELECT app.b013_dispatch_allowed($1::uuid,$2::uuid) AS ok", [admitted.orgId, head])).rows[0]?.ok !== true;
  }, { readOnly: true });
}
const nativeRole = (s: Session) => s.customRole?.nativeRole ?? s.role;
const manages = (s: Session) => ["admin", "manager"].includes(nativeRole(s) ?? "");

async function admit(session: Session): Promise<Session> {
  const admitted = await guardEffectiveSession(session, "tickets.update");
  assertPerm(admitted, "tickets.update");
  if (admitted.kind !== "staff" || admitted.needsSandbox || !["admin", "manager", "maintenance"].includes(nativeRole(admitted) ?? ""))
    throw new FlowError("errors.forbidden");
  return admitted;
}

/** The decline marker is an addition to the list. A lock race, timeout or failed flag read must never hide the
 * repairs themselves: log it and show the rows as they were. The writer guards do not depend on this read. */
async function readDeclines(session: Session, ticketIds: string[], deps: Deps): Promise<Map<string, string> | null> {
  try {
    return await (deps.declines ?? staffRepairDeclines)(session, ticketIds);
  } catch (error) {
    logServerError("b057_repair_declines", error);
    return null;
  }
}

export async function brandRepairList(session: Session, input: RepairListInput = {}, deps: Deps = {}): Promise<RepairListResult> {
  const admitted = await admit(session);
  try {
    const filter = input.filter === "cancelled" || input.filter === "dispatch" || input.filter === "progress" ? input.filter : "default";
    const rows = await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "tickets.update", async () =>
        (await client.query<Omit<RepairRow, "bucket"> & { jobId: string | null }>(REPAIR_LIST_SQL, [admitted.orgId])).rows);
    }, requireOrgScope(admitted), READ);
    const candidates = manages(admitted) ? rows.filter(r => r.jobId && dispatchableTicket(r.status)) : [];
    const declined = candidates.length ? await readDeclines(admitted, candidates.map(r => r.id), deps) : null;
    const all = rows.filter(row => isTicketStatus(row.status)).map((row): RepairRow => {
      const redispatch = row.jobId && declined?.get(row.id) === row.jobId;
      return {
        id: row.id, number: row.number, title: row.title, place: row.place, status: row.status,
        reportedDate: row.reportedDate, today: row.today, waitingDays: row.waitingDays,
        handler: redispatch ? null : row.handler, bucket: redispatch ? "dispatch" : repairBucket(row.status),
        ...(redispatch ? { jobDeclined: true } : {}),
      };
    });
    const filteredRows = all.filter(row => filter === "default" ? row.bucket !== "cancelled" : row.bucket === filter);
    // MGT-166-AC5: maintenance never reads owner/estimate state, including custom native roles.
    if (admitted.locale === "zh-TW" && manages(admitted) && filteredRows.length) {
      try {
        const policy = await (deps.approvalPolicy ?? repairApprovalPanelPolicy)(admitted.orgId);
        if (policy.approvals) {
          const approvals = await (deps.approvals ?? managerApprovalList)(admitted, { ticketIds: filteredRows.map(row => row.id) });
          const byTicket = new Map<string, typeof approvals>();
          for (const approval of approvals) {
            const group = byTicket.get(approval.ticket_id);
            if (group) group.push(approval);
            else byTicket.set(approval.ticket_id, [approval]);
          }
          for (const row of filteredRows) row.ownerApproval = ownerApprovalState(byTicket.get(row.id) ?? []);
        }
      } catch { for (const row of filteredRows) row.ownerApproval = null; /* No approved failure copy. */ }
    }
    const notice = nativeRole(admitted) === "maintenance" && await (deps.maintNotice ?? maintUnitAssignEnabledForOrg)(admitted.orgId);
    return {
      state: "ready", filter,
      open: all.filter(row => row.status !== "closed" && row.status !== "cancelled").length,
      cancelled: all.filter(row => row.bucket === "cancelled").length,
      rows: all.filter(row => filter === "cancelled" ? row.bucket === "cancelled" : row.bucket !== "cancelled"),
      wideRows: filteredRows,
      filterCounts: { all: all.filter(row => row.bucket !== "cancelled").length, dispatch: all.filter(row => row.bucket === "dispatch").length,
        progress: all.filter(row => row.bucket === "progress").length, cancelled: all.filter(row => row.bucket === "cancelled").length },
      wideReady: true, notice, canDispatch: manages(admitted), canCreate: true,
    };
  } catch (error) {
    logServerError("b057_repair_list", error);
    return { state: "unavailable" };
  }
}

type TicketFacts = { jobId: string | null; id: string; number: string; title: string; place: string; status: string; memberId: string | null; handler: string | null; vendorJob: boolean };

/** Throws errors.forbidden for a role without tickets.update (P-ACC); callers render that as the drawer's 403. */
export async function brandRepairPanel(session: Session, ticketId: string, kind: "dispatch" | "progress", deps: Deps = {}): Promise<RepairPanel> {
  const admitted = await admit(session);
  if (kind === "dispatch" && !manages(admitted)) return { state: "forbidden" };
  if (!isUuid(ticketId)) return { state: "not_found" };
  try {
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "tickets.update", async () => {
        const t = (await client.query<TicketFacts>(REPAIR_TICKET_SQL, [admitted.orgId, ticketId])).rows[0];
        if (!t || !isTicketStatus(t.status)) return { state: "not_found" as const };
        // A bookmarked progress drawer can outlive the vendor's decision. Never offer
        // internal assignment while the declined job is still active (writer guard G4).
        if (manages(admitted) && t.jobId && dispatchableTicket(t.status) &&
            (await readDeclines(admitted, [t.id], deps))?.get(t.id) === t.jobId) {
          return {
            state: "ready" as const, kind: "dispatch" as const, ticket: { id: t.id, number: t.number, title: t.title, place: t.place, status: t.status },
            jobDeclined: true as const, handler: null, value: null, options: [], canReassign: false,
            memberId: null, members: [], dispatchable: canTicketPhotos(admitted),
          };
        }
        const facts: ProgressFacts = { status: t.status, hasAssignee: t.memberId !== null, vendorJob: t.vendorJob === true,
          estimatePending: await (deps.estimate ?? estimatePending)(admitted, t.id) };
        const canReassign = kind === "progress" && manages(admitted) && progressOptions(facts).length > 0 && !facts.vendorJob;
        const members = manages(admitted) ? (await client.query<RepairMember>(REPAIR_MEMBERS_SQL, [admitted.orgId])).rows : [];
        return {
          state: "ready" as const, kind, ticket: { id: t.id, number: t.number, title: t.title, place: t.place, status: t.status },
          handler: t.handler, value: progressValue(t.status), options: progressOptions(facts), canReassign,
          memberId: t.memberId, members, dispatchable: dispatchable(t.status) && !facts.vendorJob && t.memberId === null,
        };
      });
    }, requireOrgScope(admitted), READ);
  } catch (error) {
    logServerError("b057_repair_panel", error);
    return { state: "unavailable" };
  }
}

export type RepairWrite = { mode: "dispatch" | "progress"; target: unknown; memberId?: string; note?: string };

/** Lock the ticket, re-read the facts, apply the guard, write. Throws FlowError (forbidden / notFound / required). */
export async function opsRepairWrite(session: Session, ticketId: string, input: RepairWrite, deps: Deps = {}) {
  const admitted = await admit(session);
  const memberId = (input.memberId ?? "").trim();
  const note = (input.note ?? "").trim();
  if (!isUuid(ticketId)) throw new FlowError("errors.notFound");
  if (memberId && !isUuid(memberId)) throw new FlowError("errors.required");
  if ([...note].length > REPAIR_NOTE_MAX) throw new FlowError("errors.required");
  // G6: dispatch and reassignment are admin / manager only (fix-dispatch; R10-PROGRESS-REASSIGN).
  if ((input.mode === "dispatch" || memberId) && !manages(admitted)) throw new FlowError("errors.forbidden");
  if (input.mode === "dispatch" && (!memberId || input.target !== "assigned")) throw new FlowError("errors.required");
  // G5 snapshot before the row lock; b026_work_guard remains the in-transaction backstop.
  const pending = await (deps.estimate ?? estimatePending)(admitted, ticketId);
  await (deps.transaction ?? tx)(admitted.userId, async client => withEffectiveAuthority(client, admitted, "tickets.update", async () => {
    await assertCustomAuthorityOn(client, admitted, "tickets.update");
    if (memberId) await lockRepairAssignment(client, admitted.orgId, memberId);
    const visible = await maybe<{ id: string }>(client, `SELECT id::text FROM maintenance_tickets WHERE id=$1 AND org_id=$2`, [ticketId, admitted.orgId]);
    if (!visible) throw new FlowError("errors.notFound");
    await admitTicketArchiveAncestry(client, admitted.orgId, ticketId);
    await assertCurrentArchiveCaller(client, admitted);
    const current = await maybe<{ status: string; memberId: string | null }>(client,
      `SELECT status::text, assigned_member_id::text AS "memberId" FROM maintenance_tickets WHERE id=$1 AND org_id=$2 FOR UPDATE`, [ticketId, admitted.orgId]);
    if (!current || !isTicketStatus(current.status)) throw new FlowError("errors.notFound");
    const vendorJob = (await maybe<{ on: boolean }>(client, `SELECT EXISTS (SELECT 1 FROM repair_vendor_jobs x
      WHERE x.ticket_id=$1 AND x.org_id=$2 AND x.active AND x.revoked_at IS NULL) AS on`, [ticketId, admitted.orgId]))?.on === true;
    if (input.mode === "dispatch" && (!dispatchable(current.status) || vendorJob || current.memberId !== null)) throw new FlowError("errors.forbidden");
    if (memberId && vendorJob) throw new FlowError("errors.forbidden");
    if (memberId) {
      const member = await maybe<{ id: string }>(client, `SELECT id::text FROM org_members WHERE org_id=$1 AND id=$2 AND status='active' AND role='maintenance'`,
        [admitted.orgId, memberId]);
      if (!member) throw new FlowError("errors.notFound");
    }
    const reassign = memberId !== "" && memberId !== current.memberId;
    const decision = checkProgress({ status: current.status, hasAssignee: current.memberId !== null || memberId !== "", vendorJob, estimatePending: pending }, input.target);
    if (!decision.ok) throw new FlowError("errors.forbidden");
    if (decision.write || reassign) await writeTicket(client, admitted.orgId, ticketId, decision.write, reassign ? memberId : null);
    if (decision.write) await client.query(`INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, body, status_from, status_to)
      VALUES ($1,$2,$3,NULL,$4::ticket_status,$5::ticket_status)`, [admitted.orgId, ticketId, admitted.userId, current.status, decision.write]);
    // D7 = A: the drawer's 備註 is internal (hidden from the tenant and owner portals).
    if (note) await insertInternalNote(client, admitted.orgId, ticketId, admitted.userId, note);
    await assertCurrentArchiveCaller(client, admitted);
  }), requireOrgScope(admitted));
}

/** Same column effects as updateTicket (domain.ts) for the statuses this path can write. */
async function writeTicket(client: Client, orgId: string, ticketId: string, status: TicketStatus | null, memberId: string | null) {
  await client.query(`UPDATE maintenance_tickets
      SET status = coalesce($2::ticket_status, status),
          assigned_member_id = coalesce($3::uuid, assigned_member_id),
          resolved_at = CASE WHEN $2::ticket_status IN ('resolved','closed') THEN coalesce(resolved_at, now()) ELSE resolved_at END,
          closed_at = CASE WHEN $2::ticket_status = 'closed' THEN coalesce(closed_at, now()) ELSE closed_at END,
          completed_on = CASE WHEN $2::ticket_status IN ('resolved','closed') THEN coalesce(completed_on, (timezone('Asia/Taipei', now()))::date) ELSE completed_on END
    WHERE id = $1 AND org_id = $4`, [ticketId, status, memberId, orgId]);
}

export async function insertInternalNote(client: Pick<Client, "query">, orgId: string, ticketId: string, userId: string, note: string) {
  await client.query(`INSERT INTO ticket_comments (org_id, ticket_id, author_user_id, body, is_internal) VALUES ($1,$2,$3,$4,true)`,
    [orgId, ticketId, userId, note]);
}

/** The vendor path's 備註 after the existing dispatchVendor succeeded (its own transaction; D7 internal). */
export async function opsInternalNote(session: Session, ticketId: string, note: string, deps: Deps = {}) {
  const text = note.trim();
  if (!text) return;
  const admitted = await admit(session);
  if (!manages(admitted) || !isUuid(ticketId) || [...text].length > REPAIR_NOTE_MAX) throw new FlowError("errors.forbidden");
  await (deps.transaction ?? tx)(admitted.userId, async client => withEffectiveAuthority(client, admitted, "tickets.update", async () => {
    await assertCustomAuthorityOn(client, admitted, "tickets.update");
    const visible = await maybe<{ id: string }>(client, `SELECT id::text FROM maintenance_tickets WHERE id=$1 AND org_id=$2`, [ticketId, admitted.orgId]);
    if (!visible) throw new FlowError("errors.notFound");
    // 1124b #305: the same archive admission as opsRepairWrite, before the note is written.
    await admitTicketArchiveAncestry(client, admitted.orgId, ticketId);
    await insertInternalNote(client, admitted.orgId, ticketId, admitted.userId, text);
    await assertCurrentArchiveCaller(client, admitted);
  }), requireOrgScope(admitted));
}

export const canManageRepairs = (session: Session) => manages(session);

/** MGT-166-AC4: only the current, threshold-qualified estimate controls this plain-text column. */
export function ownerApprovalState(rows: Pick<ManagerApprovalRow, "is_current" | "requires_owner_decision" | "decision">[]): OwnerApprovalState | null {
  const current = rows.filter(row => row.is_current);
  if (current.length !== 1 || !current[0].requires_owner_decision) return null;
  const decision = current[0].decision;
  return decision === null ? "pending" : decision === "approved" || decision === "rejected" || decision === "more_information" ? decision : null;
}
