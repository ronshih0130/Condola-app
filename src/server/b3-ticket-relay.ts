import { guardEffectiveSession, withEffectiveReadAuthority, effectiveReadOptions } from "./b017-custom-role-governance";
import { staffRepairTurns, type StaffRepairTurns } from "./b3-repair-turns";
import type { RepairStatus } from "./b3-repair-turn-rules";
import { maybe, tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { joinEstimateAnswer, type EstimateAnswerRemoved } from "./join-card";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { managerApprovalView, type ManagerApprovalRow } from "./repair-approval";
import { isUuid } from "./repair-rules";
import { displaySampleName } from "./sandbox-data";
import type { Session } from "./types";
import { vendorLinkOn } from "./vendor-link-rules";
import { REPAIR_COST_BOOKED_SQL, REPAIR_HAS_EXPENSE_SQL, reportedCostStands } from "./vendor-repair-rules";
import { estimateRelay, maintenanceRelay, type Decision, type EstimateRelay, type MaintenanceRelay } from "../lib/b3-ticket-relay";

export type TicketRelay =
  | { state: "off" | "unavailable" | "forbidden" }
  | { state: "ready"; view: "estimate"; relay: EstimateRelay }
  | { state: "ready"; view: "maintenance"; relay: MaintenanceRelay };

type PublicFacts = { tenant: string | null; vendor: string | null };
type EstimateRead = PublicFacts & { status: RepairStatus; pendingCost: boolean; owner: string | null;
  currentJobId?: string | null; currentJobCreatedAt?: string | null; currentUnshared?: boolean; anyJob?: boolean; latestRevoked?: boolean; ownStaff?: boolean; jobReported?: boolean; jobConfirmed?: boolean;
  /** MGT-218-AC4: the cost that the current job reported is booked, by the button or by an approved draft. */ costBooked?: boolean };
type Deps = {
  turns?: (session: Session, options: { ticketId: string }) => Promise<StaffRepairTurns>;
  approvals?: (session: Session, input: { ticketId: string }) => Promise<ManagerApprovalRow[]>;
  publicFacts?: (session: Session, ticketId: string) => Promise<PublicFacts | null>;
  estimateFacts?: (session: Session, ticketId: string, decidedBy: string | null) => Promise<EstimateRead | null>;
  answerRemoved?: (session: Session, ticketId: string) => Promise<EstimateAnswerRemoved | null>;
};
const STATUSES: RepairStatus[] = ["open", "triaged", "assigned", "in_progress", "on_hold", "resolved", "closed", "cancelled"];
const DECISIONS: Decision[] = ["approved", "rejected", "more_information"];

/** Reporter and vendor names only: facts already on the ticket page for every tickets.update viewer. */
async function readPublicFacts(input: Session, ticketId: string): Promise<PublicFacts | null> {
  const session = await guardEffectiveSession(input, "tickets.update");
  assertPerm(session, "tickets.update");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "tickets.update", () =>
    maybe<PublicFacts>(client, `SELECT rc.display_name AS tenant, vc.display_name AS vendor
       FROM maintenance_tickets t
       LEFT JOIN contacts rc ON rc.org_id = t.org_id AND rc.id = t.reported_by_contact_id
       LEFT JOIN contacts vc ON vc.org_id = t.org_id AND vc.id = t.assigned_vendor_contact_id
      WHERE t.org_id = $1 AND t.id = $2`, [session.orgId, ticketId])),
  requireOrgScope(session), effectiveReadOptions(session));
}

/**
 * Estimate viewers only (never called for maintenance): ticket status, whether the current job's
 * reported cost is unconfirmed, the owner's display name (the decider when a decision exists,
 * otherwise the property's first current owner, the same choice submit_estimate designates), and
 * job facts for the batch 4 blocked and end states: the current job's creation time, and whether the
 * latest job (current or historical) was revoked, reported or confirmed. Never vendor secrets.
 */
