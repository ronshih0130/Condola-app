import { m176Call, m176Enabled, type M176StaffView } from "@/server/mgt176-payee";
import { StaffPayeeSettings } from "@/components/v3/payee/settings";
import { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import { requireCurrentConsent } from "@/server/consent-gate";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { OwnerBillingV4 } from "@/components/v4/owner-billing";
import { custodianSettingsEnabled, readCustodian, type OwnerCustodianView } from "@/server/b135b-custodian";
import { isUuid } from "@/server/repair-rules";
import { getSession } from "@/server/session";
import { can } from "@/server/perms";
import { brandV3CustodianCopy } from "@/i18n/lanes/brand-v3-custodian";
import { displaySampleName } from "@/server/sandbox-data";
import { inviteCardCopy } from "@/i18n/lanes/brand-v3-invite-card";
import type { Session } from "@/server/types";
import { readOwnerFee } from "@/server/owner-fee";
import { OwnerFeeSection } from "@/components/v3/m/owner-fee/section";
import { OwnerCustodianCard } from "@/components/v3/m/custodian/owner-custodian";
import { CustodianHead, CustodianLoadError, OwnerCustodianLoading } from "@/components/v3/m/custodian/loading";

export const dynamic = "force-dynamic";

/**
 * B-135(b) PR 4 (MGT-83-AC5/AC6, OWN-25; frame S2-custodian, partial render per CoS 2026-12-05): the owner 帳務設定 page with
 * the 「押金由誰保管」 card under its own flag. 「押金轉預付 ›」 is not shown: its page is not built.
 * MGT-197: under Brand 3.0 the page always opens, with 「管理費」 first; without that setting no report can be made.
 */
export default async function OwnerBillingPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ report?: string | string[] }> }) {
  // House order (b073 flag-OFF registry): consent → session → brand_v3 → item flag, all before params are read.
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (!(await brandV3EnabledForOrg(session.orgId))) notFound();
  const custody = await custodianSettingsEnabled(session);
  const payee = await m176Enabled(session);
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const { report } = await searchParams;
  const month = typeof report === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(report) ? report : undefined;
  return <Suspense key={id} fallback={<OwnerCustodianLoading locale={session.locale} />}><Body session={session} id={id} custody={custody} payee={payee} report={month} /></Suspense>;
}

async function Body({ session, id, custody, payee, report }: {session: Session; id: string; custody:boolean; payee:boolean; report?: string}) {
  if (!can(session, "stmt.view")) redirect("/m/noperm?need=stmt.view");
  const fee = await readOwnerFee(session, id).catch(() => null);
  if (fee?.state === "missing") notFound();
  // Brand 4.0 has no drawing for the payee settings: with them on the whole page stays 3.0.
  if (!payee && await pageBrandV4(session.orgId)) {
    const held = custody ? await readCustodian(session, "owner", id) : null;
    if (held?.status === "forbidden") redirect("/m/noperm?need=props.view");
    if (held && held.status !== "ok" && held.status !== "unavailable") notFound();
    return <OwnerBillingV4 locale={session.locale} ownerId={id} fee={fee ? fee.view : "failed"} custody={!held ? null : held.status === "ok" ? held as unknown as OwnerCustodianView : "failed"} report={report} />;
  }
  const section = fee ? <OwnerFeeSection locale={session.locale} ownerId={id} view={fee.view} report={report} />
    : <CustodianLoadError locale={session.locale} retryHref={`/m/owners/${id}/billing`} />;
  if (payee) {
    const r = await m176Call(session, "read", "owner", id);
    if (r.status === "forbidden") redirect("/m/noperm?need=props.view");
    if (r.status === "unavailable") return <CustodianLoadError locale={session.locale} retryHref={"/m/owners/"+id+"/billing"} />;
    if (r.status !== "ok") notFound();
    const v = r as unknown as M176StaffView;
    return <><CustodianHead template={inviteCardCopy(session.locale).ownerCrumb} name={displaySampleName(v.name)} href={"/m/owners/"+id} />
      <h1>{displaySampleName(v.name)}・帳務設定</h1>
      {section}
      <StaffPayeeSettings locale={session.locale} kind="owner" target={id} view={v} />
      {custody ? <LegacyBody session={session} id={id} /> : null}</>;
  }
  const custodian = custody ? await LegacyBody({ session, id }) : null;
  return <>{fee && <CustodianHead template={inviteCardCopy(session.locale).ownerCrumb} name={displaySampleName(fee.view.name)} href={`/m/owners/${id}`} />}
    {fee && <h1>{displaySampleName(fee.view.name)}・{brandV3CustodianCopy(session.locale).billingEntry}</h1>}
    {section}
    {custodian}</>;
}
async function LegacyBody({session,id}:{session:Session;id:string}) {
  const r = await readCustodian(session, "owner", id);
  if (r.status === "ok") return <OwnerCustodianCard locale={session.locale} ownerId={id} view={r as unknown as OwnerCustodianView} />;
  if (r.status === "forbidden") redirect("/m/noperm?need=props.view");
  if (r.status === "unavailable") return <CustodianLoadError locale={session.locale} retryHref={`/m/owners/${id}/billing`} />;
  notFound();
}
