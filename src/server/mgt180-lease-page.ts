import { guardEffectiveSession, withEffectiveReadAuthority, customAuthorityAllowsOn } from "./b017-custom-role-governance";
import { B124_LEASE_MONTHS_SQL, LEASE_MONTHS_SQL, leaseMonthEnd, moneyMonthStatus, type MoneyMonthBill } from "./b3-money-month";
import { OVERVIEW_ADMISSION_SQL } from "./b3-tenant-one";
import { leaseEndReadForOrg } from "./b124-lease-end";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { coTenantStateOn, type CoTenantState } from "./cotenants";
import { cancellationOn, cancelOfferOn, type CancelBlocked, type Cancellation, type CancelOffer } from "./mgt190";
import { leaseTermsFactsOn } from "./lease-terms";
import { leaseMoveOutOn, type LeaseMoveOut } from "./move-out-date";
import { importedLeaseFormOn } from "./imported-lease-terms";
import type { ImportedLeaseForm } from "../lib/imported-lease-terms";
import { leaseTermsEditable } from "./lease-rules";
import { assertPerm, can } from "./perms";
import { isUuid } from "./repair-rules";
import type { OrgRole, Session } from "./types";

/**
 * MGT-180 (Round 50, Ron 12/15): the Brand 3.0 lease page readers. Read only; nothing here writes or sends (AC6).
 *  - Admission (AC5): the effective session (B-017 guard; custom roles revalidated live), props.view, then the LIVE
 *    membership role from the same admission SQL as the tenant page. A snapshot whose role no longer matches is
 *    refused, so the page never acts on a stale role. P-MNT (no props.view) and other companies are forbidden.
 *  - Privacy (PLT-60-AC14): every query names this lease_id. Tenants are this lease's own primary and co-tenant
 *    parties; no other lease of the room, no earlier or later tenant, no other lease's bills.
 *  - Contact (R12-ACC-TENANTS): the phone is returned only to a live admin/manager whose effective authority still
 *    holds tenants.contact; email and the chat-app link are never read.
 */
export type Mgt180Role = Extract<OrgRole, "admin" | "manager" | "accountant">;
export type Mgt180Tenant = { contactId: string; name: string; role: "primary" | "co_tenant"; phone?: string | null };
export type Mgt180Lease = {
  id: string; status: string; esign: string; currency: string; rentMinor: string; depositMinor: string; rentFrequency: "monthly" | "quarterly" | "yearly";
  dueDay: number | null; startDate: string | null; endDate: string | null; terminatedOn: string | null; movedOutOn: string | null;
  cancel?: CancelOffer | CancelBlocked; cancellation?: Cancellation;
  /** open means the 3.0 edit needs an admin void, including unfinished evidence. */
  editor?: { open: boolean; version: string; preparedTerms: string; offer?: { signing: string; invited: boolean } };
  /** MGT-202: the 搬離日 row; absent while its switch is off. */
  moveOut?: LeaseMoveOut;
  /** MGT-204-AC3, AC10: adding a co-tenant and taking one out; for those who may edit leases. */
  coTenants?: CoTenantState;
  /** MGT-201: an active imported or paper lease, for a company admin only. */
  correction?: ImportedLeaseForm;
  updatedAt: string; signed: boolean; depositMonths: string | null; depositReason: string | null; firstPeriodBasis: unknown; savedProrate: boolean | null;
  propertyId: string; propertyName: string; unitId: string; unitLabel: string; rentalMode: string;
  roomId: string | null; roomLabel: string | null; unitCount: number;
  archiveState: "active" | "archived" | "inherited"; threadId: string | null; propertyToday: string;
  companyName: string; firmKind: string | null; owners: string[];
};
export type Mgt180LeaseRead =
  | { state: "forbidden" | "not_found" | "unavailable" }
  | { state: "ready"; role: Mgt180Role; contact: boolean; lease: Mgt180Lease; tenants: Mgt180Tenant[];
      /** The effective session this read admitted (live custom role resolved); the page checks every key on it. Server only. */
      viewer: Session };

/** The lease by its own id, then what belongs to it by theirs. OFFSET 0 keeps the planner from merging a step into the statement around it:
 * right after an import it expects one property, and would then read every home of the company with every property. */
