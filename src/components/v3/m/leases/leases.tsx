import { Mgt175List } from "../lists/list";
import type { ListData } from "../../../../server/mgt175-lists";
import { ManagerStatusTag } from "../status-tag";
import React from "react";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { makeT, type Locale } from "../../../../i18n";
import { leasesCopy } from "../../../../i18n/lanes/brand-v3-leases";
import { tenantsCopy } from "../../../../i18n/lanes/brand-v3-tenants";
import type { LeaseListRow, LeasesInput, LeasesResult } from "../../../../server/b3-leases";
import { displaySampleName } from "../../../../server/sandbox-data";
import { statusKey } from "../../../ui";
import { EmptyIllustration } from "../../../empty-illustration";

export function leasesHref(input: LeasesInput = {}) {
  const p = new URLSearchParams();
  if (input.q) p.set("q", input.q);
  if (input.page && input.page !== "1") p.set("page", input.page);
  return `/m/leases${p.size ? `?${p}` : ""}`;
}
/** 進行中 for an active lease (plus 即將到期); other lease states keep their existing labels. */
export function leaseStatusLabels(row: Pick<LeaseListRow, "status" | "endingSoon" | "ended">, locale: Locale) {
  const c = leasesCopy(locale);
  if (row.ended) return [makeT(locale)("i_st_ended")];
  if (row.status !== "active") return [makeT(locale)(statusKey(row.status))];
  return row.endingSoon ? [c.endingSoon, c.active] : [c.active];
}
/** MGT-112-AC7: skeletons in the loaded positions, never a count or an amount. */
export function LeasesLoading({ locale }: { locale: Locale }) {
  return <section className="v3-leases" aria-busy="true" aria-label={tenantsCopy(locale).loading}>
    {[0, 1, 2, 3].map(n => <div className="v3-leases-skeleton" key={n} aria-hidden="true" />)}
  </section>;
}
function Search({ q, locale }: { q: string; locale: Locale }) {
  const t = makeT(locale), c = leasesCopy(locale);
  return <form action="/m/leases" role="search" className="v3-leases-search">
    <label className="sr-only" htmlFor="v3-lease-search">{t("i_search")}</label>
    <input id="v3-lease-search" name="q" type="search" defaultValue={q} placeholder={t("i_search_ph_leases")} maxLength={80} />
    <button className="btn" type="submit">{t("i_search")}</button>
    {q && <Link className="btn" href={leasesHref()}>{c.clearSearch}</Link>}
  </form>;
}
/** B-057 S3: the R3-PANEL drawer for a row, keeping the search and page (MGT-113-AC6). */
export function leasePanelHref(input: LeasesInput, id: string) {
  const p = new URLSearchParams();
  if (input.q) p.set("q", input.q);
  if (input.page && input.page !== "1") p.set("page", input.page);
  p.set("lease", id);
  return `/m/leases?${p}`;
}
export function LeasesView({ data, locale, params, canCreate = false, ops = false, gaps = null, panel = null }: {
  data: LeasesResult | {state:"mgt175";list:ListData} | { state: "forbidden" }; locale: Locale; params: LeasesInput; canCreate?: boolean;
  /** B-057 (daily_ops_panel ON): MGT-112-AC6 as approved, 「清除搜尋」 is the solid button (Round 10 Q16). */
  ops?: boolean;
  /** B-057 S3 (daily_ops_panel ON): the lead's k and the listed leases with 待補資料 (null: not shown). */
  gaps?: { k: number; ids: string[] } | null;
  /** B-057 S3: the open R3-PANEL drawer, rendered after the list. */
  panel?: React.ReactNode;
}) {
  if(data.state==="mgt175") return <Mgt175List kind="leases" data={data.list} locale={locale} params={params} canCreate={canCreate} panel={panel}/>;
  const c = leasesCopy(locale), t = makeT(locale);
  const title = <h1 className="sr-only">{t("i_nav_leases")}</h1>;
  // R3-LIST's own 403 (each package keeps its own): no button.
  if (data.state === "forbidden") return <section className="v3-leases" data-testid="v3-lease-list">{title}
    <div className="v3-leases-card v3-leases-empty" role="status"><h2>{c.permission}</h2><p>{c.permissionHint}</p></div></section>;
  const q = data.state === "ready" ? data.q : String(params.q ?? "").trim().slice(0, 80);
  if (data.state !== "ready") return <section className="v3-leases" data-testid="v3-lease-list">{title}
    <div className="v3-leases-card"><div className="v3-leases-toolbar"><Search q={q} locale={locale} /></div>
      {/* MGT-112-AC8: in place, the typed search is kept. O-STATES (GS-02): the page's one action is the solid primary. */}
      <div className="v3-leases-empty" role="alert"><p>{c.failed}</p>
        <Link className="btn pri" href={leasesHref({ q, page: params.page })}>{c.retry}</Link></div></div></section>;
  const { rows, page, lastPage } = data;
  const gapIds = new Set(gaps?.ids ?? []);
  const href = (id: string) => ops ? leasePanelHref({ q, page: String(page) }, id) : `/m/leases/${id}`;
  return <section className="v3-leases" data-testid="v3-lease-list">{title}
    {ops && gaps && data.total > 0 && <p className="v3-leases-lead" data-testid="lease-lead">{c.lead.replace("{n}", String(data.total)).replace("{k}", String(gaps.k))}</p>}
    <div className="v3-leases-card">
      {data.total > 0 && <div className="v3-leases-toolbar"><Search q={q} locale={locale} />
        {rows.length > 0 && canCreate && <Link className="btn" href="/m/leases/new">{c.create}</Link>}
      </div>}
      {!rows.length ? data.filteredCount === 0 && !q ? <div className="v3-leases-empty">
        <EmptyIllustration name="doc" /><h2>{c.empty}</h2><p>{c.emptyHint}</p>
        {canCreate && <Link className="btn pri" href="/m/leases/new">{c.create}</Link>}
      </div> : data.filteredCount === 0 ? <div className="v3-leases-empty" role="status">
        <EmptyIllustration name="search" /><h2>{c.noResult}</h2><p>{c.noResultHint}</p>
        <Link className={ops ? "btn pri" : "btn"} href={leasesHref()}>{c.clearSearch}</Link>
      </div> : <div className="v3-leases-empty">
        {/* Past the last page: 上一頁 opens the actual last page of this search. */}
        <Link className="btn" href={leasesHref({ q, page: String(lastPage) })}>{t("i_search_prev")}</Link></div> :
      <table className="v3-leases-table"><thead><tr>
        <th scope="col">{t("i_nav_leases")}</th><th scope="col">{t("i_status")}</th><th scope="col"><span className="sr-only">{c.view}</span></th>
      </tr></thead>
        <LinkedRows>{rows.map(row => {
          const gap = gapIds.has(row.id);
          // MGT-112-AC1/AC3: at most two statuses; 待補資料 first, then the lease state; the action is 補資料 or 查看.
          const labels = gap ? [c.gap, leaseStatusLabels(row, locale)[0]] : leaseStatusLabels(row, locale);
          return <tr key={row.id}>
          <td><span className="v3-leases-row-link">
            <strong>{displaySampleName(row.tenant)}</strong><span>{displaySampleName(row.place)}</span></span></td>
          <td data-label={t("i_status")}><span className="v3-leases-badges">
            {labels.map((label, index) => <ManagerStatusTag key={label} status={(gap ? [leasesCopy("zh-TW").gap, leaseStatusLabels(row, "zh-TW")[0]] : leaseStatusLabels(row, "zh-TW"))[index]}>{label}</ManagerStatusTag>)}</span></td>
          <td><Link data-row-link="" aria-label={`${gap ? c.fill : c.view} ${displaySampleName(row.tenant)} ${displaySampleName(row.place)}`} className="btn v3-leases-action" href={href(row.id)} scroll={ops ? false : undefined}>{gap ? c.fill : c.view}</Link></td>
        </tr>;
        })}</LinkedRows>
      </table>}
    </div>
    {rows.length > 0 && (page > 1 || data.hasNext) && <nav className="v3-leases-pager" aria-label={t("im_page", { p: page, n: lastPage })}>
      {page > 1 && <Link className="btn" href={leasesHref({ q, page: String(page - 1) })}>{t("i_search_prev")}</Link>}
      {data.hasNext && <Link className="btn" href={leasesHref({ q, page: String(page + 1) })}>{t("i_search_next")}</Link>}
    </nav>}
    {panel}
  </section>;
}
