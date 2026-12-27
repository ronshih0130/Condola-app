/** B-062 (owner_home_v1, OWN-27 / OWN-33 / OWN-29-AC6): reverse only the exact gated host edits, once each, to restore
 * origin/main 135bb2ea. Also reverse the approved B-094 RO-RENEW R1 and MGT-176 host edits; everything else must be byte-identical to the base. */
// Spec-Change: MGT-176 — reverse the exact payee host edits before the unchanged B-062 proof.
export const M176_OWNER_LAYOUT_EDITS = [
    ["", "import { isOwnerPaymentPersona, ownerPaymentsEnabled } from \"@/server/b062-owner-payment-context\";\n"],
    [
      "",
      "import { m176Enabled } from \"@/server/mgt176-payee\";\n"
    ],
    [
      "",
      "  if ((path === \"/o/payee\" || path === \"/o/payee/\") && (!(await brandV3EnabledForOrg(session.orgId)) || !(await m176Enabled(session)))) return children;\n"
    ],
    [
      "Boolean(receiptTitle), decided, rules, overview)}",
      "Boolean(receiptTitle), decided, rules, overview, await m176Enabled(session), isOwnerPaymentPersona(session) && await ownerPaymentsEnabled(session))}"
    ],
] as const;
export function withoutM176OwnerLayoutEdits(text: string): string {
  return M176_OWNER_LAYOUT_EDITS.reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error("MGT-176 host edit must apply exactly once");
    return out.replace(after, before);
  }, text);
}

// Spec-Change: OWN-37-AC1 — reverse the exact edits that keep an earlier signing mail's target, before the same proof.
export const OWNER_MAIL_LAYOUT_EDITS = [
  ["import { getSession } from \"@/server/session\";\n",
    "import { getSession, readSession } from \"@/server/session\";\nimport { OWNER_SIGNING_MAIL_PATH, signingMailTarget } from \"@/lib/signing-mail\";\n"],
  ["", `  // OWN-37-AC1: a signing mail sent earlier (/o/leases/<lease>/esign?caseId&versionId) keeps its target through sign-in and consent.
  const request = await headers();
  const mail = signingMailTarget(request.get("x-signing-mail"), OWNER_SIGNING_MAIL_PATH);
  if (mail && !await readSession()) redirect(\`/login?next=\${encodeURIComponent(mail)}\`);
`],
  ["  const path = (await headers()).get(\"x-pathname\") || \"\";\n  await requireCurrentConsent(session, \"page\", path || \"/o\");\n",
    `  const path = request.get("x-pathname") || "";
  await requireCurrentConsent(session, "page", mail || path || "/o");
  // Whichever company is open: the route finds the signing's own company and asks that one's setting.
  if (mail) redirect(mail);
`],
] as const;
export function withoutOwnerMailLayoutEdits(text: string): string {
  return OWNER_MAIL_LAYOUT_EDITS.reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error("OWN-37 host edit must apply exactly once");
    return out.replace(after, () => before);
  }, text);
}

// Spec-Change: PLT-55-AC8 — reverse the exact edits that keep the reminder's payment, before the same proof.
export const OWNER_PAYMENT_LINK_LAYOUT_EDITS = [
  ["", "import { ownerPaymentLink } from \"@/lib/pay-link\";\n"],
  ["  if (mail && !await readSession()) redirect(`/login?next=${encodeURIComponent(mail)}`);\n",
    `  // So does a reminder's link to the payment to be confirmed.
  const kept = mail || ownerPaymentLink(request.get("x-pay-link"));
  if (kept && !await readSession()) redirect(\`/login?next=\${encodeURIComponent(kept)}\`);
`],
  ["mail || path || \"/o\"", "kept || path || \"/o\""],
] as const;
export function withoutOwnerPaymentLinkLayoutEdits(text: string): string {
  return OWNER_PAYMENT_LINK_LAYOUT_EDITS.reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error("PLT-55 host edit must apply exactly once");
    return out.replace(after, () => before);
  }, text);
}

