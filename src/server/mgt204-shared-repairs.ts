import { tx } from "./db";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { requireOrgScope } from "./org-guard";
import type { Session } from "./types";

/** PLT-60-AC14f-4: what a tenant gets of a repair that belongs to somebody else on the same lease. */
export type SharedRepair = {
  repairCategory: string | null; category: string; status: string; completedOn: string | null; visitAt: string | null; timezone: string;
};

/** The database decides whose repair it is and returns only these columns: no id, so nothing here can be opened. */
export async function tenantSharedRepairs(session: Session, leaseId: string, visitsOn: boolean): Promise<SharedRepair[]> {
  session = await guardEffectiveSession(session, null);
  if (session.kind !== "tenant") return [];
  return tx(session.userId, async client => (await client.query<SharedRepair>(
    `SELECT repair_category AS "repairCategory", category, status, completed_on AS "completedOn",
            to_char(visit_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "visitAt", timezone
       FROM app.mgt204_shared_repairs($1::uuid, $2::uuid, $3::boolean)`, [session.orgId, leaseId, visitsOn])).rows,
    requireOrgScope(session), { readOnly: true });
}
