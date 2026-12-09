import { m176Call, m176Enabled, type M176StaffView } from "@/server/mgt176-payee";
import { StaffPayeeSettings } from "@/components/v3/payee/settings";
import { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import { requireCurrentConsent } from "@/server/consent-gate";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { custodianSettingsEnabled, readCustodian, type OwnerCustodianView } from "@/server/b135b-custodian";
import { isUuid } from "@/server/repair-rules";
import { getSession } from "@/server/session";
import { displaySampleName } from "@/server/sandbox-data";
import { inviteCardCopy } from "@/i18n/lanes/brand-v3-invite-card";
import type { Session } from "@/server/types";
import { OwnerCustodianCard } from "@/components/v3/m/custodian/owner-custodian";
import { CustodianHead, CustodianLoadError, OwnerCustodianLoading } from "@/components/v3/m/custodian/loading";

export const dynamic = "force-dynamic";

/**
 * B-135(b) PR 4 (MGT-83-AC5/AC6, OWN-25; frame S2-custodian, partial render per CoS 2026-12-05): the owner 帳務設定 page with
 * only the 「押金由誰保管」 card. 「押金轉預付 ›」 is not shown: its page is not built. Brand 3.0 and the org flag
 * `b135b_custodian_settings` must both be on; otherwise 404.
 */
export default async function OwnerBillingPage({ params }: { params: Promise<{ id: string }> }) {
  // House order (b073 flag-OFF registry): consent → session → brand_v3 → item flag, all before params are read.
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (!(await brandV3EnabledForOrg(session.orgId))) notFound();
  const custody = await custodianSettingsEnabled(session);
  const payee = await m176Enabled(session);
  if (!custody && !payee) notFound();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  return <Suspense key={id} fallback={<OwnerCustodianLoading locale={session.locale} />}><Body session={session} id={id} custody={custody} payee={payee} /></Suspense>;
}

async function Body({ session, id, custody, payee }: {session: Session; id: string; custody:boolean; payee:boolean}) {
  if (payee) {
    const r = await m176Call(session, "read", "owner", id);
    if (r.status === "forbidden") redirect("/m/noperm?need=props.view");
    if (r.status === "unavailable") return <CustodianLoadError locale={session.locale} retryHref={"/m/owners/"+id+"/billing"} />;
    if (r.status !== "ok") notFound();
    const v = r as unknown as M176StaffView;
    return <><CustodianHead template={inviteCardCopy(session.locale).ownerCrumb} name={displaySampleName(v.name)} href={"/m/owners/"+id} />
      <h1>{displaySampleName(v.name)}・帳務設定</h1>
      <StaffPayeeSettings locale={session.locale} kind="owner" target={id} view={v} />
      {custody ? <LegacyBody session={session} id={id} head={false} /> : null}</>;
  }
  return LegacyBody({session,id,head:true});
}
async function LegacyBody({session,id,head}:{session:Session;id:string;head:boolean}) {
  const r = await readCustodian(session, "owner", id);
  if (r.status === "ok") return <>{head && <CustodianHead template={inviteCardCopy(session.locale).ownerCrumb} name={displaySampleName(String(r.name ?? ""))} href={`/m/owners/${id}`} />}<OwnerCustodianCard locale={session.locale} ownerId={id} view={r as unknown as OwnerCustodianView} /></>;
  if (r.status === "forbidden") redirect("/m/noperm?need=props.view");
  if (r.status === "unavailable") return <CustodianLoadError locale={session.locale} retryHref={`/m/owners/${id}/billing`} />;
  notFound();
}