// Spec-Change: PLT-74-AC9 — reverse the exact edits that give the owner's navigation the address of the LINE settings, before the same proof.
export const PLT74_OWNER_LAYOUT_EDITS = [
  ["", "import { notificationLineHref } from \"@/server/line/tenant-entry\";\n"],
  ["await ownerPaymentsEnabled(session))}", "await ownerPaymentsEnabled(session), await notificationLineHref(session.orgId, \"owner\"))}"],
] as const;

export function withoutPlt74LayoutEdits(text: string): string {
  return PLT74_OWNER_LAYOUT_EDITS.reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error("PLT-74 host edit must apply exactly once");
    return out.replace(after, () => before);
  }, text);
}

export const B062_HOST_BASE = "135bb2ea8da6cdfb2a2e280b0e9f440f070bbdda";
export const B062_HOST_EDITS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  "src/app/o/layout.tsx": [
    [
      "import { ownerRulesAvailable } from \"@/server/b094-owner-rules\";\n",
      "import { ownerRulesAvailable } from \"@/server/b094-owner-rules\";\nimport { ownerHomeV1EnabledForOrg, ownerOverviewLayoutBypass } from \"@/server/b062-owner-overview\";\n"
    ],
    [
      "",
      "  // B-062 (B-071 S2 precedent): static 總覽 route identity before any layout data read; OFF → the page alone (its 404).\n  if (await ownerOverviewLayoutBypass(session.orgId, path)) return children;\n"
    ],
    [
      "",
      "    // B-062 O-OVW: the 總覽 tab only while owner_home_v1 is on (brand_v3 is already on here); a failed read hides it.\n    const overview = await ownerHomeV1EnabledForOrg(session.orgId);\n"
    ],
    [
      "Boolean(receiptTitle), decided, rules)}",
      "Boolean(receiptTitle), decided, rules, overview)}"
    ]
  ],
  "src/app/o/page.tsx": [
    // Spec-Change: OWN-22: the owner's way to a sent settlement, below 「我的物件」.
    ["", 'import { OwnerSettlementCard } from "@/components/v3/topup/entry";\n'],
    ["", '    {/* OWN-22: the sent settlements stay with 「我的物件」. */}\n    {state.status === "ready" && !overview ? <OwnerSettlementCard session={session} /> : null}\n'],
    // Spec-Change: OWN-39-AC1: a next lease's state on 首頁, also while 總覽 holds 「我的物件」, in the owner's calendar.
    ["import { OwnerUnitsView } from", "import { OwnerUnitsView, shownNext } from"],
    ["", '  const listed = overview && state.status === "ready" ? await ownerUnits(session) : undefined;\n  const upcoming = listed?.state === "ready" ? listed.rows.filter(shownNext) : [];\n'],
    ["", '    {/* OWN-39-AC1: while 總覽 holds 「我的物件」, 首頁 still says how far a lease has come, for exactly those spaces. */}\n    {upcoming.length ? <OwnerUnitsView result={{ state: "ready", rows: upcoming }} locale={session.locale} calendar={session.calendar} /> : null}\n'],
    ["", " calendar={session.calendar}"],
    // Spec-Change: MGT-203-AC5: the signing cards come with their count, for the first line of 首頁.
    ['import { SigningHome3 } from', 'import { OwnerSigningHome3 } from'],
    // OWN-38-AC1…AC9: exact additional owner-payment host edits.
    ["", 'import { PaymentRecords } from "@/components/v3/owner/payment-records";\nimport { ownerPaymentRecords } from "@/server/b062-owner-payments";\nimport { ownerPaymentsEnabled, isOwnerPaymentPersona } from "@/server/b062-owner-payment-context";\nimport { ownerPendingPaymentsAction } from "@/server/b062-owner-payment-actions";\n'],
    ["", '  const paymentEnabled = isOwnerPaymentPersona(session) && await ownerPaymentsEnabled(session);\n  if (paymentEnabled && params.paymentRecords === "1") return <PaymentRecords locale={session.locale} rows={await ownerPaymentRecords(session)} />;\n  const payments = paymentEnabled ? await ownerPendingPaymentsAction(null, typeof params.payment === "string" ? params.payment : null) : undefined;\n'],
    ["", 'payments={payments} payment={typeof params.payment === "string" ? params.payment : undefined}\n      '],

    // Spec-Change: B-094 RO-RENEW R1, OWN-36-AC1…AC3 — reverse the exact renewal-only host additions first.
    [
      "",
      "import { ownerRenewalHome, maskOwnerRenewalTenants, type OwnerRenewalHome } from \"@/server/b094-owner-renewal\";\n"
    ],
    [
      "  const state = await ownerHomeEstimates(session);",
      "  const [state, renewal] = await Promise.all([\n    ownerHomeEstimates(session),\n    ownerRenewalHome(session).then(result => maskOwnerRenewalTenants(result, privacy.showName, displaySampleName))\n      .catch((): OwnerRenewalHome => ({ state: \"unavailable\" })),\n  ]);"
    ],
    [
      "",
      "    {/* eslint-disable-next-line @next/next/no-css-tags -- ready-only stylesheet, scoped to html[data-brand-v3] */}\n    {renewal.state === \"ready\" ? <link rel=\"stylesheet\" href=\"/brand/v3/owner-renewal.css\" /> : null}\n"
    ],
    [
      "",
      "renewal={renewal} "
    ],
    [
      "",
      "import { Suspense } from \"react\";\n"
    ],
    [
      "",
      "import { OWNER_OVERVIEW_HREF, OwnerSummaryLoading, ownerOverviewLandingHref } from \"@/components/v3/owner/overview\";\nimport { OwnerSummaryRow } from \"@/components/v3/o/overview/page\";\nimport { ownerHomeV1EnabledForOrg } from \"@/server/b062-owner-overview\";\n"
    ],
    [
      "",
      "import { cookies } from \"next/headers\";\nimport { redirect } from \"next/navigation\";\nimport { LineJoinNotice } from \"@/components/line-join-notice\";\nimport { joinedNoticeCookieName } from \"@/lib/cookie-names\";\n"
    ],
    [
      "",
      "  const joined = joinedNoticeCookieName();\n"
    ],
    [
      "",
      "    {(await cookies()).get(joined)?.value === session.orgId ? <LineJoinNotice cookieName={joined} company={privacy.name} locale={session.locale} /> : null}\n"
    ],
    [
      "",
      "  // B-062 (PENDING-RON PR-008 a): owner_home_v1 OFF, or a failed lookup, renders 首頁 exactly as before.\n  const overview = await ownerHomeV1EnabledForOrg(session.orgId);\n"
    ],
    [
      "",
      "  // B-062 OWN-29-AC6 / OWN-33-AC1: while 總覽 is live the property parent is 總覽, scrolled to that property's 我的物件.\n  if (overview && landing.kind === \"parent\") redirect(ownerOverviewLandingHref(params, landing.property));\n"
    ],
    [
      "",
      "    {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, scoped to html[data-brand-v3] */}\n    {overview ? <link rel=\"stylesheet\" href=\"/brand/v3/owner-overview.css\" /> : null}\n    {/* B-062 O-HOME / O-EMPTY / O-STATES: the summary row streams in (a skeleton with no amount meanwhile) and shows\n        only with data; 「看總覽」 on O-EMPTY while 總覽 is live (owner_home_v1). */}\n"
    ],
    [
      "firm={privacy.name} signing={await SigningHome3({ session })} />",
      "firm={privacy.name} {...await OwnerSigningHome3(session)} overviewHref={overview ? OWNER_OVERVIEW_HREF : undefined}\n      summary={overview ? <Suspense fallback={<OwnerSummaryLoading />}><OwnerSummaryRow session={session} units={listed} /></Suspense> : undefined} />"
    ],
    [
      "",
      "    {/* B-062 OWN-33-AC1/AC3: while 總覽 is live (owner_home_v1) 「我的物件」 sits below its cards and leaves 首頁. */}\n"
    ],
    [
      "{state.status === \"ready\" ? <OwnerUnitsView",
      "{state.status === \"ready\" && !overview ? <OwnerUnitsView"
    ]
  ]
};
export function withoutB062HostEdits(path: string, text: string): string {
  const edits = B062_HOST_EDITS[path];
  if (!edits) throw new Error(`No reviewed B-062 host edits for ${path}`);
  return edits.reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error("B-062 host edit must apply exactly once");
    return out.replace(after, before);
  }, text);
}
