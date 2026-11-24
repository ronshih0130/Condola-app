import { brandV2Enabled } from "./brand-v2";

/**
 * B-005 S1 (design note r3 B2): the 3.0 answer for an invitation's organization, from the two
 * `feature_flags` values the describe SELECT already returns. Exactly the rule of
 * `brandV3ReadForOrg` (`brand-v3.ts`): effective v2 (env `BRAND_V2` exactly "true", or the org's
 * `brand_v2` JSON true) and the org's `brand_v3` JSON true. A missing or malformed org `brand_v2`
 * does not override env v2; a missing or malformed `brand_v3` is always off. Pure, no DB call.
 */
export function inviteBrandV3(
  flags: { v2: unknown; v3: unknown },
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (brandV2Enabled(env) || flags.v2 === true) && flags.v3 === true;
}
