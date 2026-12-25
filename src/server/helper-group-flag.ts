import { svc } from "./db";

/** The company flag of the LINE group helper. Missing, not exactly true, or a failed read is OFF. */
export async function helperGroupTestEnabledForOrg(orgId: string): Promise<boolean> {
  try {
    return await svc(null, async c => (await c.query<{ on: boolean }>(
      `SELECT coalesce(feature_flags->'helper_group_test'='true'::jsonb,false) AS "on" FROM organizations WHERE id=$1`, [orgId])).rows[0]?.on === true);
  } catch { return false; }
}
