import React, { Suspense } from "react";
import { notFound } from "next/navigation";
import { brandTenantOne, tenantOverview, tenantReminderEvidence, type OverviewReach, type TenantOverview } from "../../../../server/b3-tenant-one";
import { paperDateContext } from "../../../../server/paper-contract-ui";
import { localReminderDate } from "../../../../server/reminder-foundation";
import { pageBrandV4 } from "../../../../server/brand-v4";
import { FlowError, logServerError } from "../../../../server/errors";
import type { Session } from "../../../../server/types";
import { readSetupStep } from "../../../../server/onboarding-progress";
import { emptyPageAction, emptyActionAllowed } from "../../../../lib/empty-cta";
import { joinCard } from "../../../../server/join-card";
import { TenantOneView } from "./tenant-one";
import { isUnpaidMonth, type ReminderEvidence } from "./reminder-evidence";
import { tenantEditor, TenantOverviewLoading, TenantOverviewView } from "./tenant-overview";
import { TenantLoadingV4, TenantV4 } from "../../../v4/tenant";

// MGT-140: the outer page already checks effective brand_v3. The shared reader checks both
// flags and admits the session/tenant before announcing the authorized skeleton sections.
async function loadReminderEvidence(session: Session, id: string, data: TenantOverview): Promise<ReminderEvidence[]> {
  if (data.state !== "ready" || data.payments?.state !== "ready" || !data.payments.months.some(isUnpaidMonth)) return [];
  try {
    const evidence = await tenantReminderEvidence(session, id);
    if (!evidence.length) return [];
    // Reuse the session-scoped organization calendar reader after evidence admission.
    const dates = await paperDateContext(session);
    if (!dates) return [];
    return evidence.map(item => ({
      ...item,
      acceptedDate: item.acceptedAt ? localReminderDate(item.acceptedAt, dates.timezone) : null,
    }));
  } catch (error) {
    logServerError("b3_tenant_reminder_evidence", error);
    return [];
  }
}

async function TenantOverviewBody({ result, id, session, v4 }: { result: Promise<TenantOverview>; id: string; session: Session; v4: boolean }) {
  const data = await result;
  if (data.state === "not_found") notFound();
  const editor = data.state === "ready" && data.contact ? await tenantEditor(session, id) : undefined;
  const join = data.state === "ready" ? await tenantJoin(session, id) : null;
  const View = v4 ? TenantV4 : TenantOverviewView;
  return <View editor={editor} data={data} id={id} join={join} reminderEvidence={await loadReminderEvidence(session, id, data)} />;
}

/** PLT-77. The card's words are zh-TW only. A failed read leaves the rest of the page as it was. */
async function tenantJoin(session: Session, id: string) {
  if (session.locale !== "zh-TW") return null;
  return joinCard(session, id).catch(error => { logServerError("plt77_join_card", error); return null; });
}

export async function TenantOneV3Page({ session,id }: { session: Session; id: string }) {
  if (session.locale === "zh-TW") {
    // Brand 4.0: same reads, same permissions, its own look (zh-TW, like the overview itself).
    const v4 = await pageBrandV4(session.orgId);
    let notify!: (reach: Readonly<OverviewReach>) => void;
    const admitted = new Promise<Readonly<OverviewReach>>(resolve => { notify = resolve; });
    const result = tenantOverview(session, id, { onReach: notify, page174: true });
    const first = await Promise.race([
      admitted.then(reach => ({ reach })),
      result.then(data => ({ data })),
    ]);
    if ("reach" in first) {
      // No contact details, statuses or amounts in the fallback.
      // eslint-disable-next-line @next/next/no-css-tags
      return <><link rel="stylesheet" href="/brand/v3/data-tokens.css" /><Suspense fallback={v4 ? <TenantLoadingV4 /> : <TenantOverviewLoading reach={first.reach} />}><TenantOverviewBody result={result} id={id} session={session} v4={v4} /></Suspense></>;
    }
    if (first.data.state !== "off") {
      if (first.data.state === "not_found") notFound();
      // eslint-disable-next-line @next/next/no-css-tags
      return <><link rel="stylesheet" href="/brand/v3/data-tokens.css" />{await TenantOverviewBody({result,id,session,v4})}</>;
    }
  }
  // Item OFF (including failed lookup) and EN keep the shipped tenant detail.
  let data;
  let canAddLease = false;
  try {
    data = await brandTenantOne(session,id);
    if (data.state==="ready" && !data.leases.length) {
      const setup = await readSetupStep(session);
      canAddLease = emptyActionAllowed(emptyPageAction("TENID"),setup,key => setup.permissions.includes(key));
    }
  } catch (error) {
    const forbidden = error instanceof FlowError && error.key==="errors.forbidden";
    if (!forbidden) logServerError("b3_tenant_one_page",error);
    return <TenantOneView data={{state:forbidden ? "forbidden" : "unavailable"}} locale={session.locale} id={id} />;
  }
  if (data.state==="not_found") notFound();
  const editor = data.state === "ready" && data.canViewContact ? await tenantEditor(session, id, data) : undefined;
  const join = data.state === "ready" ? await tenantJoin(session, id) : null;
  return <TenantOneView data={data} locale={session.locale} id={id} canAddLease={canAddLease} editor={editor} join={join} />;
}
