import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { waitingReportsOn } from "./one-transfer";
import { requireOrgScope } from "./org-guard";
import { reportPanelOn } from "./payment-panel-links";
import { can } from "./perms";
import { displaySampleName } from "@/sample-name";
import type { Session } from "./types";
import { waitingReportRow, type WaitingReportRow } from "./waiting-report-rows";

/**
 * B-074 / MGT-143-AC2, AC4 (R6-FAB 「記錄收到的錢」): the leases a staff member can record money against from the phone.
 * P-ADM, P-MGR and P-ACC (pay.record, the key the existing staff record-payment path admits); everyone else, tenants
 * included, is forbidden. Read only, as the signed-in staff member (RLS), scoped to the session's organization.
 * The balance is the one the writer enforces (`openBalance` / `lockAllocationInvoices` in domain.ts): open and
 * partially paid invoices. Like the writer, an archived property does not hide a lease that still owes money.
 * Saving goes through the unchanged `POST /api/flows/recordPayment` → `recordPayment`.
 */
export type RecordMoneyChoice = {
  leaseId: string; tenant: string; spaceLabel: string; propertyName: string; currency: string;
  /** Open balance in minor units (what the writer still accepts). */
  balanceMinor: number;
  /** Already paid on those open invoices, for 「已繳 {paid}・還差 {balance}」 (MGT-141). */
  paidMinor: number;
  /** MGT-226-AC1: reports of this lease that still wait. Absent: none. */
  reports?: WaitingReportRow[];
};
export type RecordMoneyChoices = { state: "forbidden" | "unavailable" } | { state: "ready"; choices: RecordMoneyChoice[] };

/** $1 org (session). Active leases with an open balance, one row each; every primary party's name, joined (a lease may
 * have several, and the writer records against the lease, not a chosen tenant).
 * MGT-143-AC4 / MGT-176-AC1 (CoS 12/21): only leases where recordPayment would accept a new manager entry.
 * app.b074_can_record_money is the writer's collector decision (MGT-176 effective payee, else the legacy B-010
 * per-lease collector, else no refusal), bound to the signed-in staff member; it reads false for anyone else.
 */
export const RECORD_MONEY_CHOICES_SQL = `SELECT l.id::text AS "leaseId", coalesce(pt.names, '') AS tenant,
  CASE WHEN r.id IS NULL THEN u.label ELSE u.label || '-' || r.label END AS "spaceLabel",
  p.name AS "propertyName", l.currency::text AS currency,
  inv.balance::text AS "balanceMinor", inv.paid::text AS "paidMinor"
  FROM leases l
  JOIN properties p ON p.id = l.property_id AND p.org_id = l.org_id
  JOIN units u ON u.id = l.unit_id AND u.org_id = l.org_id
  LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = l.org_id
  LEFT JOIN LATERAL (
    SELECT string_agg(c.display_name, '、' ORDER BY c.display_name, c.id) AS names
      FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = l.org_id
     WHERE lp.org_id = l.org_id AND lp.lease_id = l.id AND lp.role = 'primary'
  ) pt ON true
  JOIN LATERAL (
    SELECT coalesce(sum(i.balance_minor), 0) AS balance, coalesce(sum(i.paid_minor), 0) AS paid
      FROM invoices i
     WHERE i.org_id = l.org_id AND i.lease_id = l.id AND i.status IN ('open', 'partially_paid')
  ) inv ON true
 WHERE l.org_id = $1 AND l.status = 'active' AND inv.balance > 0
   AND app.b074_can_record_money(l.org_id, l.id)
 ORDER BY p.name, 3, l.id`;

/** Only a same-site manager path may be the 「取消」/「返回」 target; anything else, and the form itself (no self-loop),
 * falls back to /m/payments. */
export function recordMoneyBackHref(from: unknown): string {
  return typeof from === "string" && /^\/m(?:[/?#]|$)/.test(from) && !from.startsWith("//") && !from.includes("\\")
    && !/^\/m\/payments\/record(?:[/?#]|$)/.test(from) ? from : "/m/payments";
}

type Deps = { transaction?: typeof tx };
export async function recordMoneyChoices(input: Session, deps: Deps = {}): Promise<RecordMoneyChoices> {
  try {
    const session = await guardEffectiveSession(input, "pay.record");
    if (session.kind !== "staff" || session.needsSandbox || !can(session, "pay.record")) return { state: "forbidden" };
    const rows = await (deps.transaction ?? tx)(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", async () => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      const choices = (await client.query<Record<string, string>>(RECORD_MONEY_CHOICES_SQL, [session.orgId])).rows;
      return { choices, reports: choices.length ? await waitingReportsOn(client, session.orgId, choices.map(row => row.leaseId)) : [] };
    }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    const panel = rows.reports.length > 0 && await reportPanelOn(session);
    const reportsOf = (leaseId: string) => rows.reports.filter(report => report.leaseId === leaseId).map(report => waitingReportRow(report, panel, "zh-TW", session.calendar)); // The form is Chinese only.
    return { state: "ready", choices: rows.choices.map(row => ({
      leaseId: row.leaseId, tenant: displaySampleName(row.tenant), spaceLabel: row.spaceLabel, propertyName: row.propertyName,
      currency: row.currency, balanceMinor: Number(row.balanceMinor), paidMinor: Number(row.paidMinor),
      ...(rows.reports.some(report => report.leaseId === row.leaseId) ? { reports: reportsOf(row.leaseId) } : {}),
    })) };
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b074_record_money_choices", error);
    return { state: "unavailable" };
  }
}
