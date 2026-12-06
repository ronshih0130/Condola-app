import { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import { requireCurrentConsent } from "@/server/consent-gate";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { custodianSettingsEnabled, readCustodian, type PropertyCustodianView } from "@/server/b135b-custodian";
import { isUuid } from "@/server/repair-rules";
import { getSession } from "@/server/session";
import { displaySampleName } from "@/server/sandbox-data";
import { brandV3CustodianCopy } from "@/i18n/lanes/brand-v3-custodian";
import type { Session } from "@/server/types";
import { PropertyCustodianPanel } from "@/components/v3/m/custodian/property-custodian";
import { CustodianHead, CustodianLoadError, PropertyCustodianLoading } from "@/components/v3/m/custodian/loading";

export const dynamic = "force-dynamic";

/**
 * B-135(b) PR 4 (MGT-83-AC1/AC4/AC5/AC6; frames mf-inherit / mf-override / mf-overridden, partial render per CoS 2026-12-05):
 * the property 金流設定 page with only the 押金保管方 row. Brand 3.0 and the org flag `b135b_custodian_settings` must both be on;
 * otherwise the page does not exist (404). The database command re-checks pins, flag, role and permission.
 */
export default async function PropertyFinancialPage({ params }: { params: Promise<{ id: string }> }) {
  // House order (b073 flag-OFF registry): consent → session → brand_v3 → item flag, all before params are read.
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (!(await brandV3EnabledForOrg(session.orgId))) notFound();
  if (!(await custodianSettingsEnabled(session))) notFound();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  return <Suspense key={id} fallback={<PropertyCustodianLoading locale={session.locale} />}><Body session={session} id={id} /></Suspense>;
}

async function Body({ session, id }: { session: Session; id: string }) {
  const r = await readCustodian(session, "property", id);
  if (r.status === "ok") return <><CustodianHead template={brandV3CustodianCopy(session.locale).propertyCrumb} name={displaySampleName(String(r.name ?? ""))} href={`/m/properties/${id}`} /><PropertyCustodianPanel locale={session.locale} propertyId={id} view={r as unknown as PropertyCustodianView} /></>;
  if (r.status === "forbidden") redirect("/m/noperm?need=props.view");
  if (r.status === "unavailable") return <CustodianLoadError locale={session.locale} retryHref={`/m/properties/${id}/financial`} />;
  notFound();
}
