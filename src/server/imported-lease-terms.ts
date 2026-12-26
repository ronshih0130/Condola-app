import { createHash } from "node:crypto";
import type { Client } from "pg";
import { changedTerms, dueDayFromMonth, replacedBill, termsApplyFrom, termsProblems, type ImportedLeaseFacts, type ImportedLeaseForm, type ImportedTerms, type ReplacedBill, type TermsProblem } from "@/lib/imported-lease-terms";
import { exactDepositMonths } from "../lib/deposit-months";
import { asService } from "./b109b-run-split";
import { EFFECTIVE_MOVE_OUT_NOTICE_SQL } from "./b089-effective-notice";
import { assertCustomAuthorityOn, guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { depositPolicyState, resolveDepositPolicy, type DepositPolicy } from "./deposit-rules";
import { FlowError, isDbTimeout } from "./errors";
import { leaseLastDaySql } from "./lease-last-day";
import { lockLeaseBrandOn, lockLeaseSigningOn } from "./lease-signing-void";
import { issueMoveInInvoice } from "./move-in-invoice";
import { lockLeaseReports } from "./one-transfer";
import { requireOrgScope } from "./org-guard";
import { lockOwnerMonths } from "./owner-open-month";
import { SIGNING_OPEN_SQL } from "./portal-invite";
import { admitLeaseArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import { isUuid } from "./repair-rules";
import { assertStaff, type Session } from "./types";

/**
 * MGT-201: a company admin corrects an imported or paper lease. The lease audit keeps the reason.
 * Only a paper lease can replace its first bill, in the same transaction.
 */
export type CorrectImportedTerms = ImportedTerms & {
  leaseId: string; version: string; reason: string; depositReason: string; idempotencyKey: string;
  /** MGT-201-AC10: the replacement the dialog named; none, or a page from before this rule, is null. */
  bill?: ReplacedBill | null;
};
export type CorrectedTerms =
  | { state: "saved"; depositWarn: boolean }
  | { state: "stale" | "signing" | "signed" | "settlement" }
  | { state: "renewal"; leaseId: string }
  | { state: "overlap"; leaseId: string; startDate: string; endDate: string | null }
  /** The deposit limit for the new start date asks for a reason, or refuses. */
  | { state: "deposit"; policy: DepositPolicy }
  | { state: "fields"; problems: TermsProblem[] };

const NOTICE_FIELD = { rentMinor: "rent", depositMinor: "deposit", startDate: "startDate", endDate: "endDate", dueDay: "dueDay" } as const;
type Row = Omit<ImportedLeaseFacts, "rentMinor" | "depositMinor" | "blocked" | "plannedMoveOut" | "depositDecides" | "otherLease"> & {
  rentMinor: string; depositMinor: string; propertyId: string; renewalId: string | null; imported: boolean;
};
// billed counts every bill row, as app.mgt201_deposit_decides in the database does. entryDay is the day mgt185a_stamp compares with.
const FACTS_SQL = `SELECT l.rent_amount_minor::text AS "rentMinor", l.deposit_amount_minor::text AS "depositMinor",
    l.start_date::text AS "startDate", l.end_date::text AS "endDate", l.due_day::int AS "dueDay", btrim(l.currency::text) AS currency,
    l.deposit_override_reason AS "depositReason", coalesce(l.moved_out_on, l.terminated_on)::text AS "leftOn", l.deposit_hold IS NOT NULL AS "depositHeld",
    l.property_id::text AS "propertyId", l.esign_status='imported' AS imported,
    (statement_timestamp() AT TIME ZONE p.timezone)::date::text AS today,
    (l.created_at AT TIME ZONE o.timezone)::date::text AS "entryDay", to_char(l.created_at AT TIME ZONE o.timezone, 'YYYY-MM') AS "entryMonth",
    l.updated_at::text || '|' || md5(coalesce((SELECT string_agg(i.id::text || (i.status::text IN ('void','written_off','draft'))::text, ',' ORDER BY i.id)
      FROM invoices i WHERE i.org_id=l.org_id AND i.lease_id=l.id), '')) AS version,
    EXISTS(SELECT 1 FROM invoices i WHERE i.org_id=l.org_id AND i.lease_id=l.id) AS billed,
    (SELECT to_char(max(coalesce(upper(il.service_period) - 1, i.period_end)), 'YYYY-MM')
       FROM invoices i LEFT JOIN invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id
      WHERE i.org_id=l.org_id AND i.lease_id=l.id AND i.status <> 'void') AS "billedMonth",
    ARRAY(SELECT DISTINCT to_char(m, 'YYYY-MM') FROM invoices i JOIN invoice_lines il ON il.org_id=i.org_id AND il.invoice_id=i.id
      CROSS JOIN LATERAL generate_series(date_trunc('month', lower(il.service_period)::timestamp), (upper(il.service_period) - 1)::timestamp, interval '1 month') m
      WHERE i.org_id=l.org_id AND i.lease_id=l.id AND i.status::text <> 'draft' AND il.charge_type='rent' AND NOT isempty(il.service_period)
      ORDER BY 1) AS "rentMonths",
    (SELECT n.id::text FROM leases n WHERE n.org_id=l.org_id AND n.previous_lease_id=l.id ORDER BY (n.status='cancelled'), n.created_at DESC, n.id LIMIT 1) AS "renewalId"
  FROM leases l JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id JOIN organizations o ON o.id=l.org_id
 WHERE l.org_id=$1 AND l.id=$2 AND l.status='active' AND l.rent_frequency='monthly'
   AND ((l.esign_status='imported' AND l.first_period_basis IS NULL) OR l.esign_status IN ('fully_signed','not_sent'))`;

async function readOn(client: Client, orgId: string, leaseId: string) {
  const row = (await client.query<Row>(FACTS_SQL, [orgId, leaseId])).rows[0];
  if (!row) return null;
  const more = await asService(client, async () => (await client.query<{ open: boolean; signed: boolean; settled: boolean; planned: string | null; decides: boolean;
    paperLease: ImportedLeaseFacts["paperLease"] | null; paper: boolean; fullBill: boolean; notices: boolean; otherLease: boolean; tenantJoined: boolean; ownerJoined: boolean }>(
    `SELECT coalesce(s.open, false) AS open, coalesce(s.signed, false) AS signed,
       CASE WHEN NOT $4::boolean THEN app.mgt201_paper_bill($1,$2) END AS "paperLease",
       (SELECT n.planned_on::text FROM ${EFFECTIVE_MOVE_OUT_NOTICE_SQL}($1,$2,$3::date) n) AS planned,
       m.settlement_sent AS settled, m.deposit_decides AS decides,
       m.paper, m.full_bill AS "fullBill", m.notices, m.other_lease AS "otherLease", m.tenant_joined AS "tenantJoined", m.owner_joined AS "ownerJoined"
       FROM app.mgt201_lease_facts($1,$2) m, (SELECT bool_or(${SIGNING_OPEN_SQL}) AS open, bool_or(v.status IN ('fully_signed','superseded') OR v.completed_at IS NOT NULL) AS signed
         FROM esign_cases ec JOIN esign_versions v ON v.case_id=ec.id WHERE ec.org_id=$1 AND ec.lease_id=$2) s`, [orgId, leaseId, row.today, row.imported])).rows[0]);
  const { propertyId, renewalId, imported, ...rest } = row;
  if (!imported && !more.paperLease) return null;
  const facts: ImportedLeaseFacts = { ...rest, rentMinor: Number(row.rentMinor), depositMinor: Number(row.depositMinor),
    ...(more.paperLease && { paperLease: more.paperLease }),
    plannedMoveOut: more.planned, depositDecides: more.decides, otherLease: more.otherLease,
    blocked: more.open ? { by: "signing" } : more.signed ? { by: "signed" } : more.settled ? { by: "settlement" } : renewalId ? { by: "renewal", leaseId: renewalId } : null };
  return { facts, propertyId, paper: more.paper, fullBill: more.fullBill, notices: more.notices, joined: { tenant: more.tenantJoined, owner: more.ownerJoined } };
}

/** For the lease page, inside its own admitted read. The caller has checked that this is an admin; null means no 「修改」. */
export async function importedLeaseFormOn(client: Client, orgId: string, leaseId: string): Promise<ImportedLeaseForm | null> {
  const read = await readOn(client, orgId, leaseId);
  if (!read) return null;
  const { propertyId, ...form } = read;
  return { ...form, policy: await resolveDepositPolicy(client, orgId, propertyId, read.facts.startDate) };
}

export async function correctImportedLease(input: Session, change: CorrectImportedTerms): Promise<CorrectedTerms> {
  const session = await guardEffectiveSession(input, "leases.edit");
  assertStaff(session, ["admin"], "leases.edit");
  if (session.customRole && session.customRole.assigned !== false) throw new FlowError("errors.forbidden");
  const reason = typeof change.reason === "string" ? change.reason.trim() : "";
  const depositReason = typeof change.depositReason === "string" ? change.depositReason.trim() : "";
  if (!isUuid(change.leaseId)) throw new FlowError("errors.notFound");
  if (!reason || reason.length > 2000 || depositReason.length > 2000 || !isUuid(change.idempotencyKey)
    || typeof change.version !== "string" || !change.version) throw new FlowError("errors.required");
  const next: ImportedTerms = { rentMinor: change.rentMinor, depositMinor: change.depositMinor, startDate: change.startDate,
    endDate: change.endDate, dueDay: change.dueDay };
  // The bill writers and the audit trail use the lowercase id; the lock key and the replay below must match them.
  const orgId = session.orgId, leaseId = change.leaseId.toLowerCase(), key = `mgt201:${change.idempotencyKey}:`;
  const announced = change.bill ?? null;
  const payload: unknown[] = [change.version, next, reason, depositReason];
  if (announced !== null) payload.push(announced.invoiceId, announced.month, announced.oldMinor, announced.newMinor, announced.dueOn);
  const request = key + createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  // Roll back the owner-month guard increment as well on a stale save.
  const stale = new FlowError("errors.staleLease");
  try {
    return await tx(session.userId, async client => withEffectiveAuthority(client, session, "leases.edit", async (): Promise<CorrectedTerms> => {
      const authority = async () => {
        await assertCustomAuthorityOn(client, session, "leases.edit");
        await assertCustomAuthorityOn(client, session, "stmt.view");
        await assertCustomAuthorityOn(client, session, null);
        await assertCurrentArchiveCaller(client, session);
      };
      await authority();
      // Only choose locks here. Re-read eligibility and amounts after the waits.
      const paper = await asService(client, async () => (await client.query<{ paper: boolean }>(
        "SELECT app.mgt201_paper_bill($1,$2) IS NOT NULL AS paper", [orgId, leaseId])).rows[0].paper);
      if (paper) await lockOwnerMonths(client, orgId);
      await lockLeaseBrandOn(client, orgId);
      // The key both bill writers take first. A bill being made finishes before this reads, or plans again after it saves.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [orgId, `monthly-rent:${leaseId}`]);
      if (paper) await lockLeaseReports(client, orgId, leaseId);
      await admitLeaseArchiveAncestry(client, orgId, leaseId);
      // A concurrent B-124 command can already hold a lease FK lock while waiting for b087.
      const lease = await client.query(`SELECT 1 FROM leases WHERE org_id=$1 AND id=$2 FOR UPDATE${paper ? " NOWAIT" : ""}`, [orgId, leaseId]);
      if (!lease.rowCount) throw new FlowError("errors.notFound");
      await lockLeaseSigningOn(client, session, leaseId);
      await authority();
      const replay = await asService(client, async () => (await client.query<{ request_id: string }>(
        `SELECT request_id FROM audit_log WHERE org_id=$1 AND table_name='leases' AND row_id=$2 AND actor_user_id=$3
          AND request_id LIKE $4 AND action='update' ORDER BY id DESC LIMIT 1`, [orgId, leaseId, session.userId, `${key}%`])).rows[0]);
      if (replay) {
        const same = replay.request_id === request || replay.request_id === `${request}:warn`;
        if (!same) throw stale;
        return { state: "saved", depositWarn: replay.request_id.endsWith(":warn") };
      }
      if (paper) await client.query("SELECT id FROM invoices WHERE org_id=$1 AND lease_id=$2 AND status<>'void' ORDER BY id FOR UPDATE", [orgId, leaseId]);
      // A fresh statement after every wait, so a bill or a signing committed meanwhile counts.
      const read = await readOn(client, orgId, leaseId);
      if (!read || !!read.facts.paperLease !== paper) throw stale;
      const { facts } = read;
      if (facts.blocked) return facts.blocked.by === "renewal" ? { state: "renewal", leaseId: facts.blocked.leaseId } : { state: facts.blocked.by };
      if (facts.version !== change.version) throw stale;
      const changed = changedTerms(facts, next);
      const problems = termsProblems(facts, next);
      if (problems.length) return { state: "fields", problems };
      const bill = replacedBill(facts, next);
      if (bill === null ? announced !== null : !announced || bill.invoiceId !== announced.invoiceId || bill.month !== announced.month
        || bill.oldMinor !== announced.oldMinor || bill.newMinor !== announced.newMinor || bill.dueOn !== announced.dueOn) throw stale;
      if (!changed.length) throw new FlowError("errors.required");
      if (changed.includes("startDate") || changed.includes("endDate")) {
        // MGT-202: up to the recorded move-out day, for this lease and the other one. Such a day also takes the days after the end date, and
        // those of a lease that has ended (app.mgt202_space_guard).
        const other = (await client.query<{ leaseId: string; startDate: string; endDate: string | null }>(
          `SELECT o.id::text AS "leaseId", o.start_date::text AS "startDate",
                CASE WHEN o.status IN ('ended','terminated') THEN o.moved_out_on ELSE coalesce(o.moved_out_on, o.end_date) END::text AS "endDate"
             FROM leases l JOIN leases o ON o.org_id=l.org_id AND o.unit_id=l.unit_id AND o.id<>l.id
            WHERE l.org_id=$1 AND l.id=$2 AND (o.status IN ('pending_signature','active') AND daterange(o.start_date, ${leaseLastDaySql("o")}, '[]')
                  && daterange($3::date, CASE WHEN l.moved_out_on IS NULL THEN $4::date ELSE greatest($3::date, least($4::date, l.moved_out_on)) END, '[]')
                OR o.status IN ('pending_signature','active','ended','terminated')
                  AND o.moved_out_on >= greatest($3::date, CASE WHEN o.status IN ('ended','terminated') THEN o.start_date ELSE o.end_date + 1 END)
                  AND coalesce(l.moved_out_on, $4::date, 'infinity'::date) >= CASE WHEN o.status IN ('ended','terminated') THEN o.start_date ELSE o.end_date + 1 END)
              AND (o.target_room_id=l.target_room_id OR o.target_unit_id IS NOT NULL OR l.target_unit_id IS NOT NULL)
            ORDER BY o.start_date, o.id LIMIT 1`, [orgId, leaseId, next.startDate, next.endDate])).rows[0];
        if (other) return { state: "overlap", ...other };
      }
      // The limit counts the exact ratio, as fn_lease_deposit_check does when no months are stored.
      const months = exactDepositMonths(next.depositMinor, next.rentMinor, facts.currency);
      const policy = await resolveDepositPolicy(client, orgId, read.propertyId, next.startDate);
      const over = depositPolicyState(policy, months ?? next.depositMinor / next.rentMinor);
      const basis = changed.some(field => field === "rentMinor" || field === "depositMinor" || field === "startDate");
      if (basis && (over === "block" || (over === "reason" && !depositReason))) return { state: "deposit", policy };
      const override = basis && over === "reason";
      await client.query("SELECT set_config('app.change_reason',$1,true), set_config('app.request_id',$2,true)",
        [reason, over === "warn" ? `${request}:warn` : request]);
      if (paper) {
        await asService(client, async () => {
          const result = await client.query<{ saved: boolean }>("SELECT app.mgt201_correct_paper($1,$2,$3,$4,$5,$6,$7,$8,$9) AS saved",
            [orgId, leaseId, next.rentMinor, next.depositMinor, months, next.endDate, next.dueDay, override ? depositReason : null, bill?.invoiceId ?? null]);
          if (!result.rows[0].saved) throw stale;
          if (bill) {
            const id = await issueMoveInInvoice(client, leaseId, session.userId, { on: facts.today });
            if (!id || id === bill.invoiceId || !(await client.query(
              `SELECT 1 FROM invoices WHERE org_id=$1 AND lease_id=$2 AND id=$3 AND source='move_in' AND status='open'
                AND total_minor=$4 AND due_date=$5 AND to_char(period_start,'YYYY-MM')=$6`,
              [orgId, leaseId, id, bill.newMinor, bill.dueOn, bill.month])).rowCount) throw new FlowError("errors.staleLease");
          }
        });
      } else {
        const saved = await client.query(
          `UPDATE leases SET rent_amount_minor=$3, deposit_amount_minor=$4, deposit_months=$5, start_date=$6, end_date=$7, due_day=$8, updated_at=now(),
              deposit_override_reason=CASE WHEN $9 THEN $10 ELSE deposit_override_reason END,
              deposit_overridden_by=CASE WHEN $9 THEN $11::uuid ELSE deposit_overridden_by END,
              deposit_overridden_at=CASE WHEN $9 THEN clock_timestamp() ELSE deposit_overridden_at END
            WHERE org_id=$1 AND id=$2 AND status='active' AND esign_status='imported'`,
          [orgId, leaseId, next.rentMinor, next.depositMinor, months, next.startDate, next.endDate, next.dueDay, override, depositReason, session.userId]);
        if (saved.rowCount !== 1) throw stale;
      }
      // AC6: the notice for whoever has joined is part of this save, never the reason.
      const bills = changed.includes("rentMinor") || changed.includes("dueDay")
        ? bill ? { applies: "from", month: bill.month } : termsApplyFrom(facts, next.startDate) : null;
      const changes = changed.map(field => ({ field: NOTICE_FIELD[field], from: facts[field], to: next[field] }));
      await asService(client, () => client.query("SELECT app.mgt201_notify($1,$2,$3::jsonb,$4,$5)", [orgId, leaseId,
        JSON.stringify(bill ? [...changes, { field: "bill", month: bill.month, totalMinor: bill.newMinor, dueOn: bill.dueOn, dueDayFrom: dueDayFromMonth(facts, next, bill) }] : changes),
        bills?.applies ?? null, bills?.month ?? null]));
      await authority();
      return { state: "saved", depositWarn: over === "warn" };
    }), requireOrgScope(session));
  } catch (error) {
    if (error === stale) return { state: "stale" };
    const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
    if (isDbTimeout(error) || isDbTimeout(cause)) throw new FlowError("errors.busy");
    // Another lease took these dates after the check above. The transaction is gone; the page shows the new state.
    if ((cause as { code?: string }).code === "23P01") return { state: "stale" };
    throw error;
  }
}
