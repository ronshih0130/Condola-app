import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { rejectedTargetsCte } from "./b3-money-month";

/**
 * MGT-169-AC3 (R35-REJ-DONE; R10-PAY-SHOT-HIST pattern): one money month row's 看紀錄 of reports that were not accepted
 * (only the reports that belong to that row's bill; Design Session 2026-11-30).
 * Each line is the tenant's report with the grey 「未通過」 tag, its reason and when it was rejected. P-ADM, P-MGR and
 * P-ACC (pay.record, the key that confirms or rejects); everyone else, tenants included, is forbidden. Read only, as the
 * signed-in staff member (RLS), scoped to the session's organization; nothing is written or sent.
 */
export type RejectedHistoryLine = { id: string; tenant: string | null; amountMinor: string; currency: string; at: string; reason: string };
export type RejectedHistory = { state: "forbidden" | "unavailable" } | { state: "ready"; lines: RejectedHistoryLine[] };
export const REJECTED_HISTORY_LIMIT = 20;

/** $1 org (session), $2 lease, $3 first day of the row's month, $4 limit. Only the reports that belong to this row
 * (rejectedTargetsCte: fixed at rejection, so they stay after newer reports or payments). */
export const REJECTED_HISTORY_SQL = `WITH ${rejectedTargetsCte(" AND p.lease_id = $2")}
SELECT p.id::text, c.display_name AS tenant, p.amount_minor::text AS "amountMinor", p.currency::text AS currency,
  to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, p.rejected_reason AS reason
  FROM payments p
  JOIN leases l ON l.id = p.lease_id AND l.org_id = p.org_id
  LEFT JOIN contacts c ON c.id = p.payer_contact_id AND c.org_id = $1
 WHERE p.org_id = $1 AND p.lease_id = $2 AND p.source = 'tenant_portal' AND p.status = 'rejected'
   AND p.id IN (SELECT t.id FROM rejected_targets t WHERE t.lease_id = $2 AND t.month = $3::date)
 ORDER BY p.updated_at DESC, p.id DESC LIMIT $4`;

export async function rejectedReportHistory(input: Session, leaseId: string, month: string, deps: { transaction?: typeof tx } = {}): Promise<RejectedHistory> {
  try {
    const session = await guardEffectiveSession(input, "pay.record");
    if (session.kind !== "staff" || session.needsSandbox || !can(session, "pay.record")) return { state: "forbidden" };
    if (!isUuid(leaseId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { state: "ready", lines: [] };
    const lines = await (deps.transaction ?? tx)(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", async () => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return (await client.query<RejectedHistoryLine>(REJECTED_HISTORY_SQL, [session.orgId, leaseId, `${month}-01`, REJECTED_HISTORY_LIMIT])).rows;
    }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    return { state: "ready", lines };
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b169_rejected_history", error);
    return { state: "unavailable" };
  }
}
