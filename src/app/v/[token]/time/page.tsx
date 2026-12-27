import { notFound } from "next/navigation";
import { VendorLineMatchEntry } from "@/components/v3/vendor/line-match-entry";
import { VendorTokenShell } from "@/components/v3/vendor/token-shell";
import { CaseStyles } from "@/components/v3/vendor/vendor-case";
import { PhoneAgreementDialog } from "@/components/v3/vendor/vendor-visit-phone";
import { VendorBackV4, VendorPageV4 } from "@/components/v4/vendor-job";
import { VendorPhoneTimeV4, VendorTimeV4 } from "@/components/v4/vendor-time";
import { brandV4VendorCopy } from "@/i18n/lanes/brand-v4-vendor";
import { brandV3TenantVisitCopy } from "@/i18n/lanes/brand-v3-tenant-visit";
import { staffVisitAnswerCopy } from "@/i18n/lanes/brand-v3-staff-visit-answer";
import { visitSelection } from "@/lib/b095-visit-time";
import { VendorVisitTimeForm } from "@/components/v3/vendor/vendor-visit-time";
import { loadVendorRecorded, loadVendorVisit, vendorVisitWaits } from "@/server/b095-vendor-visit";
import { VendorTimeCard } from "@/components/v3/vendor/vendor-done";
import { visitAgainCopy, vendorVisitCopy } from "@/i18n/lanes/brand-v3-vendor-visit";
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
  const visitRead=await Promise.all([vendorVisitWaits(token),loadVendorVisit(token)])
    .then(async ([waits,value])=>({value,waits:waits&&value?.blocker!==null,failed:false,recorded:value?.choice==="home"&&await loadVendorRecorded(token)}))
    .catch(()=>({value:null,waits:false,failed:true,recorded:false}));
  const visit=visitRead.value;
  const canPick = visit?.choice === "home" && visit.blocker === null && (visit.state === "none" || visit.state === "waiting");
  const canPhone=visit?.choice==="home"&&visit.blocker===null&&visit.state==="question";
  if (!phone && !canPick && !canPhone && !visitRead.waits && !visitRead.failed) notFound();
  const prefs = await requestPrefs();
  const loginEntry = await vendorLineEntryEnabled(token, true) ? <VendorLineMatchEntry token={token} /> : null;
  const view = <><CaseStyles /><div className="v-token-lead"><h1>{vendorCloseCopy(prefs.locale).timeTitle}</h1></div>
    {visitRead.failed?<section className="v-token-card v-case-card" role="alert"><p>{vendorVisitCopy.unavailable}</p>
      <a className="v-token-secondary" href={`/v/${encodeURIComponent(token)}/time`}>{vendorVisitCopy.retry}</a></section>:null}
    {/* VEN-29-AC6: after a reopen, no time in any way until the tenant has chosen again. */}
    {visitRead.waits?<section className="v-token-card v-case-card" data-testid="b095-visit-waits"><p role="status">{visitAgainCopy(prefs.locale).vendor}</p></section>
      :canPick&&visit?<VendorVisitTimeForm token={token} visit={{choice:visit.choice,slots:visit.slots,state:visit.state,start:null,phoneAgreed:false,
      timezone:visit.timezone,blocker:null,reopenId:visit.reopenId}} nowIso={new Date().toISOString()} autoAgree={visit.autoAgreementSupported===true}
      phone={phone?.phone??null} locale={prefs.locale} recordedBy={visitRead.recorded?brand.company:null}/>:phone?<VendorTimeCard locale={prefs.locale} phone={phone.phone} />:null}
    {canPhone&&visit?<section className="v-token-card v-case-card"><PhoneAgreementDialog scope={{type:"vendor",token,reopenId:visit.reopenId}}
      timezone={visit.timezone} slots={visit.slots} nowIso={new Date().toISOString()} prefill={visitSelection(visit.start,visit.timezone)}/></section>:null}</>;
  // Brand 4.0, the company's own switch: the same conditions, the seven days as one table.
  function drawV4() {
    const words = brandV3TenantVisitCopy(prefs.locale), slots = visit?.slots.map(slot => words.slots[slot]).join(words.slotJoin) ?? "";
    const title = !slots ? vendorCloseCopy(prefs.locale).timeTitle : visitRead.recorded
      ? staffVisitAnswerCopy(prefs.locale).vendor.replace("{company}", () => brand!.company).replace("{slots}", () => slots) : brandV4VendorCopy(prefs.locale).homeWhen.replace("{slots}", () => slots);
    const given = visit ? { ...visit, start: canPhone ? visit.start : null, phoneAgreed: false, blocker: null } : null;
    const shared = given ? { token, visit: given, nowIso: new Date().toISOString(), phone: phone?.phone ?? null, locale: prefs.locale } : null;
    const plain = <h1 className="b4-h1">{vendorCloseCopy(prefs.locale).timeTitle}</h1>;
    return <VendorPageV4><VendorBackV4 locale={prefs.locale} token={token} />
      {visitRead.failed ? <>{plain}<div className="b4-note danger" role="alert"><p>{vendorVisitCopy.unavailable}</p><a className="b4-btn" href={`/v/${encodeURIComponent(token)}/time`}>{vendorVisitCopy.retry}</a></div>{phone ? <VendorTimeCard locale={prefs.locale} phone={phone.phone} /> : null}</>
        : visitRead.waits ? <>{plain}<p className="b4-note" role="status" data-testid="b095-visit-waits">{visitAgainCopy(prefs.locale).vendor}</p></>
        : canPick && shared ? <VendorTimeV4 {...shared} title={title} noPhone={phone !== null && !phone.phone} autoAgree={visit?.autoAgreementSupported === true} />
        : canPhone && shared ? <VendorPhoneTimeV4 {...shared} />
        : <>{plain}{phone ? <VendorTimeCard locale={prefs.locale} phone={phone.phone} /> : null}</>}
    </VendorPageV4>;
  }
  return <VendorTokenShell locale={prefs.locale} context={brand} loginEntry={loginEntry}
    title={job.title} address={job.address} window={job.window} status="" reported={false} canReport={false} caseView={brand.brandV4 ? drawV4() : view}>
    {null}
  </VendorTokenShell>;
}
