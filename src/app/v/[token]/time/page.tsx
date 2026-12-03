import { notFound } from "next/navigation";
import { VendorLineMatchEntry } from "@/components/v3/vendor/line-match-entry";
import { VendorTokenShell } from "@/components/v3/vendor/token-shell";
import { CaseStyles } from "@/components/v3/vendor/vendor-case";
import { VendorVisitTimeForm } from "@/components/v3/vendor/vendor-visit-time";
import { loadVendorVisit } from "@/server/b095-vendor-visit";
import { VendorTimeCard } from "@/components/v3/vendor/vendor-done";
import { vendorCloseCopy } from "@/i18n/lanes/brand-v3-vendor-close";
import { loadVendorCase, vendorCaseStage } from "@/server/b105-vendor-case";
import { vendorTenantPhone } from "@/server/b098-vendor-phone";
import { vendorLineEntryEnabled } from "@/server/line/vendor-entry";
import { requestPrefs } from "@/server/session";
import { loadVendorJob } from "@/server/vendor-repair";
import { vendorTokenBrand } from "@/server/vendor-token-brand";

export const dynamic = "force-dynamic";

/**
 * B095 S2, Round 13 RV-TIME: the S1 reader gates the chooser; B098's
 * existing phone-only page is unchanged when the visit flag is OFF.
 * B118 automatic agreement is not advertised before its backend ships.
 */
export default async function VendorCaseTimePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const job = await loadVendorJob(token);
  if (!job?.vendorLink?.sharingApproved || job.vendorLink.capability === "invalid") notFound();
  const brand = await vendorTokenBrand(token, true);
  if (!brand) notFound();
  const loaded = await loadVendorCase(token);
  if (!loaded || loaded.state !== "ready" || vendorCaseStage(loaded.value) !== "open") notFound();
  const phone = await vendorTenantPhone(token).catch(() => null);
  const visit = await loadVendorVisit(token).catch(() => null);
  const canPick = visit?.choice === "home" && visit.blocker === null && (visit.state === "none" || visit.state === "waiting");
  if (!phone && !canPick) notFound();
  const prefs = await requestPrefs();
  const loginEntry = await vendorLineEntryEnabled(token, true) ? <VendorLineMatchEntry token={token} /> : null;
  const view = <><CaseStyles /><div className="v-token-lead"><h1>{vendorCloseCopy(prefs.locale).timeTitle}</h1></div>
    {canPick && visit ? <VendorVisitTimeForm token={token} visit={visit} nowIso={new Date().toISOString()} autoAgree={visit.autoAgreementSupported===true} /> : null}
    <VendorTimeCard locale={prefs.locale} phone={phone?.phone ?? null} /></>;
  return <VendorTokenShell locale={prefs.locale} context={brand} loginEntry={loginEntry}
    title={job.title} address={job.address} window={job.window} status="" reported={false} canReport={false} caseView={view}>
    {null}
  </VendorTokenShell>;
}
