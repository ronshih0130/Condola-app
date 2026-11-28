/** TEN-57 S2: reverse only the gated no-lease copy branch to prove the fixed pre-S2 source. */
export function withoutB089TenantLeasePageEdits(text: string) {
  const edits = [
    ['', 'import { tenantIntentEnabledForOrg } from "@/server/b089-tenant-intent";\n'],
    ['', 'import { B089_COPY } from "@/i18n/lanes/brand-v3-b089";\n'],
    ['', '  const intentEnabled = v3 && await tenantIntentEnabledForOrg(current.orgId);\n'],
    ['import { TenantLeaseV3Route } from "@/components/v3/tenant/lease-route";\n', 'import { TenantLeaseHandoverOnly, TenantLeaseV3Route } from "@/components/v3/tenant/lease-route";\n'],
    ['', '  // The picker omits ended leases. Keep the selected lease\'s existing handover gate,\n  // which independently verifies the session, lease party, scope and handover flags.\n  if (intentEnabled && !lease && session.leaseId) return <TenantLeaseHandoverOnly session={session} leaseId={session.leaseId} />;\n'],
    ['  if (!lease) return <p>{t("i_empty")}</p>;', '  if (!lease) return <p>{intentEnabled ? B089_COPY.noLease : t("i_empty")}</p>;'],
    ['  if (v3) return <TenantLeaseV3Route session={session} leaseId={lease.lease_id} />;', '  if (v3) return <TenantLeaseV3Route session={session} leaseId={lease.lease_id} {...(intentEnabled ? { intentEnabled: true } : {})} />;'],
  ] as const;
  return edits.reduce((out, [from, to]) => {
    if (out.split(to).length !== 2) throw new Error('B-089 lease entry edit must apply exactly once: '+to);
    return out.replace(to, from);
  },text);
}
