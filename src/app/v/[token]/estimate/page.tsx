import { randomUUID } from "node:crypto";
import { notFound, redirect } from "next/navigation";
import Link from "@/components/link";
import { FlowError } from "@/server/errors";
import { vendorEstimateContext, vendorEstimateWaits } from "@/server/vendor-estimates";
import { vendorEstimateCopy as copy } from "@/i18n/vendor-estimates";
import { EstimateForm } from "./estimate-form";
import { TicketPhotoUpload } from "@/components/ticket-photos";
import { makeT } from "@/i18n";
import { requestPrefs } from "@/server/session";
import { vendorPhotosOver } from "@/server/b097-vendor-photos";
import { vendorCaseAdmitted } from "@/server/b105-vendor-case";
import { LEGACY, renderEstimateV3 } from "./estimate-v3";

export const dynamic = "force-dynamic";
export default async function VendorEstimatePage({ params, searchParams }: {
  params: Promise<{ token: string }>; searchParams: Promise<{ compose?: string }>;
}) {
  const { token } = await params;
  const context = await vendorEstimateContext(token).catch((error: unknown) => {
    const code = (error as { cause?: { code?: string } }).cause?.code;
    if ((error instanceof FlowError && error.key === "errors.forbidden") || code === "42501") notFound();
    throw error;
  });
  // VEN-01: without vendor_link the link is the waiting page.
  if (!context && await vendorEstimateWaits(token)) redirect(`/v/${encodeURIComponent(token)}`);
  if (!context) notFound();
  // B-066: the 3.0 page only after the existing lock-free, write-free vendor_job_v3 probe answers true; OFF, a
  // refusal or a failed probe keeps this legacy page with today's markup (design note r3.1 §4.1).
  if (await vendorCaseAdmitted(token)) {
    const v3 = await renderEstimateV3(token, (await searchParams).compose === "1");
    if (v3 !== LEGACY) return v3;
  }
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const over = await vendorPhotosOver(token);
  return <section className="card pad" style={{ maxWidth: 640, margin: "24px auto" }}>
    <h1>{copy.title}</h1>
    {over !== null ? <p data-testid="vendor-photos-over">{t("i_vendor_photos_over", { company: over })}</p> : <TicketPhotoUpload ticketId="" label={t("i_repair_photo_add")} chooseLabel={t("i_repair_photo_choose")}
      hint={t("i_repair_photo_hint")} allowInternal={false}
      messages={{ size: t("i_photo_size"), type: t("i_photo_type"), heic: t("i_photo_heic"),
        storage: t("i_photo_storage"), limit: t("i_photo_limit"), generic: t("i_generic"),
        internal: t("i_repair_internal"), wait: t("i_repair_upload_wait"), failed: t("i_repair_photo_failed"), over: t("i_vendor_photos_over") }}
      signPath="/api/vendor-jobs/photos/sign" confirmPath="/api/vendor-jobs/photos/confirm" extra={{ token }} />}
    <EstimateForm key={context.headId ?? "first"} token={token} requestId={randomUUID()}
      context={{ headId: context.headId, currency: context.currency, minorUnit: context.minorUnit, photos: context.photos }} />
    <Link href={`/v/${encodeURIComponent(token)}`}>{copy.back}</Link>
  </section>;
}
