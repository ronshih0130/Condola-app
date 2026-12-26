import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3NotificationsCopy } from "@/i18n/lanes/brand-v3-notifications";
import { brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { mgt175Copy } from "@/i18n/lanes/brand-v3-mgt175";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { tenantsCopy } from "@/i18n/lanes/brand-v3-tenants";
import { brandV4UnitsCopy } from "@/i18n/lanes/brand-v4-units";
import { staffInviteCopy } from "@/i18n/staff-invite";
import type { EmptyCta } from "@/lib/empty-cta";
import { moneyLabel } from "@/server/format";
import { parseListQuery } from "@/server/list-search";
import type { ListData, ListRow } from "@/server/mgt175-lists";
import { displaySampleName } from "@/server/sandbox-data";
import { managerStatusTone } from "../v3/status-tone";
import { mgt175Href, searchRows, status, summary, type ListParams } from "../v3/m/lists/list";
import { fill, listCounts, listTab, rowsForTab, type ListTab, type Turn } from "../v3/m/lists/rules";
import { mgt172RentTone, roomBills, roomDayWord } from "../v3/m/properties/room-row-rules";
import { listDate } from "../v3/m/wide-list-format";
import { RoomInviteButtonV4 } from "./room-invite-button";

const TURNS: Turn[] = ["mine", "waiting", "rest"];
const Frame = ({ children }: { children: ReactNode }) => <div className="b4"><div className="b4-region"><section className="b4-plist b4-units" data-testid="unit-list-v4">
  {/* The room's invitation is the 3.0 dialog. */}
  {/* eslint-disable-next-line @next/next/no-css-tags */}
  <link rel="stylesheet" href="/brand/v3/invite-card.css" />{children}</section></div></div>;

/** Brand 4.0 單位與房間 (hub wave2 `units`): the rows, search, tabs, permissions and 50 a page of MGT-175, whoever waits for you first.
 * One markup for both widths, so that every room has its invitation once. */
export function UnitsListV4({ data, locale, params, empty }: { data: ListData; locale: Locale; params: ListParams; /** What to do while there are no rooms. */ empty?: EmptyCta }) {
  const c = mgt175Copy(locale), t = makeT(locale), p = propertyCopy(locale), ten = tenantsCopy(locale), m = moneyPageCopy(locale), today = brandV3TodayCopy(locale), zh = locale === "zh-TW", comma = zh ? "，" : ", ";
  const { q, page } = parseListQuery(params), tab = listTab(params.tab), href = (next: ListParams) => mgt175Href("units", next), name = t("i_nav_units"), title = <h1 className="b4-h1">{name}</h1>;
  const search = (none = false) => <form role="search" action="/m/units" className="b4-find">
    <label className="sr-only" htmlFor="b4-unit-search">{c.unitSearch}</label>
    <input id="b4-unit-search" className="b4-inp" type="search" name="q" defaultValue={q} maxLength={80} placeholder={c.unitSearch} />
    <input type="hidden" name="tab" value={tab} /><button type="submit" className="b4-btn">{t("i_search")}</button>
    {q && !none ? <Link className="b4-lk" href={href({ tab })}>{ten.clearSearch}</Link> : null}
  </form>;
  if (data.state === "forbidden") return <Frame>{title}<p className="b4-say" role="status">{brandV3NotificationsCopy(locale).staffDenied}</p></Frame>;
  if (data.state !== "ready") return <Frame>{title}{search()}<div className="b4-empty" role="alert"><p className="b4-say">{p.failed}</p><Link className="b4-btn" href={href({ q, tab, page: String(page) })}>{p.retry}</Link></div></Frame>;
  if (!data.rows.length && !q) return <Frame>{title}<div className="b4-empty" role="status"><p className="b4-say">{t("es_UNIT_title")}</p><p className="b4-m">{t("es_UNIT_reason")}</p>
    {empty?.showAdminHint ? <p>{t("es_common_admin_hint")}</p> : null}
    {empty?.primary ? <Link className="b4-btn pri" href={empty.primary.href}>{t(empty.primary.key)}</Link> : null}
    {empty?.links.length ? <div className="b4-row">{empty.links.map(link => <Link key={link.key} className="b4-lk" href={link.href}>{t(link.key)}</Link>)}</div> : null}</div></Frame>;

  const searched = searchRows("units", data.rows, q, data.accountant, data.phone), counts = listCounts(searched);
  // Sorted by turn before the page is cut: otherwise page 2 could hold a room that waits for you.
  const selected = tab === "all" ? TURNS.flatMap(turn => searched.filter(row => row.turn === turn)) : rowsForTab(searched, tab);
  const last = Math.max(1, Math.ceil(selected.length / 50)), at = Math.min(page, last), rows = selected.slice((at - 1) * 50, at * 50);
  const names: Record<ListTab, string> = { mine: m.yours, waiting: today.others.split(zh ? "・" : " · ")[0], all: m.all };

  const label = (row: ListRow) => <><b>{displaySampleName(row.name)}</b>{row.place ? <> <span className="b4-m">{displaySampleName(row.place)}</span></> : null}</>;
  /** Who lives here or comes next, and until when: never the tenant who has left (MGT-202-AC5c). */
  const person = ({ room }: ListRow) => {
    const who = room?.invite?.name ?? (room?.tenantLeft ? undefined : room?.personName);
    if (!room || !who) return null;
    const day = room.leaseId ? roomDayWord(room, locale) || (room.endDate ? `${c.due} ${listDate(room.endDate, room.endDate, true)}` : "") : "";
    return <>{displaySampleName(who)}{day ? <>{comma}<span className="b4-m num">{day}</span></> : null}</>;
  };
  /** This month's rent where there is a bill, else what the room is; beside it what somebody who has left still owes. */
  const word = (row: ListRow) => {
    const bill = data.money && !row.room?.owed ? row.room?.rent?.status : null, room = status(row, locale), left = data.money && row.room ? roomBills(row.room, locale) : undefined;
    return <>{bill && bill !== "stopped" ? <span className={`b4-st ${mgt172RentTone(bill) ?? "mute"}`} data-testid="unit-bill">{fill(brandV4UnitsCopy(locale).bill, { month: Number(data.month.slice(5)), word: m[bill] })}</span>
      : <span className={`b4-st ${row.room?.leaseStatus || row.room?.invite ? managerStatusTone(room.canonical) ?? "mute" : "mute"}`} data-testid="mgt175-status">{room.status}</span>}
    {left ? <Link className="b4-lk" href={left.href} data-testid="room-owed">{left.label}</Link> : null}</>;
  };
  const rent = ({ room }: ListRow) => room?.rent ? moneyLabel(room.rent.amount, room.rent.currency, locale) : null;
  /** The two fixed places of MGT-172-AC1, by the rules of 3.0: the lease, the tenant. */
  const lease = ({ room, turn }: ListRow) => !room ? null : room.leaseId ? <Link className="b4-lk" href={`/m/leases/${room.leaseId}`}>{t("i_nav_leases")}</Link>
    : !room.leaseStatus && turn === "mine" ? <Link className="b4-btn" href={`/m/leases/new?roomId=${encodeURIComponent(room.id)}${room.invite ? `&tenantId=${encodeURIComponent(room.invite.contactId)}` : ""}`}>{t("s_f426ede")}</Link> : null;
  const tenant = ({ room, turn, legacyInviteHref }: ListRow) => !room ? null : room.tenantHref ? <Link className="b4-lk" href={room.tenantHref}>{t("s_74f19b0")}</Link>
    : room.inviteAvailable && turn === "mine" ? <RoomInviteButtonV4 targetId={room.id} place={room.place} callingCode={room.callingCode} locale={locale} />
    : legacyInviteHref && turn === "mine" ? <Link className="b4-btn" href={legacyInviteHref}>{staffInviteCopy(locale).text("invite")}</Link> : null;
  const none = <span className="b4-m none" aria-hidden="true">—</span>;

  return <Frame>
    <header>{title}<p className="b4-m" data-testid="mgt175-summary">{summary("units", data, locale)}</p></header>
    {search(Boolean(q && !searched.length))}
    {q && !searched.length ? <div className="b4-empty" role="status"><p className="b4-say">{ten.noResult}</p><p className="b4-m">{ten.noResultHint}</p><Link className="b4-btn" href={href({ tab: "all" })}>{ten.clearSearch}</Link></div> : <>
      <nav className="b4-flt" aria-label={c.status}>{(["mine", "waiting", "all"] as const).map(key => <Link key={key} href={href({ q, tab: key })} aria-current={key === tab ? "page" : undefined}>{names[key]} <span className="num">{counts[key]}</span></Link>)}</nav>
      {rows.length ? <div className="b4-unit-rows" role="table" aria-label={name} data-money={data.money} data-manage={data.manage}>
        <div className="b4-unit-row head" role="row"><span role="columnheader">{c.room}</span><span role="columnheader">{c.tenant}</span><span role="columnheader">{c.status}</span>
          {data.money ? <span role="columnheader" className="rent">{c.rent}</span> : null}
          {/* The two places have no visible title, as in 3.0; screen readers hear one. */}
          {data.manage ? <div className="ways"><span role="columnheader"><span className="sr-only">{t("i_nav_leases")}</span></span><span role="columnheader"><span className="sr-only">{t("s_74f19b0")}</span></span></div> : null}</div>
        {rows.map(row => <div key={row.id} className="b4-unit-row" role="row" data-testid="mgt175-row" data-turn={row.turn}>
          <div className="name" role="cell">{data.clickable ? <Link className="open" href={`/m/units/${row.roomKind === "room" ? "room" : "whole"}/${row.id}`}>{label(row)}</Link> : label(row)}</div>
          <div className="who" role="cell">{person(row) ?? none}</div>
          <div className="state" role="cell">{word(row)}</div>
          {data.money ? <div className="rent num" role="cell">{rent(row) ?? none}</div> : null}
          {data.manage ? <div className="ways"><div role="cell">{lease(row) ?? none}</div><div role="cell">{tenant(row) ?? none}</div></div> : null}
        </div>)}
      </div> : <p className="b4-empty" role="status">{c.emptyTab}</p>}
      {last > 1 ? <nav className="b4-row" aria-label={t("im_page", { p: at, n: last })}>
        {at > 1 ? <Link className="b4-btn" href={href({ q, tab, page: String(at - 1) })}>{t("i_search_prev")}</Link> : null}
        {at < last ? <Link className="b4-btn" href={href({ q, tab, page: String(at + 1) })}>{t("i_search_next")}</Link> : null}
      </nav> : null}</>}
  </Frame>;
}
