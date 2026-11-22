import { brandV3EnabledForOrg } from "./brand-v3";
import { svc } from "./db";
import { isUuid } from "./repair-rules";

/**
 * B-057 / DO-1 item flags (design note D5, CEO 2026-11-21 16:55 PST: both default OFF, first ON needs a CEO GO).
 * - daily_ops_panel: the slim property / lease / repair lists and the lease, dispatch and progress drawers.
 * - daily_ops_pay_confirm: the pay-confirm drawer on the money month page (Class B, its own flag).
 * Same predicate as the B-059 gateways: org override === true AND platform_settings.<key> enabled === true AND
 * allowed_org_ids is an array containing the org. No platform_settings row is seeded, so a missing row is OFF.
 * Both are effective only on top of brand_v3. A failed lookup is OFF (fail closed). Nothing here writes.
 */
export const DAILY_OPS_FLAGS = ["daily_ops_panel", "daily_ops_pay_confirm"] as const;
export type DailyOpsFlag = (typeof DAILY_OPS_FLAGS)[number];

export const DAILY_OPS_FLAG_SQL = `SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key=$2
 WHERE o.id=$1 AND o.feature_flags->$2='true'::jsonb
   AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
   AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) AS on`;

/** The item predicate alone. A failed read THROWS. */
export async function dailyOpsFlagOn(orgId: string, key: DailyOpsFlag): Promise<boolean> {
  if (!isUuid(orgId) || !DAILY_OPS_FLAGS.includes(key)) return false;
  return svc(null, async client => (await client.query<{ on: boolean }>(DAILY_OPS_FLAG_SQL, [orgId, key])).rows[0]?.on === true);
}

type Lookups = {
  v3?: (orgId: string) => Promise<boolean>;
  item?: (orgId: string, key: DailyOpsFlag) => Promise<boolean>;
};

/** brand_v3 first, then the item flag. Any failure, or a missing org, is OFF. */
export async function dailyOpsEnabledForOrg(orgId: string | null | undefined, key: DailyOpsFlag, deps: Lookups = {}): Promise<boolean> {
  if (!orgId) return false;
  try {
    if (!(await (deps.v3 ?? brandV3EnabledForOrg)(orgId))) return false;
    return (await (deps.item ?? dailyOpsFlagOn)(orgId, key)) === true;
  } catch {
    return false;
  }
}

export const dailyOpsPanelEnabledForOrg = (orgId: string | null | undefined, deps: Lookups = {}) =>
  dailyOpsEnabledForOrg(orgId, "daily_ops_panel", deps);
export const dailyOpsPayConfirmEnabledForOrg = (orgId: string | null | undefined, deps: Lookups = {}) =>
  dailyOpsEnabledForOrg(orgId, "daily_ops_pay_confirm", deps);
