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
  // B7: the owner's home draws the 4.0 page after every redirect, from the reads of 3.0 and, for one row, the list of reports that 月報 reads.
  "src/app/o/page.tsx": [
    "import { OwnerHomeV4 } from \"@/components/v4/owner-home\";\nimport { OwnerReportRowV4, OwnerUnitsV4 } from \"@/components/v4/owner-units\";\nimport { pageBrandV4 } from \"@/server/brand-v4\";\n",
    "  if (await pageBrandV4(session.orgId)) return <>\n    {(await cookies()).get(joined)?.value === session.orgId ? <LineJoinNotice cookieName={joined} company={privacy.name} locale={session.locale} /> : null}\n    {landing.kind === \"parent\" ? landing.notice : null}\n    {/* The estimate panel, the renewal question and the waiting summary keep their 3.0 sheets. */}\n    {/* eslint-disable-next-line @next/next/no-css-tags -- as below */}\n    <link rel=\"stylesheet\" href=\"/brand/v3/ticket-relay.css\" />\n    {/* eslint-disable-next-line @next/next/no-css-tags -- as below */}\n    {renewal.state === \"ready\" ? <link rel=\"stylesheet\" href=\"/brand/v3/owner-renewal.css\" /> : null}\n    {/* eslint-disable-next-line @next/next/no-css-tags -- as below */}\n    {overview ? <link rel=\"stylesheet\" href=\"/brand/v3/owner-overview.css\" /> : null}\n    {/* The same readers as below. The homes stand here in both cases: with 總覽 they were read above for the summary. */}\n    <OwnerHomeV4 name={session.name} locale={session.locale} state={state} estimate={typeof estimate === \"string\" ? estimate : undefined}\n      payments={payments} payment={typeof params.payment === \"string\" ? params.payment : undefined} renewal={renewal} firm={privacy.name} {...await OwnerSigningHome3(session)}\n      overviewHref={overview ? OWNER_OVERVIEW_HREF : undefined} report={<OwnerReportRowV4 session={session} />}\n      units={state.status === \"ready\" ? <><OwnerUnitsV4 result={listed ?? await ownerUnits(session)} locale={session.locale} calendar={session.calendar} anchorProperty={landing.kind === \"parent\" ? landing.property : undefined}\n        summary={overview ? <Suspense fallback={<OwnerSummaryLoading />}><OwnerSummaryRow session={session} units={listed} /></Suspense> : undefined} /><OwnerSettlementCard session={session} /></> : undefined} />\n  </>;\n",
  ],
  // A2: 規則與資料 counts the running leases, so the settings read can also hand back their status. Without `withStatus` the answer is what it was;
  // the tenant's read in the same file isn't touched.
  "src/server/payee.ts": [
    ["payee_bank_account_id: string | null; label?: string; status?: string }[] };", "payee_bank_account_id: string | null; label?: string }[] };"],
    "/** `withStatus`: Brand 4.0 counts the leases, so it needs to know which ones are active. Today's page gets what it always got. */\n",
    ["payeeSettings(session: Session, withStatus = false)", "payeeSettings(session: Session)"],
    ["client.query<{ id: string; label: string; status: string }>(", "client.query<{ id: string; label: string }>("],
    [" AS label, l.status::text\n", " AS label\n"],
    ["labels.rows.map(lease => [lease.id, lease])", "labels.rows.map(lease => [lease.id, lease.label])"],
    ["label: byId.get(lease.id)?.label, ...(withStatus ? { status: byId.get(lease.id)?.status } : {})})", "label: byId.get(lease.id)})"],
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
