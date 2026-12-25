import type { ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3NotificationsCopy } from "@/i18n/lanes/brand-v3-notifications";
import { mgt175Copy } from "@/i18n/lanes/brand-v3-mgt175";
import { brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { tenantsCopy } from "@/i18n/lanes/brand-v3-tenants";
import { parseListQuery } from "@/server/list-search";
import type { ListData, ListRow } from "@/server/mgt175-lists";
import { displaySampleName } from "@/server/sandbox-data";
import { PropertyEntryStatus } from "../property-entry-status";
import { mgt175Href, searchRows, status, summary, type ListParams } from "../v3/m/lists/list";
import { listCounts, listTab, rowsForTab, type ListTab } from "../v3/m/lists/rules";
import { managerStatusTone } from "../v3/status-tone";

function Row({ row, locale, clickable }: { row: ListRow; locale: Locale; clickable: boolean }) {
  const c = mgt175Copy(locale), word = status(row, locale);
  const body = <>
    <span className="who"><b>{displaySampleName(row.name)}</b>{row.place ? <span className="b4-m">{displaySampleName(row.place)}</span> : null}</span>
    <span className="mid"><span className="num">{c.occupied} {row.occupied ?? 0}／{row.rooms ?? 0}{locale === "zh-TW" ? " 間" : ""}</span>
      <span className={`b4-t b4-st ${managerStatusTone(word.canonical) ?? "mute"}`} data-testid="mgt175-status">{word.status}</span>
      {row.owner ? <span className="b4-m b4-t">{c.owner} {row.owner}</span> : null}</span>
  </>;
  return <li data-testid="mgt175-row" data-turn={row.turn}>{clickable
    ? <Link className="b4-prop" href={`/m/properties/${row.id}`}>{body}<svg className="go" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></Link>
    : <div className="b4-prop">{body}</div>}</li>;
}

/** Brand 4.0 物件 (kit.html 「物件清單」; wave2 `many`). Same rows, search, tabs and 50 a page as MGT-175; only the look differs. */
export function PropertiesListV4({ data, locale, params, canCreate, emptyAction }: {
  data: ListData; locale: Locale; params: ListParams; canCreate: boolean; emptyAction: string | null;
}) {
  const c = mgt175Copy(locale), t = makeT(locale), p = propertyCopy(locale), ten = tenantsCopy(locale);
  const { q, page } = parseListQuery(params), tab = listTab(params.tab), href = (next: ListParams) => mgt175Href("properties", next);
  const frame = (children: ReactNode, create = false) => <div className="b4"><div className="b4-region"><section className="b4-plist" data-testid="property-list-v4">
    <header className="b4-ttl"><h1 className="b4-h1">{c.property}</h1>{create ? <Link className="b4-btn" href="/m/properties/new"><PropertyEntryStatus label={p.list.create} working={t("i_portal_working")} /></Link> : null}</header>
    {children}
  </section></div></div>;
  const search = <form role="search" action="/m/properties" className="b4-find">
    <label className="sr-only" htmlFor="b4-property-search">{c.propertySearch}</label>
    <input id="b4-property-search" className="b4-inp" type="search" name="q" defaultValue={q} maxLength={80} placeholder={c.propertySearch} />
    <input type="hidden" name="tab" value={tab} /><button type="submit" className="b4-btn">{t("i_search")}</button>
    {q ? <Link className="b4-lk" href={href({ tab })}>{ten.clearSearch}</Link> : null}
  </form>;
  if (data.state === "forbidden") return frame(<p role="status">{brandV3NotificationsCopy(locale).staffDenied}</p>);
  if (data.state !== "ready") return frame(<>{search}<div className="b4-empty" role="alert"><p>{p.failed}</p><Link className="b4-btn" href={href({ q, tab, page: String(page) })}>{p.retry}</Link></div></>);

  const searched = searchRows("properties", data.rows, q, data.accountant, data.phone), counts = listCounts(searched), selected = rowsForTab(searched, tab);
  const last = Math.max(1, Math.ceil(selected.length / 50)), at = Math.min(page, last), rows = selected.slice((at - 1) * 50, at * 50);
  if (!data.rows.length && !q) return frame(<div className="b4-empty" role="status"><p className="b4-say">{t("es_PROP_title")}</p><p className="b4-m">{t("es_PROP_reason")}</p>
    {emptyAction ? <Link className="b4-btn pri" href={emptyAction}>{t("es_PROP_action")}</Link> : null}</div>);
  if (q && !searched.length) return frame(<>{search}<div className="b4-empty" role="status"><p className="b4-say">{ten.noResult}</p><p className="b4-m">{ten.noResultHint}</p></div></>, canCreate && data.rows.length > 0);
  const names: Record<ListTab, string> = { mine: moneyPageCopy(locale).yours, waiting: brandV3TodayCopy(locale).others.split(locale === "zh-TW" ? "・" : " · ")[0], all: moneyPageCopy(locale).all };
  return frame(<>
    <p className="b4-m" data-testid="mgt175-summary">{summary("properties", data, locale)}</p>
    {search}
    <nav className="b4-flt" aria-label={c.status}>{(["mine", "waiting", "all"] as const).map(key => <Link key={key} href={href({ q, tab: key })} aria-current={key === tab ? "page" : undefined}>{names[key]} <span className="num">{counts[key]}</span></Link>)}</nav>
    {rows.length ? <ul className="b4-props">{rows.map(row => <Row key={row.id} row={row} locale={locale} clickable={data.clickable} />)}</ul> : <p className="b4-empty" role="status">{c.emptyTab}</p>}
    {last > 1 ? <nav className="b4-row" aria-label={t("im_page", { p: at, n: last })}>
      {at > 1 ? <Link className="b4-btn" href={href({ q, tab, page: String(at - 1) })}>{t("i_search_prev")}</Link> : null}
      {at < last ? <Link className="b4-btn" href={href({ q, tab, page: String(at + 1) })}>{t("i_search_next")}</Link> : null}
    </nav> : null}
  </>, canCreate);
}