export const MGT180_LEASE_SQL = `SELECT l.id::text, l.status::text, l.esign_status::text AS esign, btrim(l.currency::text) AS currency,
  l.rent_amount_minor::text AS "rentMinor", l.deposit_amount_minor::text AS "depositMinor", l.rent_frequency::text AS "rentFrequency",
  l.due_day AS "dueDay", l.start_date::text AS "startDate", l.end_date::text AS "endDate",
  l.terminated_on::text AS "terminatedOn", l.moved_out_on::text AS "movedOutOn", l.updated_at::text AS "updatedAt",
  (l.signed_at IS NOT NULL OR EXISTS (SELECT 1 FROM lease_signatures s WHERE s.org_id = l.org_id AND s.lease_id = l.id AND s.status = 'signed')) AS signed,
  l.deposit_months::text AS "depositMonths", l.deposit_override_reason AS "depositReason", l.first_period_basis AS "firstPeriodBasis",
  CASE WHEN l.first_period_basis IS NOT NULL THEN l.prorate_first_period END AS "savedProrate",
  p.id::text AS "propertyId", p.name AS "propertyName", u.id::text AS "unitId", u.label AS "unitLabel", u.rental_mode::text AS "rentalMode",
  r.id::text AS "roomId", r.label AS "roomLabel",
  (SELECT count(*)::int FROM (SELECT ux.org_id, ux.archived_at FROM units ux WHERE ux.property_id = p.id OFFSET 0) ux WHERE ux.org_id = l.org_id AND ux.archived_at IS NULL) AS "unitCount",
  CASE WHEN (l.target_room_id IS NOT NULL AND r.archived_at IS NOT NULL) OR (l.target_room_id IS NULL AND u.archived_at IS NOT NULL) THEN 'archived'
       WHEN p.archived_at IS NOT NULL OR u.archived_at IS NOT NULL THEN 'inherited' ELSE 'active' END AS "archiveState",
  (SELECT t.id::text FROM message_threads t WHERE t.org_id = l.org_id AND t.lease_id = l.id AND t.kind = 'lease' ORDER BY t.id LIMIT 1) AS "threadId",
  (statement_timestamp() AT TIME ZONE p.timezone)::date::text AS "propertyToday",
  o.name AS "companyName", o.firm_kind::text AS "firmKind",
  coalesce((SELECT array_agg(c.display_name ORDER BY po.is_primary DESC, po.id) FROM (SELECT po.id, po.org_id, po.owner_contact_id, po.is_primary, po.effective_from, po.effective_to FROM property_owners po WHERE po.property_id = p.id OFFSET 0) po
     JOIN LATERAL (SELECT c.org_id, c.display_name, c.archived_at FROM contacts c WHERE c.id = po.owner_contact_id OFFSET 0) c ON c.org_id = po.org_id
    WHERE po.org_id = l.org_id AND c.archived_at IS NULL
      -- The property's calendar day (the repo's inline form, as "propertyToday" above), not the database's current_date.
      AND po.effective_from <= (statement_timestamp() AT TIME ZONE p.timezone)::date
      AND (po.effective_to IS NULL OR po.effective_to >= (statement_timestamp() AT TIME ZONE p.timezone)::date)), '{}'::text[]) AS owners
  FROM (SELECT l.id, l.org_id, l.property_id, l.unit_id, l.target_room_id, l.status, l.esign_status, l.currency, l.rent_amount_minor, l.deposit_amount_minor, l.rent_frequency,
      l.due_day, l.start_date, l.end_date, l.terminated_on, l.moved_out_on, l.updated_at, l.signed_at, l.deposit_months, l.deposit_override_reason, l.first_period_basis, l.prorate_first_period
      FROM leases l WHERE l.id = $2::uuid OFFSET 0) l
  JOIN LATERAL (SELECT p.id, p.org_id, p.name, p.timezone, p.archived_at FROM properties p WHERE p.id = l.property_id OFFSET 0) p ON p.org_id = l.org_id
  JOIN LATERAL (SELECT u.id, u.org_id, u.label, u.rental_mode, u.archived_at FROM units u WHERE u.id = l.unit_id OFFSET 0) u ON u.org_id = l.org_id
  LEFT JOIN LATERAL (SELECT r.id, r.org_id, r.label, r.archived_at FROM rooms r WHERE r.id = l.target_room_id OFFSET 0) r ON r.org_id = l.org_id
  JOIN organizations o ON o.id = l.org_id
 WHERE l.org_id = $1 AND l.id = $2::uuid`;
/** This lease's own tenants: primary then co-tenants (no occupants or guarantors), archived parties excluded. */
export const MGT180_TENANTS_SQL = `SELECT c.id::text AS "contactId", c.display_name AS name, lp.role::text AS role,
  CASE WHEN $3::boolean THEN nullif(btrim(c.phone_e164), '') END AS phone
  FROM (SELECT lp.id, lp.org_id, lp.lease_id, lp.contact_id, lp.role, lp.created_at FROM lease_parties lp WHERE lp.lease_id = $2::uuid OFFSET 0) lp
  JOIN LATERAL (SELECT c.id, c.org_id, c.display_name, c.phone_e164, c.is_tenant, c.archived_at FROM contacts c WHERE c.id = lp.contact_id OFFSET 0) c ON c.org_id = lp.org_id
 WHERE lp.org_id = $1 AND lp.lease_id = $2::uuid AND lp.role IN ('primary', 'co_tenant')
   AND c.archived_at IS NULL AND c.is_tenant
 ORDER BY CASE lp.role WHEN 'primary' THEN 0 ELSE 1 END, lp.created_at, lp.id`;

