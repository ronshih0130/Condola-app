import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3NotificationsCopy } from "@/i18n/lanes/brand-v3-notifications";
import { brandV4NotificationsCopy } from "@/i18n/lanes/brand-v4-notifications";
import { centerCopy } from "@/i18n/lanes/notification-center";
import { notificationAgo } from "@/lib/notification-ago";
import type { CenterPageV3, CenterRowV3 } from "@/server/notification-center";
import { bellKindTitle } from "../v3/notifications/notifications";

export type NotificationPartyV4 = "m" | "t" | "o";
const Arrow = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;
/** The page's sentence. The owner's shell already draws 「通知」 as the one h1, so theirs stands below it. */
const Say = ({ party, children }: { party: NotificationPartyV4; children: ReactNode }) => party === "o" ? <h2 className="b4-say">{children}</h2> : <h1 className="b4-h1">{children}</h1>;
const heading = (party: NotificationPartyV4, text: string) => party === "o" ? null : <Say party={party}>{text}</Say>;

function Frame({ children, busy }: { children: ReactNode; busy?: boolean }) {
  return <div className="b4"><div className="b4-region"><section className="b4-notifications" data-testid="notifications-v4" aria-busy={busy || undefined}>{children}</section></div></div>;
}

/** The newest first: by time, then by id, as the database does. Its text has microseconds, which `Date.parse` drops. */
const newestFirst = (a: CenterRowV3, b: CenterRowV3) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at)
  || (a.occurred_at === b.occurred_at ? (a.recipient_id < b.recipient_id ? 1 : -1) : a.occurred_at < b.occurred_at ? 1 : -1);

function Row({ item, locale, party, action, now, marked }: { item: CenterRowV3; locale: Locale; party: NotificationPartyV4; action: string; now: Date; marked: boolean }) {
  const place = [item.place, party === "m" ? item.unit_label : null].map(part => part?.trim()).filter(Boolean).join(" ");
  const when = notificationAgo(item.occurred_at, now, item.org_timezone, locale), { join } = brandV4NotificationsCopy(locale);
  const title = item.title ?? bellKindTitle(item.kind, locale), sign = marked && !item.read_at;
  return <li className="b4-open"><form method="post" action={action}>
    <input type="hidden" name="recipientId" value={item.recipient_id} />
    <button type="submit" data-testid="notification-row">
      <span>{item.read_at ? title : <b>{title}</b>}{item.lines?.map((line, i) => <span key={i} className="b4-noti-line">{line}</span>)}</span>
      <span className="b4-noti-sub b4-m">{sign ? <><b className="b4-st info">{centerCopy(locale).unread}</b>{place || when ? join : null}</> : null}<span>{place}</span>{place && when ? <i>{join}</i> : null}<span>{when}</span></span><Arrow />
    </button>
  </form></li>;
}

/**
 * Brand 4.0 通知: the 3.0 page's rows and its open route. When one page holds all of them, the newest stands first, in whichever order the
 * database gives them, and the page says how many are unread. With more than one page it keeps the given order and a plain title.
 */
export function NotificationListV4({ page, paged, locale, party, action, now, empty, settings }: {
  page: CenterPageV3; /** Opened with 「下一頁」. */ paged: boolean; locale: Locale; party: NotificationPartyV4; action: string; now: Date; empty: ReactNode; settings?: ReactNode;
}) {
  const center = centerCopy(locale), whole = !paged && !page.continuation, split = party === "m" && whole;
  // Exactly 100 notifications: the database still names a next page, and nothing stands there.
  if (!page.items.length && !page.continuation) return <Frame>{empty}{settings}</Frame>;
  const items = whole ? [...page.items].sort(newestFirst) : page.items, unread = items.filter(item => !item.read_at);
  const list = (rows: CenterRowV3[], label?: string) => <ul className={split ? "b4-list b4-noti-wide" : "b4-list"} aria-label={label}>{rows.map(item => <Row key={item.recipient_id} {...{ item, locale, party, action, now }} marked={!split} />)}</ul>;
  const group = (id: string, title: string, rows: CenterRowV3[]) => rows.length ? <section aria-labelledby={`b4-noti-${id}`} data-testid={`b4-noti-${id}`}><h2 className="b4-h2" id={`b4-noti-${id}`}>{title}</h2>{list(rows)}</section> : null;
  return <Frame>
    {whole ? <Say party={party}>{unread.length ? brandV4NotificationsCopy(locale).unread(unread.length) : brandV3NotificationsCopy(locale).emptyTitle}</Say> : heading(party, center.title)}
    {split ? <>{group("unread", center.unread, unread)}{group("read", center.read, items.filter(item => item.read_at))}</> : items.length ? list(items, center.title) : null}
    {page.continuation ? <form method="get" className="b4-row"><input type="hidden" name="cursor" value={page.continuation} /><button type="submit" className="b4-btn">{center.next}</button></form> : null}
    {settings}
  </Frame>;
}

/** Nothing yet (`d-noti-empty`, `te-noti-empty`, `ow-noti-none`). `today`: staff who may open 今天 go back there. */
export function NotificationEmptyV4({ locale, party, homeHref, today }: { locale: Locale; party: NotificationPartyV4; homeHref: string; today: boolean }) {
  const copy = brandV3NotificationsCopy(locale);
  return <div className="b4-empty" data-testid="notifications-empty"><Say party={party}>{copy.emptyTitle}</Say>
    <p className="b4-m">{party === "m" && today ? brandV4NotificationsCopy(locale).staffEmpty : brandV4NotificationsCopy(locale).empty}</p><Link className="b4-btn" href={homeHref}>{today ? makeT(locale)("es_NOTI_action") : copy.home}</Link></div>;
}

export function NotificationLoadingV4({ locale, party }: { locale: Locale; party: NotificationPartyV4 }) {
  return <Frame busy>{heading(party, centerCopy(locale).title)}<div className="b4-sk" aria-hidden="true" data-testid="notifications-loading"><i /><i /><i /></div></Frame>;
}

export function NotificationErrorV4({ locale, party, retryHref, settings }: { locale: Locale; party: NotificationPartyV4; retryHref: string; settings?: ReactNode }) {
  const copy = brandV3NotificationsCopy(locale);
  return <Frame>{heading(party, centerCopy(locale).title)}<div className="b4-empty" role="alert" data-testid="notifications-error"><p className="b4-say">{copy.readFailed}</p><a className="b4-btn" href={retryHref}>{copy.retry}</a></div>{settings}</Frame>;
}

/** A notification the person may no longer open. The sentences are the 3.0 page's. */
export function NotificationDeniedV4({ locale, party, company, homeHref }: { locale: Locale; party: NotificationPartyV4; company: string; homeHref: string }) {
  const copy = brandV3NotificationsCopy(locale);
  return <Frame><div className="b4-empty" data-testid="notification-denied"><Say party={party}>{copy.deniedTitle}</Say>
    <p>{party === "m" ? copy.staffDenied : copy.deniedBody.replace("{company}", () => company)}</p><a className="b4-btn" href={homeHref}>{copy.home}</a></div></Frame>;
}
