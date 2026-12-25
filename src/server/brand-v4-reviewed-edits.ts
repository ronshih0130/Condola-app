// Spec-Change: Brand 4.0 (hub wave6 BUILD-ORDER B1) — the create-lease host draws the 4.0 pages for a company with `brand_v4`.
// Only these two additions, once each; without the switch the host is byte for byte what the older pins compare.
const edits: Record<string, readonly string[]> = {
  "src/app/m/leases/new/page.tsx": [
    "import { LeaseNewV4 } from \"@/components/v4/lease-new\";\nimport { pageBrandV4 } from \"@/server/brand-v4\";\n",
    "  if (await pageBrandV4(session.orgId)) {\n    return <>\n      {/* eslint-disable-next-line @next/next/no-css-tags */}\n      {wizardSigningOn ? <link rel=\"stylesheet\" href=\"/brand/v3/esign.css\" /> : null}\n      <LeaseNewV4 rooms={rooms} initialRoomId={params.roomId} initialTenantId={initialTenantId} roomFixed={Boolean(params.roomId)} wizardSigningOn={wizardSigningOn} invitationEmailEnabled={realEmailLaneEnabled(session.orgId, process.env)}\n        v3 tenants={tenants} firmLocale={firm.defaultLocale} showLine={showDemoLineCopy(session.environment)} callingCode={country.callingCode} billingEnabled={billingEnabled} notice={<ErrorBanner t={t} error={params.error} />} />\n    </>;\n  }\n",
  ],
};
export function withoutBrandV4HostEdits(file: string, text: string) {
  return (edits[file] ?? []).reduce((out, added) => {
    if (out.split(added).length - 1 !== 1) throw new Error(`Brand 4.0 host edit must apply exactly once: ${file}`);
    return out.replace(added, "");
  }, text);
}
