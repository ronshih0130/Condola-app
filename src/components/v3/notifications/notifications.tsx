import React from "react";
import type { Locale } from "../../../i18n";
import { centerCopy } from "../../../i18n/lanes/notification-center";
import { brandV3NotificationsCopy } from "../../../i18n/lanes/brand-v3-notifications";
import { confirmedReportBellTitle, rejectedReportBellTitle } from "../../../i18n/lanes/brand-v3-mgt169";
import { notificationAgo } from "../../../lib/notification-ago";
import { contextTime, type NotificationContext } from "../../../lib/notification-context";
import type { CenterKind, CenterPageV3 } from "../../../server/notification-center";
import { Illustration } from "../illustrations";
import { BellIllustration } from "./bell-illustration";

/**
 * B-064 (WB-4) N-OWN / N-VEN / N-TEN and the M-NOTI rows (PLT-43-AC3: the approved page's row, not a redraw):
 * dot (aria 未讀／已讀), the row's sentence, 「{物件}・{多久前}」 (staff 「{物件}・{單位}・{多久前}」, PLT-43-AC6), ›.
 * The whole row is one submit button to the party's open route (open = mark read + destination, PLT-43-AC2);
 * no GET marks anything. No solid primary on the list.
 */
export type NotificationParty = "o" | "t" | "v" | "m";
/** The owner and vendor shells already draw 「通知」 as the page's sand-lead h1 (OV-SH-PHONE); tenant and staff do not. */
const ownHeading = (party: NotificationParty) => party === "t" || party === "m";

/** A row's fixed title by kind on 3.0. MGT-169 J3 bell (TEN-53-AC7): confirmed and rejected reports use the approved
 * 3.0 titles; every other kind keeps the existing B-028 kind label. The pre-3.0 center is unchanged. */
export function bellKindTitle(kind: CenterKind, locale: Locale, titles?: Parameters<typeof rejectedReportBellTitle>[1]) {
  return (kind === "payment_rejected" ? rejectedReportBellTitle(locale, titles)
    : kind === "payment_confirmed" ? confirmedReportBellTitle(locale) : null) ?? centerCopy(locale).kinds[kind];
}

export function NotificationListV3({ page, locale, party, action, now, empty }: {
  page: CenterPageV3; locale: Locale; party: NotificationParty; action: string; now: Date; empty: React.ReactNode;
}) {
  const center = centerCopy(locale);
  return <section className="v3-notifications" data-testid="notifications-v3">
    {ownHeading(party) ? <h1 className="noti-lead">{center.title}</h1> : null}
    {page.items.length === 0 ? empty : <ul className="noti-rows">{page.items.map(item => {
      const sub = [item.place, party === "m" ? item.unit_label : null, notificationAgo(item.occurred_at, now, item.org_timezone, locale)]
        .filter((part): part is string => Boolean(part && part.trim())).join("・");
      return <li key={item.recipient_id}>
        <form method="post" action={action}>
          <input type="hidden" name="recipientId" value={item.recipient_id} />
          <button type="submit" className="noti-row" data-testid="notification-row">
            <span className={`noti-dot ${item.read_at ? "noti-read" : "noti-unread"}`} role="img" aria-label={item.read_at ? center.read : center.unread} />
            <span className="noti-main"><span className="noti-title">{item.title ?? bellKindTitle(item.kind, locale)}</span>{item.lines?.map((line, i) => <span key={i} className="noti-line">{line}</span>)}{sub ? <span className="noti-sub">{sub}</span> : null}</span>
            <span className="noti-chev" aria-hidden="true">›</span>
          </button>
        </form>
      </li>;
    })}</ul>}
    {page.continuation ? <form method="get" className="noti-next"><input type="hidden" name="cursor" value={page.continuation} />
      <button type="submit" className="noti-outline">{center.next}</button></form> : null}
  </section>;
}

