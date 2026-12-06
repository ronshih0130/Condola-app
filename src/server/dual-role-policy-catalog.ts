// DR-1 AC4 / q9-impact R1,R5: keep pre-existing catalog snapshots pinned,
// and verify the ONLY allowed additive policies independently, including their expressions.
import assert from "node:assert/strict";
import type { Client } from "pg";

export async function assertDualRoleFloors(db: Pick<Client, "query">, table: string, expected: string[]) {
  const rows = (await db.query<{ name: string; permissive: boolean; roles: string[]; command: string; using: string; check: string }>(`
    SELECT p.polname name,p.polpermissive permissive,
      ARRAY(SELECT r.rolname::text FROM unnest(p.polroles) x(oid) LEFT JOIN pg_roles r ON r.oid=x.oid ORDER BY 1) roles,
      p.polcmd command,pg_get_expr(p.polqual,p.polrelid) AS using,pg_get_expr(p.polwithcheck,p.polrelid) AS check
    FROM pg_policy p WHERE p.polrelid=$1::regclass AND p.polname LIKE 'dual_role_%' ORDER BY p.polname`, [table])).rows;
  assert.deepEqual(rows.map(r => r.name), [...expected].sort(), `${table}: exact additive floor set`);
  const flat = (s: string) => s.replace(/::text|[()\s]/g, "");
  for (const row of rows) {
    assert.equal(row.permissive, false); assert.deepEqual(row.roles, ["authenticated"]); assert.equal(row.command, "*");
    const expression = row.name === "dual_role_member_floor" ? "NOT app.dual_role_tenant_request()"
      : row.name === "dual_role_profile_floor" ? "NOT app.dual_role_tenant_request() OR id=auth.uid()"
      : `NOT app.dual_role_tenant_request() OR ${row.name === "dual_role_organization_floor" ? "id" : "org_id"}::text=current_setting('app.active_org_id',true)`;
    assert.equal(flat(row.using), flat(expression), table);
    assert.equal(flat(row.check), flat(expression), table);
  }
}