function admissible(session: Session) {
  return session.kind === "staff" && !session.needsSandbox && isUuid(session.orgId) && isUuid(session.liveOrgId)
    && isUuid(session.sessionId) && isUuid(session.userId) && ["live", "sandbox"].includes(session.environment);
}
type Deps = { transaction?: typeof tx; leaseEnd?: (orgId: string) => Promise<boolean>; now?: () => Date; moveOutForm?: boolean };

/** The lease header, 概要 facts and tenants. Forbidden is thrown to the page as its own state (B1-NOPERM). */
export async function readMgt180Lease(session: Session, leaseId: string, deps: Deps = {}): Promise<Mgt180LeaseRead> {
  try {
    const admitted = await guardEffectiveSession(session, "props.view");
    assertPerm(admitted, "props.view");
    if (!admissible(admitted)) return { state: "forbidden" };
    if (!isUuid(leaseId)) return { state: "not_found" };
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "props.view", async (): Promise<Mgt180LeaseRead> => {
        const context = (await client.query<{ role: string }>(OVERVIEW_ADMISSION_SQL,
          [admitted.orgId, admitted.sessionId, admitted.userId, admitted.environment, admitted.liveOrgId])).rows[0];
        // The live role, not the session snapshot: a changed or paused membership is refused.
        if (!context || context.role !== admitted.role || !["admin", "manager", "accountant"].includes(context.role)) return { state: "forbidden" };
        const role = context.role as Mgt180Role;
        const lease = (await client.query<Mgt180Lease>(MGT180_LEASE_SQL, [admitted.orgId, leaseId])).rows[0];
        if (!lease) return { state: "not_found" };
        const money = can(admitted, "stmt.view") && await customAuthorityAllowsOn(client, admitted, "stmt.view");
        if (!money) {
          lease.rentMinor = lease.depositMinor = "";
          lease.depositReason = lease.depositMonths = lease.firstPeriodBasis = lease.savedProrate = null;
        }
        if (lease.status === "cancelled") {
          lease.cancellation = await cancellationOn(client, admitted.orgId, lease.id);
        } else if (role !== "accountant" && can(admitted, "leases.edit") && lease.archiveState === "active"
          && ["draft", "pending_signature"].includes(lease.status) && await customAuthorityAllowsOn(client, admitted, "leases.edit")) {
          const facts = await leaseTermsFactsOn(client, admitted.orgId, lease.id);
          const offer = await cancelOfferOn(client, admitted.orgId, lease.id, facts);
          if (offer) lease.cancel = offer;
          if (money && !facts.locked && leaseTermsEditable(lease)) {
            const admin = role === "admin" && await customAuthorityAllowsOn(client, admitted, null);
            lease.editor = { open: !!facts.offer, preparedTerms: facts.preparedTerms, version: `${lease.updatedAt}|${facts.signatures}`,
              ...(admin && facts.offer ? { offer: facts.offer } : {}) };
          }
        }
        // Its own savepoint: without this read the page still shows the lease, only without the row.
        await client.query("SAVEPOINT mgt202_move_out");
        try {
          const act = role !== "accountant" && money && lease.archiveState === "active" && can(admitted, "leases.edit") && await customAuthorityAllowsOn(client, admitted, "leases.edit");
          const moveOut = await leaseMoveOutOn(client, admitted.orgId, lease, { act, open: deps.moveOutForm === true });
          await client.query("RELEASE SAVEPOINT mgt202_move_out");
          if (moveOut) lease.moveOut = moveOut;
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT mgt202_move_out");
          logServerError("mgt202_move_out", error);
        }
        if (role !== "accountant" && lease.archiveState === "active" && can(admitted, "leases.edit") && await customAuthorityAllowsOn(client, admitted, "leases.edit")) {
          // Its own savepoint: without this read the page still shows the tenants, only without the two actions.
          await client.query("SAVEPOINT mgt204_cotenants");
          try {
            const state = await coTenantStateOn(client, admitted.orgId, lease.id);
            await client.query("RELEASE SAVEPOINT mgt204_cotenants");
            if (state) lease.coTenants = state;
          } catch (error) {
            await client.query("ROLLBACK TO SAVEPOINT mgt204_cotenants");
            logServerError("mgt204_cotenants", error);
          }
        }
        if (money && role === "admin" && lease.status === "active" && lease.rentFrequency === "monthly"
          && ["imported", "fully_signed", "not_sent"].includes(lease.esign) && lease.archiveState === "active" && can(admitted, "leases.edit")
          && await customAuthorityAllowsOn(client, admitted, "leases.edit") && await customAuthorityAllowsOn(client, admitted, null)) {
          // Its own savepoint: without this read the page still shows the lease, only without 「修改」.
          await client.query("SAVEPOINT mgt201_form");
          try {
            const correction = await importedLeaseFormOn(client, admitted.orgId, lease.id);
            await client.query("RELEASE SAVEPOINT mgt201_form");
            if (correction) lease.correction = correction;
          } catch (error) {
            await client.query("ROLLBACK TO SAVEPOINT mgt201_form");
            logServerError("mgt201_form", error);
          }
        }
        const contact = role !== "accountant" && await customAuthorityAllowsOn(client, admitted, "tenants.contact");
        const tenants = (await client.query<Mgt180Tenant>(MGT180_TENANTS_SQL, [admitted.orgId, leaseId, contact])).rows
          .map(({ contactId, name, role: partyRole, phone }) => ({ contactId, name, role: partyRole, ...(contact ? { phone } : {}) }));
        return { state: "ready", role, contact, lease: { ...lease, owners: lease.owners ?? [] }, tenants, viewer: admitted };
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("mgt180_lease", error);
    return { state: "unavailable" };
  }
}

/** A money-page month row of this lease (MoneyMonthBill's shape, so the money page's own status and lease-end helpers render it). */
export type Mgt180Bill = MoneyMonthBill & { reportId: string | null };
export type Mgt180Bills = { state: "forbidden" | "unavailable" } | { state: "ready"; currentMonth: string | null; months: Mgt180Bill[] };

/** MGT-180-AC4: every bill month of THIS lease (stmt.view, as on the money page), newest first, with the money page's own status projection. */
export async function readMgt180Bills(session: Session, leaseId: string, deps: Deps = {}): Promise<Mgt180Bills> {
  try {
    const admitted = await guardEffectiveSession(session, "stmt.view");
    assertPerm(admitted, "stmt.view");
    if (!admissible(admitted) || !isUuid(leaseId)) return { state: "forbidden" };
    const now = (deps.now ?? (() => new Date()))().toISOString();
    // OFF leaves out the stopped months, so a failed lookup is a failed read.
    const leaseEnd = await (deps.leaseEnd ?? leaseEndReadForOrg)(admitted.orgId) === true;
    return await (deps.transaction ?? tx)(admitted.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return withEffectiveReadAuthority(client, admitted, "stmt.view", async (): Promise<Mgt180Bills> => {
        const context = (await client.query<{ role: string }>(OVERVIEW_ADMISSION_SQL,
          [admitted.orgId, admitted.sessionId, admitted.userId, admitted.environment, admitted.liveOrgId])).rows[0];
        if (!context || context.role !== admitted.role || !["admin", "manager", "accountant"].includes(context.role)) return { state: "forbidden" };
        await client.query("SET LOCAL enable_seqscan = off");
        const rows = (await client.query<{ leaseId: string; month: string; currency: string; currency_count: number; dueDate: string; totalMinor: string;
          confirmedMinor: string; remainingMinor: string; propertyToday: string; has_pending_report: boolean; counted: boolean; currentMonth: string;
          leaseEnded: boolean | null; leaseEndDate: string | null; stopKind: string | null; stopCount: number | null; stopAmount: string | null;
          stopItems: unknown; reportId: string | null }>(
          leaseEnd ? B124_LEASE_MONTHS_SQL : LEASE_MONTHS_SQL, [admitted.orgId, `${now.slice(0, 7)}-01`, now, leaseId])).rows;
        const months = rows.map((row): Mgt180Bill => {
          if (row.currency_count !== 1 || row.leaseId !== leaseId.toLowerCase() || !/^\d{4}-\d{2}-\d{2}$/.test(row.propertyToday)) throw new Error("Incomplete lease month");
          return { leaseId: row.leaseId, month: row.month, place: "", tenantName: null, currency: row.currency, dueDate: row.dueDate,
            totalMinor: row.totalMinor, confirmedMinor: row.confirmedMinor, remainingMinor: row.remainingMinor, propertyToday: row.propertyToday,
            status: row.counted ? moneyMonthStatus(row.totalMinor, row.confirmedMinor, row.has_pending_report, row.dueDate, row.propertyToday, row.remainingMinor) : "stopped",
            ...(leaseEnd ? { leaseEnd: leaseMonthEnd(row) } : {}),
            reportId: row.reportId && isUuid(row.reportId) ? row.reportId : null };
        });
        return { state: "ready", currentMonth: rows[0]?.currentMonth ?? null, months };
      });
    }, requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("mgt180_bills", error);
    return { state: "unavailable" };
  }
}