async function readEstimateFacts(input: Session, ticketId: string, decidedBy: string | null): Promise<EstimateRead | null> {
  const session = await guardEffectiveSession(input, "tickets.update");
  assertPerm(session, "tickets.update");
  // Estimate facts are for native admin/manager only (the b013_manager_view ceiling), never maintenance.
  const native = session.customRole?.nativeRole ?? session.role;
  if (session.kind !== "staff" || !native || !["admin", "manager"].includes(native)) throw new FlowError("errors.forbidden");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "tickets.update", async () => {
    const row = await maybe<EstimateRead & { waiting: boolean; featureFlags: unknown; vendorLink: unknown; costReported: boolean; cost: string | null; reportedCost: string | null; hasExpense: boolean }>(client, `SELECT t.status::text AS status, vc.display_name AS vendor,
         rc.display_name AS tenant,
         j.id AS "currentJobId", to_jsonb(j.created_at) #>> '{}' AS "currentJobCreatedAt",
         coalesce(j.sharing_approved_at IS NULL AND j.expires_at > now(), false) AS waiting,
         (SELECT feature_flags FROM organizations WHERE id = t.org_id) AS "featureFlags",
         (SELECT value FROM platform_settings WHERE key = 'vendor_link') AS "vendorLink",
         lj.id IS NOT NULL AS "anyJob",
         coalesce(NOT lj.active OR lj.revoked_at IS NOT NULL, false) AS "latestRevoked",
         t.assigned_member_id IS NOT NULL AS "ownStaff",
         coalesce(lj.reported_at IS NOT NULL, false) AS "jobReported",
         coalesce(lj.confirmed_at IS NOT NULL, false) AS "jobConfirmed",
         coalesce(j.id IS NOT NULL AND j.reported_at IS NOT NULL AND j.confirmed_at IS NULL, false) AS "pendingCost",
         coalesce(j.reported_at IS NOT NULL, false) AS "costReported", t.final_cost_minor::text AS cost, j.reported_cost_minor::text AS "reportedCost",
         ${REPAIR_HAS_EXPENSE_SQL} AS "hasExpense",
         coalesce(j.reported_at IS NOT NULL, false) AND ${REPAIR_COST_BOOKED_SQL} AS "costBooked",
         CASE WHEN $3::uuid IS NOT NULL THEN
           (SELECT c.display_name FROM property_owners po
              JOIN contacts c ON c.org_id = po.org_id AND c.id = po.owner_contact_id
             WHERE po.org_id = t.org_id AND po.property_id = t.property_id AND c.is_owner AND c.user_id = $3::uuid
             ORDER BY po.id LIMIT 1)
         ELSE
           (SELECT c.display_name FROM property_owners po
              JOIN contacts c ON c.org_id = po.org_id AND c.id = po.owner_contact_id
              JOIN organizations o ON o.id = po.org_id
             WHERE po.org_id = t.org_id AND po.property_id = t.property_id AND c.is_owner AND c.archived_at IS NULL
               AND c.user_id IS NOT NULL AND po.effective_from <= (clock_timestamp() AT TIME ZONE o.timezone)::date
               AND (po.effective_to IS NULL OR po.effective_to > (clock_timestamp() AT TIME ZONE o.timezone)::date)
             ORDER BY po.id LIMIT 1)
         END AS owner
       FROM maintenance_tickets t
       LEFT JOIN contacts rc ON rc.org_id = t.org_id AND rc.id = t.reported_by_contact_id
       LEFT JOIN contacts vc ON vc.org_id = t.org_id AND vc.id = t.assigned_vendor_contact_id
       LEFT JOIN repair_vendor_jobs j ON j.org_id = t.org_id AND j.ticket_id = t.id AND j.active AND j.revoked_at IS NULL
       LEFT JOIN LATERAL (SELECT h.id, h.active, h.revoked_at, h.reported_at, h.confirmed_at
           FROM repair_vendor_jobs h WHERE h.org_id = t.org_id AND h.ticket_id = t.id
          ORDER BY h.created_at DESC, h.id DESC LIMIT 1) lj ON true
      WHERE t.org_id = $1 AND t.id = $2`, [session.orgId, ticketId, decidedBy]);
    if (!row) return null;
    const { waiting, featureFlags, vendorLink, costReported, cost, reportedCost, hasExpense, ...facts } = row;
    // On a closed repair 核對費用 waits until the cost is booked, also when it was booked and then voided.
    if (row.status === "closed") facts.pendingCost = costReported && reportedCostStands({ status: row.status, cost, hasExpense }, reportedCost) !== "done";
    else if (row.costBooked) facts.pendingCost = false;
    // Older links need no sharing step, as on 今天.
    return { ...facts, currentUnshared: waiting && vendorLinkOn(vendorLink, featureFlags, session.orgId) };
  }),
  requireOrgScope(session), effectiveReadOptions(session));
}

