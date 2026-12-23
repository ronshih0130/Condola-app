import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { FlowError, logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { paymentLineNotes } from "./line/staff-note";
import type { Session } from "./types";
import { rejectedTargetsCte } from "./b3-money-month";
import { screenshotListed, screenshotsEnabledForOrg } from "./b086-screenshots";

/**
 * MGT-169-AC3 (R35-REJ-DONE; R10-PAY-SHOT-HIST pattern): one money month row's 看紀錄 of reports that were not accepted
 * (only the reports that belong to that row's bill; Design Session 2026-11-30).
 * Each line is the tenant's report with the grey 「未通過」 tag, its reason and when it was rejected. P-ADM, P-MGR and
 * P-ACC (pay.record, the key that confirms or rejects); everyone else, tenants included, is forbidden. Read only, as the
 * signed-in staff member (RLS), scoped to the session's organization; nothing is written or sent.
 */
export type RejectedHistoryLine = { id: string; tenant: string | null; amountMinor: string; currency: string; at: string; reason: string;
  /** R10-PAY-SHOT-HIST / MGT-156-AC6: this viewer may see the report's screenshot (B-086 'history' rules). */
  screenshot?: boolean;
  /** PLT-55-AC16: the tenant didn't get this result by LINE. */
  lineNote?: string;
  /** OWN-38-AC9: role captured at the decision, not the actor's current role. */
  actor?: { role: "admin" | "manager" | "accountant" | "owner"; name: string } };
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

type HistoryDeps = { transaction?: typeof tx; shots?: (orgId: string) => Promise<boolean>; listed?: typeof screenshotListed; notes?: typeof paymentLineNotes };
export async function rejectedReportHistory(input: Session, leaseId: string, month: string, deps: HistoryDeps = {}): Promise<RejectedHistory> {
  try {
    const session = await guardEffectiveSession(input, "pay.record");
    if (session.kind !== "staff" || session.needsSandbox || !can(session, "pay.record")) return { state: "forbidden" };
    if (!isUuid(leaseId) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { state: "ready", lines: [] };
    const lines = await (deps.transaction ?? tx)(session.userId, client => withEffectiveReadAuthority(client, session, "pay.record", async () => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      const rows = (await client.query<RejectedHistoryLine>(REJECTED_HISTORY_SQL, [session.orgId, leaseId, `${month}-01`, REJECTED_HISTORY_LIMIT])).rows;
      if (rows.length && (await client.query<{present:boolean}>("SELECT to_regprocedure('app.b062_rejected_actors(uuid,text,uuid[])') IS NOT NULL AS present")).rows[0]?.present === true) {
        // The private gateway reads only flag metadata while OFF and performs
        // its own staff/effective permission check before reading attribution.
        const actors = (await client.query<{payment_id:string;actor_role:NonNullable<RejectedHistoryLine["actor"]>["role"];actor_name:string|null}>(
          "SELECT payment_id::text,actor_role,actor_name FROM app.b062_rejected_actors($1,$2,$3)",
          [session.orgId,session.environment,rows.map(row => row.id)])).rows;
        for (const row of rows) {
          const actor=actors.find(a => a.payment_id===row.id);
          if (actor?.actor_name) row.actor={role:actor.actor_role,name:actor.actor_name};
        }
      }
      return rows;
    }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
    // The screenshot (MGT-156-AC6: a rejected report keeps its image) only while tenant_payment_screenshots is ON, under
    // B-086's own read rules; a failed check shows the entry without it.
    if (lines.length && await (deps.shots ?? screenshotsEnabledForOrg)(session.orgId)) {
      for (const line of lines) line.screenshot = await (deps.listed ?? screenshotListed)(session, line.id).catch(() => false);
    }
    const notes = await (deps.notes ?? paymentLineNotes)(input, lines.map(line => line.id));
    for (const line of lines) if (notes.has(line.id)) line.lineNote = notes.get(line.id);
    return { state: "ready", lines };
  } catch (error) {
    if (error instanceof FlowError && error.key === "errors.forbidden") return { state: "forbidden" };
    logServerError("b169_rejected_history", error);
    return { state: "unavailable" };
  }
}