/** OWN-29-AC4 / TEN-50-AC4 / VEN-16-AC3 / PLT-43-AC7: drawing 16, the two approved sentences, one primary. */
export function NotificationEmptyV3({ locale, party }: { locale: Locale; party: "o" | "t" | "v" }) {
  const copy = brandV3NotificationsCopy(locale);
  const href = party === "o" ? "/o" : party === "t" ? "/t" : "/vendor-account";
  return <div className="noti-empty" data-testid="notifications-empty">
    <BellIllustration />
    <h2>{copy.emptyTitle}</h2>
    <p>{copy.emptyBody}</p>
    <a className="noti-primary" href={href}>{party === "v" ? copy.workbench : copy.home}</a>
  </div>;
}

/** OWN-29-AC5 / TEN-50-AC5 / VEN-16-AC4 (GS-02): skeleton rows, no count. */
export function NotificationLoadingV3({ locale, party }: { locale: Locale; party: NotificationParty }) {
  return <section className="v3-notifications" aria-busy="true" data-testid="notifications-loading">
    {ownHeading(party) ? <h1 className="noti-lead">{centerCopy(locale).title}</h1> : null}
    <div aria-hidden="true">{[0, 1, 2].map(i => <div className="noti-skeleton" key={i}><span /><span /></div>)}</div>
  </section>;
}

/** GS-02 read failure, in place: 「這裡暫時讀不到，請再試一次。」 + 「再試一次」. */
export function NotificationErrorV3({ locale, party, retryHref }: { locale: Locale; party: NotificationParty; retryHref: string }) {
  const copy = brandV3NotificationsCopy(locale);
  return <section className="v3-notifications" data-testid="notifications-error">
    {ownHeading(party) ? <h1 className="noti-lead">{centerCopy(locale).title}</h1> : null}
    <div className="noti-alert" role="alert"><p>{copy.readFailed}</p><a className="noti-primary" href={retryHref}>{copy.retry}</a></div>
  </section>;
}

/**
 * N-DEEP (PLT-43-AC2): a real permission loss only. Tenant, owner, vendor: drawing 26, 「你無法查看此頁」,
 * 「你目前無法查看此頁。如有需要，請聯絡{公司}。」, 「回到首頁」. Staff (B1-NOPERM, GS-03): the staff sentence.
 */
export function NotificationDeniedV3({ locale, party, company, homeHref }: { locale: Locale; party: NotificationParty; company: string; homeHref: string }) {
  const copy = brandV3NotificationsCopy(locale);
  return <section className="v3-notifications noti-denied" data-testid="notification-denied">
    <Illustration name="26" />
    <h1>{copy.deniedTitle}</h1>
    <p>{party === "m" ? copy.staffDenied : copy.deniedBody.replace("{company}", company)}</p>
    <a className="noti-primary" href={homeHref}>{copy.home}</a>
  </section>;
}

/** PLT-43-AC8: the top line on a parent page, 「通知：{原句}・{時間}」. */
export function NotificationContextLine({ context, locale, now }: { context: NotificationContext | null; locale: Locale; now: Date }) {
  if (!context) return null;
  const time = contextTime(context, now, locale);
  const text = brandV3NotificationsCopy(locale).context.replace("{sentence}", bellKindTitle(context.kind, locale) ?? "").replace("{time}", time);
  return <p className="noti-context" role="status" data-testid="notification-context">{text}</p>;
}

/** TEN-50-AC6: 「已切換到 {地址}」 after opening another lease's notification. */
export function LeaseSwitchedToast({ locale, address }: { locale: Locale; address: string }) {
  return <p className="noti-switched" role="status" data-testid="lease-switched">{brandV3NotificationsCopy(locale).switched.replace("{address}", address)}</p>;
}

/** The ON-only stylesheet, scoped like the other v3 page sheets. */
export function NotificationStyles() {
  // eslint-disable-next-line @next/next/no-css-tags -- ON-only notification stylesheet, scoped to html[data-brand-v3]
  return <link rel="stylesheet" href="/brand/v3/notifications.css" />;
}
