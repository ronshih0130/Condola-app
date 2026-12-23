import { ManagementEmptyState } from "@/components/management-empty-state";
import { notFound } from "next/navigation";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { UrgentItemsSection } from "@/components/v3/m/urgent/urgent-items";
import { NotificationsV3Route } from "@/components/v3/notifications/route";
import { NotificationCenter, NotificationCenterBusy } from "@/components/notification-center";
import { requireCurrentConsent } from "@/server/consent-gate";
import { CenterBusyError, CenterDeniedError, centerSessionAdmission, centerSessionItems } from "@/server/notification-center";
import { getSession } from "@/server/session";
import { isUuid } from "@/server/repair-rules";

export const dynamic="force-dynamic";
export default async function Page({searchParams}:{searchParams:Promise<{cursor?:string;denied?:string;busy?:string}>}) {
  await requireCurrentConsent(undefined,"page");
  const session=await getSession();
  if (session.kind!=="staff") notFound();
  const query=await searchParams;
  // B-064: the 3.0 list (flag read right after consent and session); OFF keeps the page below unchanged.
  if (await brandV3EnabledForOrg(session.orgId)) return <><UrgentItemsSection session={session} /><NotificationsV3Route session={session} party="m" query={query} empty={<ManagementEmptyState session={session} page="NOTI" />} /></>;
  if(query.cursor && !isUuid(query.cursor)) notFound();
  const retryHref=query.cursor ? `/m/notifications?cursor=${encodeURIComponent(query.cursor)}` : "/m/notifications";
  const admission=await centerSessionAdmission(session);
  if(admission==="busy") return <NotificationCenterBusy locale={session.locale} retryHref={retryHref}/>;
  if(admission!=="enabled") notFound();
  let items;
  try {items=await centerSessionItems(session,null,query.cursor);} catch(error) {
    if(error instanceof CenterBusyError) return <NotificationCenterBusy locale={session.locale} retryHref={retryHref}/>;
    if(error instanceof CenterDeniedError) notFound(); throw error;
  }
  return <NotificationCenter page={items} locale={session.locale} kind="human" empty={<ManagementEmptyState session={session} page="NOTI" />}/>;
}
