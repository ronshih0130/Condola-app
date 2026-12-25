// Spec-Change: Brand 4.0 (hub wave6 BUILD-ORDER B1) — the create-lease host draws the 4.0 pages for a company with `brand_v4`.
// Only these two additions, once each; without the switch the host is byte for byte what the older pins compare.
// B6: the vendor's job page hands the same case view a second drawing. An entry is an addition, or [what is there, what was there].
const edits: Record<string, readonly (string | readonly [string, string])[]> = {
  "src/app/v/[token]/page.tsx": [
    "import { vendorJobDrawV4 } from \"@/components/v4/vendor-job-route\";\n",
    "    // Brand 4.0, the company's own switch: the same case view, drawn differently.\n    const draw = tokenBrand.brandV4 ? await vendorJobDrawV4({ locale: prefs.locale, token, brand: tokenBrand, place: job.place, open: stage === \"open\",\n      line: lineSection, lineDone: <VendorLineDone locale={prefs.locale} line={line} returned={lineReturned} /> }) : undefined;\n",
    ["<VendorCaseView draw={draw} locale={prefs.locale} token={token} heading={heading} sharedDescription", "<VendorCaseView locale={prefs.locale} token={token} heading={heading} sharedDescription"],
    [": <VendorCaseView draw={draw} locale", ": <VendorCaseView locale"],
  ],
  "src/app/m/leases/new/page.tsx": [
    "import { LeaseNewV4 } from \"@/components/v4/lease-new\";\nimport { pageBrandV4 } from \"@/server/brand-v4\";\n",
    "  if (await pageBrandV4(session.orgId)) {\n    return <>\n      {/* eslint-disable-next-line @next/next/no-css-tags */}\n      {wizardSigningOn ? <link rel=\"stylesheet\" href=\"/brand/v3/esign.css\" /> : null}\n      <LeaseNewV4 rooms={rooms} initialRoomId={params.roomId} initialTenantId={initialTenantId} roomFixed={Boolean(params.roomId)} wizardSigningOn={wizardSigningOn} invitationEmailEnabled={realEmailLaneEnabled(session.orgId, process.env)}\n        v3 tenants={tenants} firmLocale={firm.defaultLocale} showLine={showDemoLineCopy(session.environment)} callingCode={country.callingCode} billingEnabled={billingEnabled} notice={<ErrorBanner t={t} error={params.error} />} />\n    </>;\n  }\n",
  ],
};
export function withoutBrandV4HostEdits(file: string, text: string) {
  return (edits[file] ?? []).reduce<string>((out, edit) => {
    const [added, was] = typeof edit === "string" ? [edit, ""] : edit;
    if (out.split(added).length - 1 !== 1) throw new Error(`Brand 4.0 host edit must apply exactly once: ${file}`);
    return out.replace(added, () => was);
  }, text);
}
