import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { tx } from "./db";
import { FlowError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";
import { asService } from "./b109b-run-split";
import { REJECTED_LINES_SQL, REJECTED_LOG_LEASES_SQL, SAME_LOG_LEASES_SQL } from "./b3-money-month";

/**
 * B-117 staff money-page row lines (not flag-gated: readers show B-117 states truthfully whatever the flag, PR-061 a) (TEN-53-AC9b R10-PAY-WD-ROW; TEN-53-AC8 Q35 R10-PAY-EDITED), read for the bills and reports the
 * money page already shows. Read-only, as the signed-in staff member (RLS) in one repeatable-read snapshot:
 *  - withdrawn: per lease, when the tenant withdrew the report attributed to this month's row, for 7 days or until a later
 *    report affirmatively attributed to that same row. The captures are not readable by app roles, so after the same
 *    has_role admission as the bill reader the call switches to service_role for ONE call to the service-only, admission-
 *    checked app.b117_withdrawn_notices, then back (precedent: tenant-payment-history.ts, the audit projection).
 *  - edited: per pending report that replaced an earlier one, when the tenant edited it (the old row's tenant_changed_at).
 */
export type MoneyChangeLines = { withdrawn: Record<string, string>; edited: Record<string, string>;
  /** MGT-169-AC3: per lease, when its report was not accepted (REJECTED_LINES_SQL; temporary). Present only when asked for. */
  rejected?: Record<string, string>;
  /** MGT-169-AC3: leases whose rows keep a 看紀錄 of rejected reports (REJECTED_LOG_LEASES_SQL; stays). Only when asked for. */
  rejectedLog?: string[] };
type Deps = { v3?: (orgId: string) => Promise<boolean>; transaction?: typeof tx; now?: () => Date };
const iso = `to_char($X AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function moneyMonthChangeLines(session: Session, input: { month: string; reportIds: string[]; rejected?: boolean }, deps: Deps = {}): Promise<MoneyChangeLines> {
  const empty: MoneyChangeLines = { withdrawn: {}, edited: {} };
  if (!(await (deps.v3 ?? brandV3ReadForOrg)(session.orgId))) return empty;
  const admitted = await guardEffectiveSession(session, "stmt.view");
  assertPerm(admitted, "stmt.view");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month) || !input.reportIds.every(isUuid)) throw new Error("Invalid change-line input");
  const now = (deps.now ?? (() => new Date()))().toISOString();
  return (deps.transaction ?? tx)(admitted.userId, async client => withEffectiveReadAuthority(client, admitted, "stmt.view", async () => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    const staff = await client.query<{ ok: boolean | null }>("SELECT app.has_role($1::uuid, '{admin,manager,accountant}'::org_role[]) AS ok", [admitted.orgId]);
    if (staff.rows[0]?.ok !== true) throw new FlowError("errors.forbidden");
    await client.query("SET LOCAL ROLE service_role");
    const notices = await client.query<{ lease_id: string; at: string }>(
      `SELECT n.lease_id::text, ${iso.replace("$X", "n.withdrawn_at")} AS at FROM app.b117_withdrawn_notices($1::uuid,$2::uuid,$3::text,$4::uuid,$5::date,$6::timestamptz) n`,
      [admitted.orgId, admitted.liveOrgId, admitted.environment, admitted.sessionId, `${input.month}-01`, now]);
    await client.query("SET LOCAL ROLE authenticated");
    const edited = input.reportIds.length ? await client.query<{ id: string; at: string }>(
      `SELECT q.id::text, ${iso.replace("$X", "r.tenant_changed_at")} AS at FROM public.payments q
         JOIN public.payments r ON r.org_id = q.org_id AND r.id = q.replaces_payment_id AND r.status = 'replaced'
        WHERE q.org_id = $1::uuid AND q.id = ANY($2::uuid[]) AND q.status = 'submitted'`, [admitted.orgId, input.reportIds]) : { rows: [] };
    const lines: MoneyChangeLines = { withdrawn: Object.fromEntries(notices.rows.map(r => [r.lease_id, r.at])), edited: Object.fromEntries(edited.rows.map(r => [r.id, r.at])) };
    if (input.rejected !== true) return lines;
    const rejected = await client.query<{ lease_id: string; at: string }>(REJECTED_LINES_SQL, [admitted.orgId, `${input.month}-01`]);
    const logs = await client.query<{ lease_id: string }>(REJECTED_LOG_LEASES_SQL, [admitted.orgId, `${input.month}-01`]);
    const same = await asService(client, async () => (await client.query<{ lease_id: string }>(SAME_LOG_LEASES_SQL, [admitted.orgId, `${input.month}-01`])).rows);
    return { ...lines, rejected: Object.fromEntries(rejected.rows.map(r => [r.lease_id, r.at])), rejectedLog: [...new Set([...logs.rows, ...same].map(r => r.lease_id))] };
  }), requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
}
