import { renewalDiff, type RenewalTerms } from '../../../lib/renewal-comparison';

/**
 * TEN-57 AC4: consume current terms and a durable proposal only after the
 * server has authorized the tenant to see that proposal. B-071's staff-only
 * unsaved comparison input must never be passed here. S1's proposal is null
 * today; no proposal or tenant-visible comparison is fabricated.
 */
export function adaptTenantRenewalComparison(current: RenewalTerms, authorizedDurableProposal: RenewalTerms | null) {
  if (!authorizedDurableProposal) return null;
  return { current, proposed: authorizedDurableProposal, changed: renewalDiff(current, authorizedDurableProposal) };
}
