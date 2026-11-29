import { cache } from 'react';
import { headers } from 'next/headers';
import { brandV3EnabledForOrg } from './brand-v3';
import { query } from './db';
import { getSession } from './session';

/**
 * B-071 S2 (design r2 §6, OQ-2) lane selection for `/m/leases/[id]/renewal`, its entry and its layout branch.
 * Presentation only: no request input, identity or business data is read and no authority is granted. Every B-071
 * read/write still runs app.b071_admission (scope, consent, strict flags, native/effective authority) itself.
 *
 * | lease_renewal (strict org + platform allowlist) | effective brand_v3 | lane |
 * | OFF / missing / malformed / lookup failure       | any                | off → host 404, no entry |
 * | ON                                               | OFF / failure      | legacy (its own gate and authority, unchanged) |
 * | ON                                               | ON                 | v3 (B-071 supersedes legacy) |
 */
export type RenewalLane = 'off' | 'legacy' | 'v3';

/** Same strict predicate as app.b071_enabled and the legacy renewal-comparison gate (every allowlist entry a UUID string). */
export const LEASE_RENEWAL_FLAG_SQL = `SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='lease_renewal'
 WHERE o.id=$1 AND o.feature_flags->'lease_renewal'='true'::jsonb AND f.value->'enabled'='true'::jsonb
   AND jsonb_typeof(f.value->'allowed_org_ids')='array'
   AND CASE WHEN jsonb_typeof(f.value->'allowed_org_ids')='array' THEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f.value->'allowed_org_ids') AS item(value)
     WHERE jsonb_typeof(item.value)<>'string' OR (item.value #>> '{}') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') ELSE false END
   AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) AS on`;
const ORG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readRenewalLane(orgId: string): Promise<RenewalLane> {
  if (!ORG.test(orgId ?? '')) return 'off';
  let renewal: boolean;
  try { renewal = (await query<{ on: boolean }>(LEASE_RENEWAL_FLAG_SQL, [orgId])).rows[0]?.on === true; }
  catch { renewal = false; }
  if (!renewal) return 'off';
  // brandV3EnabledForOrg never rejects: a failed brand lookup is the legacy lane, which keeps its own positive gate.
  return await brandV3EnabledForOrg(orgId) ? 'v3' : 'legacy';
}
/** One decision per request (react cache), shared by layout, page, entry and actions. */
export const renewalLane = cache(readRenewalLane);

/** Static route identity: the renewal subtree, matched on the middleware-set path, never on the lease id. */
export const RENEWAL_ROUTE = /^\/m\/leases\/[^/]+\/renewal\/?$/;

/**
 * Design r2 §6: the parent `[id]/layout.tsx` reads params, e-sign availability and lease data. For the renewal
 * subtree, decide the lane first: off and v3 return the page alone, before any params or lease read; only the
 * legacy lane keeps today's layout behaviour unchanged.
 */
export async function renewalLayoutBypass(): Promise<boolean> {
  const path = (await headers()).get('x-pathname') || '';
  if (!RENEWAL_ROUTE.test(path)) return false;
  const session = await getSession();
  return await renewalLane(session.orgId) !== 'legacy';
}