const clean = (value: string | null | undefined) => value?.trim() ? displaySampleName(value.trim()) : null;

/**
 * MGT-150 (TK-RELAY, TK-RELAY-MNT). Admission is the 3b staff snapshot (brandV3ReadForOrg, then
 * guardEffectiveSession + assertPerm('tickets.update'), then the gateway's own B-017/B-013 checks).
 * The maintenance branch reads only the gateway's status projection and public ticket names; it
 * never calls the approval view or the estimate facts read, so hidden state cannot reach it.
 */
export async function loadTicketRelay(session: Session, ticketId: string, deps: Deps = {}): Promise<TicketRelay> {
  if (!isUuid(ticketId)) return { state: "forbidden" };
  try {
    const turns = await (deps.turns ?? staffRepairTurns)(session, { ticketId });
    if (turns.state !== "ready") return { state: turns.state };
    const detail = turns.detail;
    // Unknown or cross-org ticket: no existence leak.
    if (!detail || String(detail.ticketId).toLowerCase() !== ticketId.toLowerCase()) return { state: "forbidden" };
    if (turns.projection === "maintenance") {
      if (!("status" in detail) || !STATUSES.includes(detail.status as RepairStatus)) return { state: "unavailable" };
      const facts = await (deps.publicFacts ?? readPublicFacts)(session, ticketId);
      if (!facts) return { state: "forbidden" };
      return { state: "ready", view: "maintenance", relay: maintenanceRelay({ status: detail.status as RepairStatus,
        names: { tenant: clean(facts.tenant), vendor: clean(facts.vendor) } }) };
    }
    if (!("rule" in detail)) return { state: "unavailable" };
    const rows = await (deps.approvals ?? managerApprovalView)(session, { ticketId });
    const head = rows.filter(r => r.is_current);
    if (head.length > 1) return { state: "unavailable" };
    const current = head[0] ?? null;
    if (current && current.decision !== null && !DECISIONS.includes(current.decision as Decision)) return { state: "unavailable" };
    const facts = await (deps.estimateFacts ?? readEstimateFacts)(session, ticketId,
      current?.decision && current.decided_by && isUuid(current.decided_by) ? current.decided_by : null);
    if (!facts) return { state: "forbidden" };
    // PLT-77: a cancelled join takes the account off the contact, but the answer keeps the name it was given under.
    const removed = current?.decision && !facts.owner
      ? await (deps.answerRemoved ?? joinEstimateAnswer)(session, ticketId) : null;
    if (!STATUSES.includes(facts.status)) return { state: "unavailable" };
    // Re-dispatch can commit between the staff snapshot and this name lookup.
    if (detail.jobDeclined && (!detail.declinedJobId || detail.declinedJobId !== facts.currentJobId))
      return { state: "unavailable" };
    return { state: "ready", view: "estimate", relay: estimateRelay({
      turn: { rule: detail.rule, holder: detail.holder, step: detail.step, sinceExact: detail.sinceExact,
        viewerCanAct: detail.viewerCanAct, jobDeclined: detail.jobDeclined },
      status: facts.status,
      current: current ? { requiresOwner: current.requires_owner_decision === true, decision: (current.decision as Decision | null) ?? null,
        emergency: current.emergency_category !== null && current.emergency_category !== undefined,
        eventKind: current.appointment_event_kind ?? null, eventAt: current.appointment_occurred_at ?? null } : null,
      pendingCost: facts.pendingCost === true, costBooked: facts.costBooked === true,
      jobs: { currentCreatedAt: facts.currentJobCreatedAt ?? null, currentUnshared: facts.currentUnshared === true, any: facts.anyJob === true, latestRevoked: facts.latestRevoked === true, ...(typeof facts.ownStaff === "boolean" ? { ownStaff: facts.ownStaff } : {}),
        reported: facts.jobReported === true, confirmed: facts.jobConfirmed === true },
      names: { tenant: clean(facts.tenant), vendor: clean(facts.vendor), owner: clean(facts.owner ?? removed?.name) },
    }) };
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b3_ticket_relay", error);
    return { state: "unavailable" };
  }
}
