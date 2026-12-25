import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { makeT, type Locale } from "@/i18n";
import { brandV3TodayCopy } from "@/i18n/lanes/brand-v3";
import { leasesCopy } from "@/i18n/lanes/brand-v3-leases";
import { mgt175Copy } from "@/i18n/lanes/brand-v3-mgt175";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { propertyCopy } from "@/i18n/lanes/brand-v3-property";
import { tenantsCopy } from "@/i18n/lanes/brand-v3-tenants";
import { brandV4LeasesCopy } from "@/i18n/lanes/brand-v4-leases";
import { moneyLabel } from "@/server/format";
import { parseListQuery } from "@/server/list-search";
import type { ListData, ListRow } from "@/server/mgt175-lists";
import { moneyHref } from "@/server/money-page";
import { displaySampleName } from "@/server/sandbox-data";
import { mgt175Href, searchRows, status, type ListParams } from "../v3/m/lists/list";
import { fill, listCounts, listTab, rowsForTab, type ListTab, type Turn } from "../v3/m/lists/rules";
import { ResponsiveList } from "../v3/m/responsive-list";
import { managerStatusTone } from "../v3/status-tone";
import { leaseStepRow, signingRow } from "../v3/m/today/today";
import { listDate } from "../v3/m/wide-list-format";
import { unsigned, type LeaseTurnsV4 } from "./lease-turns";

const TURNS: Turn[] = ["mine", "waiting", "rest"];
/** An unsigned lease by the rules of 今天: yours when you have to invite the tenant, get it signed (never sent, expired or
 * refused) or sign for the company; otherwise who is missing and until when. Counts, tabs and pages come from these rows, so they agree. */
export function leaseRows(rows: ListRow[], { signings, steps }: LeaseTurnsV4, locale: Locale): (ListRow & { line?: string })[] {
  const today = brandV3TodayCopy(locale), open = new Map(signings.map(row => [row.leaseId, signingRow(row, today, locale)]));
  const step = new Map(steps.flatMap(row => row.leaseId ? [[row.leaseId, { ...leaseStepRow(row, today, locale), step: row }] as const] : []));
  return rows.map(row => {
    if (!unsigned(row)) return row;
    const signing = open.get(row.id), next = step.get(row.id);
    if (signing && (signing.mine || next?.step.kind !== "invite")) return { ...row, turn: signing.mine ? "mine" : "waiting", line: `${signing.mine ? today.signCompany : signing.turn}${today.separatorDot}${today.signBy.replace("{date}", signing.date)}` };
    // The signing is out but could not be read: nothing more is known than the status.
    if (!next || next.step.kind === "sign" && next.step.signingOpen) return row;
    return { ...row, turn: next.mine ? "mine" : "waiting", line: next.mine ? next.subline : next.turn };
  });
}

const Frame = ({ children, panel }: { children: ReactNode; panel?: ReactNode }) => <div className="b4"><div className="b4-region"><section className="b4-plist b4-leases" data-testid="lease-list-v4">{children}
  {panel ? <div className="b4-money-panel">{panel}</div> : null}</section></div></div>;

/** Brand 4.0 租約 (hub wave5 `l-list`, `l-desktop`): the rows, search, tabs, permissions and 50 a page of MGT-175, in three
 * parts by whose turn it is. 「逾期未繳」 is only what is past its due date. */
