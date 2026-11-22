import { randomUUID } from "node:crypto";
import { Suspense, type ReactNode } from "react";
import { notFound } from "next/navigation";
import { VendorLineMatchEntry } from "@/components/v3/vendor/line-match-entry";
import { VendorTokenShell } from "@/components/v3/vendor/token-shell";
import { EstimateReadError, EstimateSkeleton, VendorEstimateView } from "@/components/v3/vendor/vendor-estimate";
import { resolveVendorNotificationEntry } from "@/components/notification-center-entry";
import { makeT } from "@/i18n";
import type { Locale } from "@/i18n";
import { loadVendorCase, vendorCaseStage } from "@/server/b105-vendor-case";
import { loadVendorEstimateView } from "@/server/b066-estimate-versions";
import { vendorLineEntryEnabled } from "@/server/line/vendor-entry";
import { requestPrefs } from "@/server/session";
import { loadVendorJob } from "@/server/vendor-repair";
import { vendorTokenBrand } from "@/server/vendor-token-brand";
import { estimateProps } from "@/lib/b066-estimate-props";

/** Returned when the 3.0 page has nothing approved to draw (a superseded own version, Q3s): keep the legacy page. */
export const LEGACY = Symbol("legacy");

/**
 * B-066 3.0 estimate page, reached only after the V3J probe answered true (design note r3.1 §4.1 step 3). The same
 * chain as photos/page.tsx; after the positive probe a failure never falls back to legacy (positive-admission rule).
 */
export async function renderEstimateV3(token: string, compose: boolean) {
  const job = await loadVendorJob(token);
  if (!job?.vendorLink?.sharingApproved || job.vendorLink.capability === "invalid") notFound();
  const brand = await vendorTokenBrand(token, true);
  if (!brand) notFound();
  const loaded = await loadVendorCase(token);
  if (!loaded) notFound();
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const heading = [brand.property, job.title].filter(Boolean).join("・") || t("i_vendor_page_title");
  let body: ReactNode;
  if (loaded.state === "unavailable") body = <EstimateReadError locale={prefs.locale} heading={heading} />;
  else {
    const stage = vendorCaseStage(loaded.value);
    if (stage === "accept" || stage === "declined" || stage === "closed" || !loaded.value.estimates) notFound();
    if (loaded.value.estimate?.state === "superseded") return LEGACY;
    body = <Suspense fallback={<EstimateSkeleton />}>
      <EstimateBody token={token} locale={prefs.locale} heading={heading} compose={compose} />
    </Suspense>;
  }
  const notification = await resolveVendorNotificationEntry(token);
  const loginEntry = await vendorLineEntryEnabled(token, true) ? <VendorLineMatchEntry token={token} /> : null;
  return <VendorTokenShell locale={prefs.locale} context={brand} notificationHref={notification?.href ?? null} loginEntry={loginEntry}
    title={job.title} address={job.address} window={job.window} status="" reported={false} canReport={false}
    caseView={body}>{null}</VendorTokenShell>;
}

/** Re-reads the context after admission and decodes it strictly; any failure is est-error, never a guessed state. */
async function EstimateBody({ token, locale, heading, compose }: { token: string; locale: Locale; heading: string; compose: boolean }) {
  let props;
  try {
    const view = await loadVendorEstimateView(token);
    if (!view) throw new Error("Estimates no longer admitted");
    props = estimateProps(view);
  } catch {
    return <EstimateReadError locale={locale} heading={heading} />;
  }
  return <VendorEstimateView locale={locale} token={token} heading={heading} compose={compose} requestId={randomUUID()} {...props} />;
}
