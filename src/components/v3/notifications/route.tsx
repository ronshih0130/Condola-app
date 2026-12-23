import React, { Suspense } from "react";
import { notFound } from "next/navigation";
import { ownerPrivacy } from "../../../server/auth";
import { landingV3 } from "../../../server/nav-v3";
import { CenterBusyError, CenterDeniedError, centerSessionAdmission, centerSessionPage } from "../../../server/notification-center";
import { notificationLineHref } from "../../../server/line/tenant-entry";
import { isUuid } from "../../../server/repair-rules";
import type { Session } from "../../../server/types";
import { NotificationDeniedV3, NotificationEmptyV3, NotificationErrorV3, NotificationListV3, NotificationLoadingV3, NotificationStyles } from "./notifications";

import { NotificationPreferencesPanel } from "./preferences";

type Query = { cursor?: string; denied?: string; busy?: string };

/**
 * B-064 brand_v3 branch of /t, /o and /m notifications (the legacy branch of each page is unchanged): admission
 * as the legacy page (not enabled → 404), then the 3.0 list in a Suspense boundary (skeleton), its in-place error,
 * and N-DEEP at ?denied=1 (where the open route sends a row the recipient may no longer open).
 */
export async function NotificationsV3Route({ session, party, query, empty }: {
  session: Session; party: "t" | "o" | "m"; query: Query; empty?: React.ReactNode;
}) {
  const retryHref = `/${party}/notifications`;
  if (query.cursor && !isUuid(query.cursor)) notFound();
  const admission = await centerSessionAdmission(session);
  if (admission === "disabled" || admission === "denied") notFound();
  if (query.denied === "1") {
    const company = party === "m" ? "" : (await ownerPrivacy(session.orgId)).name;
    return <><NotificationStyles /><NotificationDeniedV3 locale={session.locale} party={party} company={company}
      homeHref={party === "m" ? landingV3(session) : `/${party}`} /></>;
  }
  if (admission === "busy" || query.busy === "1") return <><NotificationStyles /><NotificationErrorV3 locale={session.locale} party={party} retryHref={retryHref} /></>;
  const persona = party === "t" ? "tenant" : "owner";
  const lineHref = party === "m" ? undefined : await notificationLineHref(session.orgId, persona);
  return <><NotificationStyles />
    {party !== "m" && <NotificationPreferencesPanel key={`${session.orgId}:${session.userId}:${party}`} locale={session.locale} orgId={session.orgId} persona={persona} lineHref={lineHref} />}
    <Suspense fallback={<NotificationLoadingV3 locale={session.locale} party={party} />}>
      <NotificationsV3Content session={session} party={party} cursor={query.cursor} retryHref={retryHref}
        empty={empty ?? <NotificationEmptyV3 locale={session.locale} party={party === "m" ? "o" : party} />} />
    </Suspense></>;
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
