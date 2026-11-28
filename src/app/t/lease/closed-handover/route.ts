import { readSession } from '@/server/session';
import { requireCurrentConsent } from '@/server/consent-gate';
import { brandV3EnabledForOrg } from '@/server/brand-v3';
import { tenantIntentEnabledForOrg } from '@/server/b089-tenant-intent';
import { guardEffectiveSession } from '@/server/b017-custom-role-governance';
import { tenantLatestClosedLeaseForHandover } from '@/server/tenant-lease-history';
import { tenantLeases } from '@/server/queries';
import { assertTenantHandoverAdmitted } from '@/server/handover';
import { landingResponse } from '@/server/b064-notification-landing';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };
const empty = () => landingResponse({ location: '/t/lease' }, headers);

/** TEN-58 DS-2: server-selected closed lease only. Never consume request input or mutate the session. */
export async function GET() {
  let current;
  try { current = await readSession(); } catch { return empty(); }
  if (!current) return empty();
  // Consent first, like every other flag-gated tenant entry; then flags (B-073: failed lookups are OFF).
  let denied;
  try { denied = await requireCurrentConsent(current, 'api'); } catch { return empty(); }
  if (denied) return empty();
  try {
    if (!await brandV3EnabledForOrg(current.orgId) || !await tenantIntentEnabledForOrg(current.orgId)) {
      return new Response(null, { status: 404, headers });
    }
  } catch { return new Response(null, { status: 404, headers }); }
  try {
    if (current.kind !== 'tenant') return empty();
    const session = await guardEffectiveSession(current, null);
    const latest = await tenantLatestClosedLeaseForHandover(session);
    if (latest.state !== 'ready' || !latest.leaseId) return empty();
    // Same current-lease source as selectedLease(), without its multi-lease redirect/fallback.
    if ((await tenantLeases(session)).length !== 0) return empty();
    // Validate the proposed server selection before emitting any cookie. The destination repeats admission.
    await assertTenantHandoverAdmitted({ ...session, leaseId: latest.leaseId }, latest.leaseId);
    return landingResponse({ location: `/t/handover/${latest.leaseId}`, leaseCookie: latest.leaseId }, headers);
  } catch { return empty(); }
}
