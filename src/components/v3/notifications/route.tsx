import React, { Suspense } from "react";
import { notFound } from "next/navigation";
import { brandV3ShellCopy } from "../../../i18n/lanes/brand-v3";
import { ownerPrivacy } from "../../../server/auth";
import { brandV4EnabledForOrg } from "../../../server/brand-v4";
import { landingV3 } from "../../../server/nav-v3";
import { CenterBusyError, CenterDeniedError, centerSessionAdmission, centerSessionPage } from "../../../server/notification-center";
import { notificationLineHref } from "../../../server/line/tenant-entry";
import { can } from "../../../server/perms";
import { isUuid } from "../../../server/repair-rules";
import type { Session } from "../../../server/types";
import { NotificationDeniedV3, NotificationEmptyV3, NotificationErrorV3, NotificationListV3, NotificationLoadingV3, NotificationStyles } from "./notifications";
import { ownerGroupOwn } from "../../../server/owner-group-own";
import { saveOwnerGroupOwn } from "../../../server/owner-group-own-action";
import { OwnerGroupsOwn } from "./owner-groups";
import { NotificationPreferencesPanel } from "./preferences";
import { NotificationDeniedV4, NotificationEmptyV4, NotificationErrorV4, NotificationListV4, NotificationLoadingV4 } from "../../v4/notifications";
import { NotificationSettingsV4 } from "../../v4/notification-settings";

type Query = { cursor?: string; denied?: string; busy?: string };

/**
 * B-064 brand_v3 branch of /t, /o and /m notifications (the legacy branch of each page is unchanged): admission
 * as the legacy page (not enabled → 404), then the 3.0 list in a Suspense boundary (skeleton), its in-place error,
 * and N-DEEP at ?denied=1 (where the open route sends a row the recipient may no longer open). Brand 4.0 draws the
 * same reads and states; its LINE／Email settings stand below the list.
 */
export async function NotificationsV3Route({ session, party, query, empty }: {
  session: Session; party: "t" | "o" | "m"; query: Query; empty?: React.ReactNode;
}) {
  const retryHref = `/${party}/notifications`;
  if (query.cursor && !isUuid(query.cursor)) notFound();
  const admission = await centerSessionAdmission(session);
  if (admission === "disabled" || admission === "denied") notFound();
  const v4 = await brandV4EnabledForOrg(session.orgId);
  if (query.denied === "1") {
    const company = party === "m" ? "" : (await ownerPrivacy(session.orgId)).name;
    if (v4) return <NotificationDeniedV4 locale={session.locale} party={party} company={company} homeHref={party === "m" ? landingV3(session) : `/${party}`} />;
    return <><NotificationStyles /><NotificationDeniedV3 locale={session.locale} party={party} company={company}
      homeHref={party === "m" ? landingV3(session) : `/${party}`} /></>;
  }
  const busy = admission === "busy" || query.busy === "1";
  if (busy && v4) return <NotificationErrorV4 locale={session.locale} party={party} retryHref={retryHref} />;
  if (busy) return <><NotificationStyles /><NotificationErrorV3 locale={session.locale} party={party} retryHref={retryHref} /></>;
  const persona = party === "t" ? "tenant" : "owner";
  const lineHref = party === "m" ? undefined : await notificationLineHref(session.orgId, persona);
  // Without a group nothing is drawn, and a failed read leaves the rest of the page as it is.
  const groups = party === "o" ? await ownerGroupOwn(session).catch(() => []) : [];
  const own = groups.length ? <OwnerGroupsOwn key={`${session.orgId}:${session.userId}`} locale={session.locale} v4={v4} initial={groups} org={session.orgId} account={session.userId} save={saveOwnerGroupOwn} /> : null;
  if (v4) {
    const settings = party === "m" ? null : <><NotificationSettingsV4 key={`${session.orgId}:${session.userId}:${party}`} locale={session.locale} orgId={session.orgId} persona={persona} lineHref={lineHref} close={brandV3ShellCopy(session.locale).close} />{own}</>;
    return <Suspense fallback={<NotificationLoadingV4 locale={session.locale} party={party} />}>
      <NotificationsV4Content {...{ session, party, retryHref, settings }} cursor={query.cursor} /></Suspense>;
  }
  return <><NotificationStyles />
    {party !== "m" && <NotificationPreferencesPanel key={`${session.orgId}:${session.userId}:${party}`} locale={session.locale} orgId={session.orgId} persona={persona} lineHref={lineHref} />}
    {own}
    <Suspense fallback={<NotificationLoadingV3 locale={session.locale} party={party} />}>
      <NotificationsV3Content session={session} party={party} cursor={query.cursor} retryHref={retryHref}
        empty={empty ?? <NotificationEmptyV3 locale={session.locale} party={party === "m" ? "o" : party} />} />
    </Suspense></>;
}

async function NotificationsV4Content({ session, party, cursor, retryHref, settings }: { session: Session; party: "t" | "o" | "m"; cursor?: string; retryHref: string; settings: React.ReactNode }) {
  const { locale } = session;
  let page;
  try { page = await centerSessionPage(session, cursor); } catch (error) {
    if (error instanceof CenterDeniedError) notFound();
    return <NotificationErrorV4 locale={locale} party={party} retryHref={retryHref} settings={settings} />;
  }
  const today = party === "m" && can(session, "dash.view");
  return <NotificationListV4 page={page} paged={Boolean(cursor)} locale={locale} party={party} action="/api/notification-center/open" now={new Date()} settings={settings}
    empty={<NotificationEmptyV4 locale={locale} party={party} today={today} homeHref={party !== "m" ? `/${party}` : today ? "/m" : landingV3(session)} />} />;
}

async function NotificationsV3Content({ session, party, cursor, retryHref, empty }: {
  session: Session; party: "t" | "o" | "m"; cursor?: string; retryHref: string; empty: React.ReactNode;
}) {
  let page;
  try { page = await centerSessionPage(session, cursor); } catch (error) {
    if (error instanceof CenterDeniedError) notFound();
    // GS-02: busy or any other read failure is the in-place error, never an empty list.
    void CenterBusyError;
    return <NotificationErrorV3 locale={session.locale} party={party} retryHref={retryHref} />;
  }
  return <NotificationListV3 page={page} locale={session.locale} party={party} action="/api/notification-center/open" now={new Date()} empty={empty} />;
}
