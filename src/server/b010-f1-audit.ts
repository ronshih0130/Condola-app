import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { logServerError } from "./errors";
import { requireOrgScope } from "./org-guard";
import { can } from "./perms";
import type { Session } from "./types";

type ProxyAuditRow = {
  payment_id: string; lease_id: string; owner_name: string; actor_id: string;
  actor_role: "admin" | "manager" | "accountant" | null; actor_name: string | null;
  confirmed_at: string; allocated: boolean;
};
export type ProxyMoneyAudit = { byLease: Record<string, ProxyAuditRow[]>; doneOwner?: string };

/** AC10: derive both the row evidence and toast from persisted confirmations, not URL-provided names. */
export async function proxyMoneyAudit(session: Session, leases: string[], month: string, done?: string): Promise<ProxyMoneyAudit | undefined> {
  if (session.kind !== "staff" || session.needsSandbox || !can(session, "pay.record")) return;
  const doneId = done?.toLowerCase();
  try {
    const admitted = await guardEffectiveSession(session, "pay.record");
    if (admitted.kind !== "staff" || admitted.needsSandbox || !can(admitted, "pay.record")) return;
    return await tx(admitted.userId, async c => withEffectiveReadAuthority(c, admitted, "pay.record", async () => {
      await c.query("SET LOCAL statement_timeout = '2s'");
      const available = (await c.query<{ present: boolean }>(
        "SELECT to_regprocedure('app.b010_f1_proxy_audit(uuid,text,uuid[],date,uuid)') IS NOT NULL AS present")).rows[0]?.present;
      if (!available) return;
      const rows = (await c.query<ProxyAuditRow>(
        "SELECT payment_id::text,lease_id::text,owner_name,actor_id::text,actor_role,actor_name,confirmed_at::text,allocated FROM app.b010_f1_proxy_audit($1,$2,$3,$4,$5)",
        [admitted.orgId, admitted.environment, leases, `${month}-01`, doneId ?? null])).rows;
      if (!rows.length) return;
      const result: ProxyMoneyAudit = { byLease: {} };
      for (const row of rows) {
        if (row.allocated && leases.includes(row.lease_id) && row.actor_role && row.actor_name) (result.byLease[row.lease_id] ??= []).push(row);
        if (row.payment_id === doneId && row.actor_id === admitted.userId) result.doneOwner = row.owner_name;
      }
      return result;
    }), requireOrgScope(admitted), { isolation: "repeatable read", readOnly: true });
  } catch (error) {
    logServerError("b010_f1_audit", error);
  }
}
