import { createHash } from "node:crypto";
import type { Client } from "pg";
import { billRunsTo, isDay, moveOutProblem, type MoveOutFacts, type MoveOutProblem, type RentCover } from "../lib/move-out-date";
import { asService } from "./b109b-run-split";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError, isDbTimeout } from "./errors";
import { lockLeaseBrandOn, lockLeaseSigningOn } from "./lease-signing-void";
import { isMoveOutNoticeEnabled } from "./move-out-notice";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import { admitActiveArchiveAncestry, admitLeaseArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { isUuid } from "./repair-rules";
import { assertStaff, type Session } from "./types";

/**
 * MGT-202 (CoS, 2026-12-22): staff record, correct or remove the day a tenant moves out, on the Brand 3.0 lease page.
 * One transaction or nothing. Only leases.moved_out_on changes; the lease's audit row keeps who, when, both days and the reason.
 * No bill is made, changed or voided here: the planners read the day.
 */
export type MoveOutChange = { leaseId: string; version: string; day: string | null; reason: string; idempotencyKey: string };
export type MoveOutSaved =
  | { state: "saved"; day: string | null }
  /** Something changed meanwhile, or blocks the change: the facts now, so the form can say it and keep what was typed. */
  | { state: "stale"; facts: MoveOutFacts | null }
  /** Another lease in the same room or unit has days this lease would get, up to the day or without an end once it is removed; both would be charged. signed: by everybody, so it can't be cancelled any more (MGT-190). */
  | { state: "overlap"; leaseId: string; startDate: string; endDate: string | null; signed: boolean }
  | { state: MoveOutProblem };

type Row = Pick<MoveOutFacts, "version" | "today" | "startDate" | "endDate" | "ended" | "day" | "monthly" | "electricity" | "covers" | "unpaid" | "autoEnds" | "nextLease" | "electricityTo" | "billable" | "dueDay">
  & { renewalId: string | null };
// covers reads a rent line's period as the planner does: a move-in bill without one covers the first month.
// billable: what the planner refuses for good (a missing payer can still be put right). electricityTo: the last day on a standing bill.
// version leaves payments out: a payment recorded meanwhile changes nothing that is saved here.
const FACTS_SQL = `WITH l AS (
  SELECT l.*, (statement_timestamp() AT TIME ZONE p.timezone)::date AS today, coalesce(r.electricity_method, u.electricity_method) AS elec, p.currency AS property_currency
    FROM leases l JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id JOIN units u ON u.org_id=l.org_id AND u.id=l.unit_id
    LEFT JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
   WHERE l.org_id=$1 AND l.id=$2 AND (l.status='active' AND l.start_date <= (statement_timestamp() AT TIME ZONE p.timezone)::date
      OR l.status='ended' AND l.moved_out_on IS NOT NULL)
), bills AS (
  SELECT i.id, i.status::text AS status, il.id IS NOT NULL AS rent, CASE WHEN il.service_period IS NOT NULL AND NOT isempty(il.service_period) THEN il.service_period
      WHEN i.source='move_in' THEN daterange(l.start_date, (date_trunc('month', l.start_date) + interval '1 month')::date) END AS period
    FROM l JOIN invoices i ON i.org_id=l.org_id AND i.lease_id=l.id AND i.status<>'draft'
    LEFT JOIN invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='rent'
), renewal AS (
  SELECT n.id::text AS id FROM l JOIN leases n ON n.org_id=l.org_id AND n.previous_lease_id=l.id AND n.status<>'cancelled' ORDER BY n.created_at DESC, n.id LIMIT 1
)
SELECT l.today::text AS today, l.start_date::text AS "startDate", l.end_date::text AS "endDate", l.status='ended' AS ended, l.moved_out_on::text AS day,
  l.rent_frequency='monthly' AS monthly,
  coalesce(l.elec IN ('submeter','by_reading','even'), false) AS electricity,
  coalesce((SELECT jsonb_agg(jsonb_build_object('from', lower(b.period), 'to', upper(b.period) - 1, 'state',
      CASE WHEN b.status IN ('open','partially_paid') THEN 'unpaid' ELSE b.status END) ORDER BY lower(b.period), b.id) FROM bills b WHERE b.period IS NOT NULL), '[]') AS covers,
  btrim(l.currency)='TWD' AND btrim(l.property_currency)='TWD' AND l.rent_amount_minor>0 AND l.rent_amount_minor%100=0
    AND NOT EXISTS(SELECT 1 FROM bills b WHERE b.rent AND b.period IS NULL) AS billable, l.due_day AS "dueDay",
  (SELECT (max(upper(coalesce(CASE WHEN NOT isempty(il.service_period) THEN il.service_period END, daterange(ru.period_start, ru.period_end, '[]')))) - 1)::text
     FROM invoices i JOIN invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='utility'
     LEFT JOIN utility_allocation_lines al ON al.org_id=il.org_id AND al.id=il.allocation_line_id LEFT JOIN utility_allocation_runs ru ON ru.org_id=al.org_id AND ru.id=al.run_id
    WHERE i.org_id=l.org_id AND i.lease_id=l.id AND i.status IN ('open','partially_paid','paid')) AS "electricityTo",
  (SELECT count(DISTINCT b.id)::int FROM bills b WHERE b.status IN ('open','partially_paid')) AS unpaid,
  l.status='active' AND l.terminated_on IS NULL AND l.id_retention_auto_end IS FALSE AND l.renewal_status::text IS DISTINCT FROM 'month_to_month'
    AND l.esign_status::text NOT IN ('voided','declined') AS "autoEnds",
  EXISTS(SELECT 1 FROM leases o WHERE o.org_id=l.org_id AND o.unit_id=l.unit_id AND o.start_date>l.start_date AND o.status IN ('pending_signature','active','ended','terminated')
    AND (o.target_room_id=l.target_room_id OR o.target_unit_id IS NOT NULL OR l.target_unit_id IS NOT NULL)) AS "nextLease",
  (SELECT id FROM renewal) AS "renewalId",
  md5(concat_ws('|', l.status, l.start_date, l.end_date, coalesce(l.moved_out_on::text, '-'), l.renewal_status, l.rent_frequency, l.due_day, coalesce((SELECT id FROM renewal), '-'),
    (SELECT string_agg(b.id::text || CASE WHEN b.status IN ('void','written_off') THEN b.status ELSE 'live' END || coalesce(b.period::text, ''), ',' ORDER BY b.id, b.period)
       FROM bills b))) AS version
  FROM l`;

async function factsOn(client: Client, orgId: string, leaseId: string): Promise<MoveOutFacts | null> {
  const row = (await client.query<Row>(FACTS_SQL, [orgId, leaseId])).rows[0];
  if (!row) return null;
  const more = await asService(client, async () => (await client.query<{ sent: boolean; planned: string | null; tenantNotice: boolean; deadMonths: string[]; fullBill: boolean;
    reminders: boolean; stopBills: boolean; tenantTold: boolean }>(
    `SELECT settlement_sent AS sent, planned::text, tenant_notice AS "tenantNotice", ARRAY(SELECT to_char(m,'YYYY-MM') FROM unnest(dead_months) m) AS "deadMonths", full_bill AS "fullBill",
       reminders, stop_bills AS "stopBills", tenant_told AS "tenantTold" FROM app.mgt202_facts($1,$2)`, [orgId, leaseId])).rows[0]);
  const { renewalId, ...facts } = row, { sent, ...rest } = more;
  return { ...facts, ...rest, covers: row.covers as RentCover[],
    version: createHash("sha256").update(JSON.stringify([row.version, rest.planned, rest.tenantNotice, rest.deadMonths, rest.fullBill])).digest("hex"),
    blocked: sent ? { by: "settlement" } : renewalId ? { by: "renewal", leaseId: renewalId } : null };
}

/** For the lease page, inside its own admitted read: null hides the row. form is read only for someone who may save, when it is open. */
export type LeaseMoveOut = { act: boolean; form?: MoveOutFacts };
export async function leaseMoveOutOn(client: Client, orgId: string, lease: { id: string; status: string; startDate: string | null; movedOutOn: string | null; propertyToday: string },
  may: { act: boolean; open: boolean }): Promise<LeaseMoveOut | null> {
  const shown = lease.status === "active" ? !!lease.startDate && lease.startDate <= lease.propertyToday : lease.status === "ended" && lease.movedOutOn !== null;
  if (!shown || !await isMoveOutNoticeEnabled(client, orgId)) return null;
  const form = may.act && may.open ? await factsOn(client, orgId, lease.id) : null;
  return { act: may.act, ...(form ? { form } : {}) };
}

/** MGT-202-AC1 on the bill list: null keeps its words from before (the switch is off, or can't be read); act adds the link to the form. */
export async function moveOutDateOffered(session: Session): Promise<{ act: boolean } | null> {
  if (session.kind !== "staff") return null;
  const on = await tx(session.userId, client => isMoveOutNoticeEnabled(client, session.orgId), requireOrgScope(session), { readOnly: true }).catch(() => false);
  return on ? { act: ["admin", "manager"].includes(session.customRole?.nativeRole ?? session.role ?? "") && can(session, "leases.edit") && can(session, "stmt.view") } : null;
}

/** The shared check, except that an ended lease of a whole unit is still found after that unit was switched to rooms. */
async function admitMoveOut(client: Client, orgId: string, leaseId: string) {
  const unit = async () => (await client.query<{ id: string }>(
    "SELECT unit_id::text AS id FROM leases WHERE org_id=$1 AND id=$2 AND status='ended' AND target_room_id IS NULL", [orgId, leaseId])).rows[0]?.id;
  const ended = await unit();
  if (!ended) { await admitLeaseArchiveAncestry(client, orgId, leaseId); return; }
  await admitActiveArchiveAncestry(client, orgId, { kind: "unit", id: ended });
  if (await unit() !== ended) throw new FlowError("errors.notFound");
}

export async function saveMoveOutDate(input: Session, change: MoveOutChange): Promise<MoveOutSaved> {
  const session = await guardEffectiveSession(input, "leases.edit");
  assertStaff(session, ["admin", "manager"], "leases.edit");
  const reason = typeof change.reason === "string" ? change.reason.trim() : "";
  if (!isUuid(change.leaseId)) throw new FlowError("errors.notFound");
  if (reason.length > 2000 || !isUuid(change.idempotencyKey) || typeof change.version !== "string" || !change.version) throw new FlowError("errors.required");
  const day = change.day;
  if (day !== null && !isDay(day)) return { state: "invalid" };
  // The bill writers and the audit trail use the lowercase id; the lock key and the replay below must match them.
  const orgId = session.orgId, leaseId = change.leaseId.toLowerCase(), key = `mgt202:${change.idempotencyKey}:`;
  const request = key + createHash("sha256").update(JSON.stringify([change.version, day, reason])).digest("hex");
  try {
    return await tx(session.userId, async client => withEffectiveAuthority(client, session, "leases.edit", async (): Promise<MoveOutSaved> => {
      const authority = async () => {
        await assertCustomAuthorityOn(client, session, "leases.edit");
        // The form names the bills.
        await assertCustomAuthorityOn(client, session, "stmt.view");
        await assertCurrentArchiveCaller(client, session);
      };
      await authority();
      await lockLeaseBrandOn(client, orgId);
      if (!await isMoveOutNoticeEnabled(client, orgId)) throw new FlowError("errors.notFound");
      // The key both bill writers take first, before any row. A bill being made finishes before this reads, or plans again after it saves.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [orgId, `monthly-rent:${leaseId}`]);
      await admitMoveOut(client, orgId, leaseId);
      const lease = await client.query("SELECT 1 FROM leases WHERE org_id=$1 AND id=$2 FOR UPDATE", [orgId, leaseId]);
      if (!lease.rowCount) throw new FlowError("errors.notFound");
      await lockLeaseSigningOn(client, session, leaseId);
      await authority();
      const replay = await asService(client, async () => (await client.query<{ request_id: string }>(
        `SELECT request_id FROM audit_log WHERE org_id=$1 AND table_name='leases' AND row_id=$2 AND actor_user_id=$3
          AND request_id LIKE $4 AND action='update' ORDER BY id DESC LIMIT 1`, [orgId, leaseId, session.userId, `${key}%`])).rows[0]);
      if (replay?.request_id === request) return { state: "saved", day };
      // A fresh statement after every wait, so a bill, a settlement or the nightly run committed meanwhile counts.
      const facts = await factsOn(client, orgId, leaseId);
      if (!facts || facts.blocked || replay || facts.version !== change.version) return { state: "stale", facts };
      // Correcting and removing need a reason; an ended lease keeps a day.
      if (day === facts.day || (facts.day !== null && !reason) || (day === null && facts.ended)) throw new FlowError("errors.required");
      const problem = day === null ? null : moveOutProblem(facts, day);
      if (problem) return { state: problem };
      // The unit's key, after the lease row: the trigger on leases takes it too, so a lease made at the same moment is seen here or sees this
      // change. Removing the day asks as well: the lease then runs on without an end.
      const other = await asService(client, async () => {
        await client.query("SELECT app.mgt202_space_lock(unit_id) FROM leases WHERE org_id=$1 AND id=$2", [orgId, leaseId]);
        return (await client.query<{ leaseId: string; startDate: string; endDate: string | null; signed: boolean }>(
          `SELECT o.lease_id::text AS "leaseId", o.start_date::text AS "startDate", o.end_date::text AS "endDate",
             l.status<>'pending_signature' OR l.signed_at IS NOT NULL OR l.esign_status='fully_signed' AS signed
           FROM app.mgt202_overlap($1,$2,$3::date) o JOIN leases l ON l.org_id=$1 AND l.id=o.lease_id`, [orgId, leaseId, day])).rows[0];
      });
      if (other) return { state: "overlap", ...other };
      await client.query("SELECT set_config('app.change_reason',$1,true), set_config('app.request_id',$2,true)", [reason, request]);
      const saved = await client.query(`UPDATE leases SET moved_out_on=$3::date WHERE org_id=$1 AND id=$2 AND status IN ('active','ended')`, [orgId, leaseId, day]);
      if (saved.rowCount !== 1) throw new FlowError("errors.notFound");
      // AC6: the notice for tenants who have joined is part of this save, never the reason.
      await asService(client, () => client.query("SELECT app.mgt202_notify($1,$2,$3::date,$4::date,$5)", [orgId, leaseId, facts.day, day, day !== null && billRunsTo(facts, day)]));
      await authority();
      return { state: "saved", day };
    }), requireOrgScope(session));
  } catch (error) {
    const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
    if (isDbTimeout(error) || isDbTimeout(cause)) throw new FlowError("errors.busy");
    throw error;
  }
}
