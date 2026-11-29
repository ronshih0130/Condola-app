import type { Client } from "pg";

export function sortSwitchContexts<T extends { staff: boolean; persona: string; org_id: string; company: string; sample?: boolean }>(rows: T[], currentOrg?: string) {
 const order: Record<string, number> = { tenant: 1, owner: 2, vendor: 3 };
 return [...rows].sort((a, b) => (a.sample ? 4 : a.staff ? 0 : order[a.persona]) - (b.sample ? 4 : b.staff ? 0 : order[b.persona])
  || Number(b.org_id === currentOrg) - Number(a.org_id === currentOrg) || a.company.localeCompare(b.company) || a.persona.localeCompare(b.persona));
}
/** Same live memberships feed the server's first-open count and the SH-SWITCH rows. */
export async function lineStaffContexts(c: Client, userId: string) {
 return (await c.query<{ org_id: string; persona: string; company: string; sample_allowed: boolean }>(`SELECT m.org_id,m.role::text persona,o.name company,
  (m.role IN ('admin','manager','accountant') AND NOT EXISTS(SELECT 1 FROM app.b017_assignments a WHERE a.org_id=m.org_id AND a.user_id=m.user_id AND a.role_id IS NOT NULL)) sample_allowed
  FROM org_members m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=$1 AND m.status='active' AND o.environment='live'
  ORDER BY o.name,m.role`, [userId])).rows;
}
