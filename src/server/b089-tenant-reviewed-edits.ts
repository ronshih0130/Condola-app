/** TEN-57 S2: reverse only the gated no-lease copy branch to prove the fixed pre-S2 source. */
export function withoutB089TenantLeasePageEdits(text: string) {
  const edits = [
    ['', 'import { tenantIntentEnabledForOrg } from "@/server/b089-tenant-intent";\n'],
    ['', 'import { tenantEndedLeaseList, type TenantEndedLeaseSummary } from "@/server/tenant-lease-history";\n'],
    ['', 'import { B089_COPY } from "@/i18n/lanes/brand-v3-b089";\n'],
    ['', '  const intentEnabled = v3 && await tenantIntentEnabledForOrg(current.orgId);\n'],
    ['import { TenantLeaseV3Route } from "@/components/v3/tenant/lease-route";\n', 'import { TenantLeaseHandoverOnly, TenantLeaseV3Route } from "@/components/v3/tenant/lease-route";\n'],
    ['', "  // DS-2: the current picker omits ended leases and a single-lease tenant has no selection cookie.\n  // History is tenant-authorized but paged by UUID; compare dates across every page.\n  if (intentEnabled && !lease) {\n    try {\n      let latest: TenantEndedLeaseSummary | undefined;\n      let cursor: string | undefined;\n      const rank = (item: TenantEndedLeaseSummary) => [item.endsOn ?? item.startsOn, item.startsOn, item.leaseId].join(\"/\");\n      do {\n        const history = await tenantEndedLeaseList(session, cursor);\n        if (history.state !== \"ready\") return <p>{B089_COPY.noLease}</p>;\n        for (const item of history.items) if (!latest || rank(item) > rank(latest)) latest = item;\n        cursor = history.nextCursor ?? undefined;\n      } while (cursor);\n      if (latest) return <TenantLeaseHandoverOnly session={session} leaseId={latest.leaseId} />;\n    } catch { return <p>{B089_COPY.noLease}</p>; }\n  }\n"],
    ['  if (!lease) return <p>{t("i_empty")}</p>;', '  if (!lease) return <p>{intentEnabled ? B089_COPY.noLease : t("i_empty")}</p>;'],
    ['  if (v3) return <TenantLeaseV3Route session={session} leaseId={lease.lease_id} />;', '  if (v3) return <TenantLeaseV3Route session={session} leaseId={lease.lease_id} {...(intentEnabled ? { intentEnabled: true } : {})} />;'],
  ] as const;
  return edits.reduce((out, [from, to]) => {
    if (out.split(to).length !== 2) throw new Error('B-089 lease entry edit must apply exactly once: '+to);
    return out.replace(to, from);
  },text);
}