export function LeasesListV4({ data, turns = { signings: [], steps: [] }, locale, params, canCreate = false, panel }: {
  data: Exclude<ListData, { state: "off" }>; turns?: LeaseTurnsV4; locale: Locale; params: ListParams; canCreate?: boolean; panel?: ReactNode;
}) {
  const c = mgt175Copy(locale), t = makeT(locale), l = leasesCopy(locale), p = propertyCopy(locale), ten = tenantsCopy(locale), m = moneyPageCopy(locale), today = brandV3TodayCopy(locale);
  const { q, page } = parseListQuery(params), tab = listTab(params.tab), href = (next: ListParams) => mgt175Href("leases", next), name = t("i_nav_leases");
  const search = (none = false) => <form role="search" action="/m/leases" className="b4-find">
    <label className="sr-only" htmlFor="b4-lease-search">{c.leaseSearch}</label>
    <input id="b4-lease-search" className="b4-inp" type="search" name="q" defaultValue={q} maxLength={80} placeholder={c.leaseSearch} />
    <input type="hidden" name="tab" value={tab} /><button type="submit" className="b4-btn">{t("i_search")}</button>
    {q && !none ? <Link className="b4-lk" href={href({ tab })}>{ten.clearSearch}</Link> : null}
  </form>;
  if (data.state === "forbidden") return <Frame><h1 className="b4-h1">{name}</h1><div role="status"><p className="b4-say">{l.permission}</p><p className="b4-m">{l.permissionHint}</p></div></Frame>;
  if (data.state !== "ready") return <Frame><h1 className="b4-h1">{name}</h1>{search()}<div className="b4-empty" role="alert"><p className="b4-say">{p.failed}</p><Link className="b4-btn" href={href({ q, tab, page: String(page) })}>{p.retry}</Link></div></Frame>;

  const all = leaseRows(data.rows, turns, locale), searched = searchRows("leases", all, q, data.accountant, data.phone) as typeof all, counts = listCounts(searched);
  if (!all.length && !q) return <Frame panel={panel}><h1 className="b4-h1">{name}</h1><div className="b4-empty" role="status"><p className="b4-say">{l.empty}</p><p className="b4-m">{l.emptyHint}</p>
    {canCreate ? <Link className="b4-btn pri" href="/m/leases/new">{l.create}</Link> : null}</div></Frame>;
  const names: Record<ListTab, string> = { mine: m.yours, waiting: today.others.split(locale === "zh-TW" ? "・" : " · ")[0], all: m.all };
  const parts: Record<Turn, string> = { mine: names.mine, waiting: names.waiting, rest: brandV4LeasesCopy(locale).rest };
  // Sorted by turn before the page is cut: otherwise page 2 could hold something that waits for you.
  const selected = tab === "all" ? TURNS.flatMap(turn => searched.filter(row => row.turn === turn)) : rowsForTab(searched, tab);
  const last = Math.max(1, Math.ceil(selected.length / 50)), at = Math.min(page, last), rows = selected.slice((at - 1) * 50, at * 50);
  const groups = tab === "all" ? TURNS.map(turn => ({ title: parts[turn], rows: rows.filter(row => row.turn === turn) })).filter(group => group.rows.length) : rows.length ? [{ title: "", rows }] : [];

  type Row = typeof all[number];
  const open = (row: Row) => href({ q, tab, page: String(at), lease: row.id });
  // `debt` is only what is past its due date. Another matter can stand before the overdue rent (a renewal, missing details); the money is still said, as in 3.0.
  const late = (row: Row) => Number(row.debt) > 0 && row.currency ? moneyLabel(row.debt!, row.currency, locale) : "";
  const rent = (row: Row) => row.rent != null && row.currency ? moneyLabel(row.rent, row.currency, locale) : "—", end = (row: Row) => listDate(row.endDate, row.endDate, true);
  const Word = ({ row }: { row: Row }) => { const word = status(row, locale); return <span className={`b4-st ${managerStatusTone(word.canonical) ?? "mute"}`} data-testid="mgt175-status">{word.status}</span>; };
  const confirm = (row: Row, main?: boolean) => row.turn === "mine" && row.status === "reported" && data.canConfirm && row.reportId
    ? <Link className={`b4-btn${main ? "" : " wide"}`} href={`${moneyHref(row.reportMonth ?? data.month, "yours")}&confirm=${encodeURIComponent(row.reportId)}`}>{m.confirm}</Link> : null;
  const who = (row: Row) => <><b>{displaySampleName(row.name)}</b>{row.place ? <span className="b4-m b4-line">{displaySampleName(row.place)}</span> : null}</>;
  const go = <svg className="go" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;

  const phone = (row: Row) => <li key={row.id} data-testid="mgt175-card-row" data-turn={row.turn}>
    <Link className="b4-lease" href={open(row)} scroll={false}><span>{who(row)}
      <span className="b4-line">{row.line && row.turn === "waiting" ? <span className="b4-m">{row.line}</span> : <><Word row={row} />{late(row) ? <> <span className="b4-st danger num">{row.status === "overdue" ? "" : `${c.debt} `}{late(row)}</span></> : null}{row.status === "overdue" ? <span className="b4-m">{locale === "zh-TW" ? "，" : ", "}{m.waiting}</span> : null}{row.line ? <span className="b4-m b4-line">{row.line}</span> : null}</>}</span>
      <span className="b4-m b4-line num">{c.due} {end(row)}{data.money ? `${today.separatorDot}${c.rent} ${rent(row)}` : ""}</span></span>{go}</Link>{confirm(row)}</li>;
  const columns = [c.tenant, c.status, c.end, ...(data.money ? [c.rent, c.debt] : []), ""];
  const table = <div className="v3-wide-only"><table className="b4-tb b4-leases-tb" aria-label={name}>
    <thead><tr>{columns.map((label, n) => <th key={n} scope="col" className={n > 2 ? "r" : undefined}>{label}</th>)}</tr></thead>
    <LinkedRows>{groups.flatMap(group => [...(group.title ? [<tr key={group.title}><th scope="rowgroup" colSpan={columns.length} className="b4-unit">{group.title}</th></tr>] : []),
      ...group.rows.map(row => <tr key={row.id} data-testid="mgt175-row" data-turn={row.turn} data-clickable="">
        <td><Link data-row-link="" className="b4-lease" href={open(row)} scroll={false}><span>{who(row)}</span></Link></td>
        <td><Word row={row} />{row.line ? <span className="b4-m b4-line">{row.line}</span> : row.status === "overdue" ? <span className="b4-m b4-line">{m.waiting}</span> : null}</td><td className="num">{end(row)}</td>
        {data.money ? <><td className="r num">{rent(row)}</td><td className={`r num${late(row) ? " b4-st danger" : ""}`}>{late(row) || "—"}</td></> : null}
        <td className="r">{confirm(row, true) ?? go}</td></tr>)])}</LinkedRows>
  </table></div>;

  return <Frame panel={panel}>
    <header className="b4-ttl"><h1 className="b4-h1" data-testid="mgt175-summary">{fill(c.leases, { n: all.length, k: listCounts(all).mine })}</h1>
      {canCreate && (!q || searched.length > 0) ? <Link className="b4-btn" href="/m/leases/new">{l.create}</Link> : null}</header>
    {search(Boolean(q && !searched.length))}
    {q && !searched.length ? <div className="b4-empty" role="status"><p className="b4-say">{ten.noResult}</p><p className="b4-m">{ten.noResultHint}</p><Link className="b4-btn" href={href({ tab: "all" })}>{ten.clearSearch}</Link></div> : <>
      <nav className="b4-flt" aria-label={c.status}>{(["mine", "waiting", "all"] as const).map(key => <Link key={key} href={href({ q, tab: key })} aria-current={key === tab ? "page" : undefined}>{names[key]} <span className="num">{counts[key]}</span></Link>)}</nav>
      {groups.length ? <ResponsiveList className="b4-leases-list" enabled wide={table}><div className="v3-narrow-only">{groups.map((group, n) => <section key={n} aria-label={group.title || undefined}>{group.title ? <h2 className="b4-h2">{group.title}</h2> : null}<ul className="b4-list">{group.rows.map(phone)}</ul></section>)}</div></ResponsiveList>
        : <p className="b4-empty" role="status">{c.emptyTab}</p>}
      {last > 1 ? <nav className="b4-row" aria-label={t("im_page", { p: at, n: last })}>
        {at > 1 ? <Link className="b4-btn" href={href({ q, tab, page: String(at - 1) })}>{t("i_search_prev")}</Link> : null}
        {at < last ? <Link className="b4-btn" href={href({ q, tab, page: String(at + 1) })}>{t("i_search_next")}</Link> : null}
      </nav> : null}</>}
  </Frame>;
}
