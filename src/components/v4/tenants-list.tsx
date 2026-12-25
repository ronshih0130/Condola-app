import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { makeT, type Locale } from "@/i18n";
import { brandV3NotificationsCopy } from "@/i18n/lanes/brand-v3-notifications";
import { brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { leasesCopy } from "@/i18n/lanes/brand-v3-leases";
import { mgt175Copy } from "@/i18n/lanes/brand-v3-mgt175";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { tenantsCopy } from "@/i18n/lanes/brand-v3-tenants";
import { parseListQuery } from "@/server/list-search";
import type { ListData, ListRow } from "@/server/mgt175-lists";
import { displaySampleName } from "@/server/sandbox-data";
import { statusKey } from "../ui";
import { mgt175Href, searchRows, status, summary, type ListParams } from "../v3/m/lists/list";
import { listCounts, listPhone, listTab, rowsForTab, type ListTab, type Turn } from "../v3/m/lists/rules";
import { ResponsiveList } from "../v3/m/responsive-list";

const TURNS: Turn[] = ["mine", "waiting", "rest"];
const Frame = ({ children }: { children: ReactNode }) => <div className="b4"><div className="b4-region"><section className="b4-plist b4-leases b4-tenants" data-testid="tenant-list-v4">{children}</section></div></div>;

/** Brand 4.0 租客 (hub wave2 `tenants`): the rows, search, tabs, permissions and 50 a page of MGT-175, whoever waits for you first. */
export function TenantsListV4({ data, locale, params, canInvite = false }: { data: ListData; locale: Locale; params: ListParams; canInvite?: boolean }) {
  const c = mgt175Copy(locale), t = makeT(locale), l = leasesCopy(locale), p = propertyCopy(locale), ten = tenantsCopy(locale), m = moneyPageCopy(locale), today = brandV3TodayCopy(locale), zh = locale === "zh-TW";
  const ready = data.state === "ready", { q, page } = parseListQuery(params), tab = listTab(ready && data.accountant ? "all" : params.tab), href = (next: ListParams) => mgt175Href("tenants", next);
  const title = <h1 className="b4-h1">{ten.title}</h1>, label = ready && data.accountant ? ten.searchAccountant : ready && !data.phone ? ten.searchPrivate : ten.search;
  const search = (none = false) => <form role="search" action="/m/tenants" className="b4-find">
    <label className="sr-only" htmlFor="b4-tenant-search">{label}</label>
    <input id="b4-tenant-search" className="b4-inp" type="search" name="q" defaultValue={q} maxLength={80} placeholder={label} />
    <input type="hidden" name="tab" value={tab} /><button type="submit" className="b4-btn">{t("i_search")}</button>
    {q && !none ? <Link className="b4-lk" href={href({ tab })}>{ten.clearSearch}</Link> : null}
  </form>;
  if (data.state === "forbidden") return <Frame>{title}<p className="b4-say" role="status">{brandV3NotificationsCopy(locale).staffDenied}</p></Frame>;
  if (!ready) return <Frame>{title}{search()}<div className="b4-empty" role="alert"><p className="b4-say">{p.failed}</p><Link className="b4-btn" href={href({ q, tab, page: String(page) })}>{p.retry}</Link></div></Frame>;
  if (!data.rows.length && !q) return <Frame>{title}<div className="b4-empty" role="status"><p className="b4-say">{t("es_TEN_title")}</p><p className="b4-m">{t("es_TEN_reason")}</p>
    {canInvite ? <Link className="b4-btn pri" href="/m/units">{ten.invite}</Link> : null}</div></Frame>;

  const searched = searchRows("tenants", data.rows, q, data.accountant, data.phone), counts = listCounts(searched);
  // Sorted by turn before the page is cut: otherwise page 2 could hold somebody who waits for you.
  const selected = tab === "all" ? TURNS.flatMap(turn => searched.filter(row => row.turn === turn)) : rowsForTab(searched, tab);
  const last = Math.max(1, Math.ceil(selected.length / 50)), at = Math.min(page, last), rows = selected.slice((at - 1) * 50, at * 50);
  const names: Record<ListTab, string> = { mine: m.yours, waiting: today.others.split(zh ? "・" : " · ")[0], all: m.all };
  const lease = (row: ListRow) => row.leaseStatus === "active" ? p.active : row.leaseStatus ? t(statusKey(row.leaseStatus)) : l.empty;
  const place = (row: ListRow) => row.place ? displaySampleName(row.place) : "—", word = (row: ListRow) => status(row, locale).status, tone = (row: ListRow) => row.turn === "mine" ? "b4-st warn" : undefined;
  const open = (row: ListRow, inner: ReactNode, wide?: boolean) => data.clickable ? <Link className="b4-lease" href={`/m/tenants/${row.id}`} {...(wide ? { "data-row-link": "" } : {})}>{inner}</Link> : <div>{inner}</div>;
  const go = data.clickable ? <svg className="go" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg> : null;
  // Under the name on a phone only what is not as usual: no number, not joined, no running lease.
  const about = (row: ListRow) => [
    data.phone ? row.phone ? <span className="num">{listPhone(row.phone)}</span> : <span className={tone(row)}>{ten.phone}{zh ? "" : ": "}{ten.absent}</span> : null,
    !data.accountant && !row.joined ? <span className={tone(row)} data-testid="mgt175-status">{word(row)}</span> : null, row.leaseStatus !== "active" ? <span>{lease(row)}</span> : null].filter(Boolean);
  const columns = [c.tenant, c.room, ...(data.phone ? [c.phone] : []), c.lease, ...(data.accountant ? [] : [c.joined]), ...(data.clickable ? [""] : [])];
  return <Frame>
    <header>{title}<p className="b4-m" data-testid="mgt175-summary">{summary("tenants", data, locale)}</p></header>
    {search(Boolean(q && !searched.length))}
    {q && !searched.length ? <div className="b4-empty" role="status"><p className="b4-say">{ten.noResult}</p><p className="b4-m">{ten.noResultHint}</p><Link className="b4-btn" href={href({ tab: "all" })}>{ten.clearSearch}</Link></div> : <>
      {data.accountant ? null : <nav className="b4-flt" aria-label={c.status}>{(["mine", "waiting", "all"] as const).map(key => <Link key={key} href={href({ q, tab: key })} aria-current={key === tab ? "page" : undefined}>{names[key]} <span className="num">{counts[key]}</span></Link>)}</nav>}
      {rows.length ? <ResponsiveList className="b4-leases-list" enabled wide={<div className="v3-wide-only"><table className="b4-tb b4-tenants-tb" aria-label={ten.title}>
        <thead><tr>{columns.map((name, n) => <th key={n} scope="col">{name}</th>)}</tr></thead>
        <LinkedRows>{rows.map(row => <tr key={row.id} data-testid="mgt175-row" data-turn={row.turn} {...(data.clickable ? { "data-clickable": "" } : {})}>
          <td>{open(row, <b>{displaySampleName(row.name)}</b>, true)}</td><td>{place(row)}</td>
          {data.phone ? <td className="num">{listPhone(row.phone) ?? <span className={tone(row)}>{ten.absent}</span>}</td> : null}<td>{lease(row)}</td>
          {data.accountant ? null : <td><span className={row.joined ? "b4-m" : tone(row)} data-testid="mgt175-status">{word(row)}</span></td>}{go ? <td className="r">{go}</td> : null}</tr>)}</LinkedRows>
      </table></div>}>
        <ul className="b4-list v3-narrow-only">{rows.map(row => { const more = about(row); return <li key={row.id} data-testid="mgt175-card-row" data-turn={row.turn}>{open(row, <><span><b>{displaySampleName(row.name)}</b>{row.place ? <span className="b4-m b4-line">{place(row)}</span> : null}
          {more.length ? <span className="b4-m b4-line">{more.map((part, n) => <React.Fragment key={n}>{n ? zh ? "，" : ", " : ""}{part}</React.Fragment>)}</span> : null}</span>{go}</>)}</li>; })}</ul>
      </ResponsiveList> : <p className="b4-empty" role="status">{c.emptyTab}</p>}
      {last > 1 ? <nav className="b4-row" aria-label={t("im_page", { p: at, n: last })}>
        {at > 1 ? <Link className="b4-btn" href={href({ q, tab, page: String(at - 1) })}>{t("i_search_prev")}</Link> : null}
        {at < last ? <Link className="b4-btn" href={href({ q, tab, page: String(at + 1) })}>{t("i_search_next")}</Link> : null}
      </nav> : null}</>}
  </Frame>;
}
