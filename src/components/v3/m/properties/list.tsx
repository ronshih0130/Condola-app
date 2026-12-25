import { Mgt175List } from "../lists/list";
import type { ListData } from "../../../../server/mgt175-lists";
import { ManagerStatusTag } from "../status-tag";
import React from "react";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { makeT, type Locale } from "../../../../i18n";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import type { PropertyListInput, PropertyListResult, PropertyListRow3 } from "../../../../server/b3-properties-list";
import { displaySampleName } from "../../../../server/sandbox-data";
import { PropertyEntryStatus } from "../../../property-entry-status";
import { EmptyIllustration } from "../../../empty-illustration";

// B-057 S1 (MGT-112-AC1…AC8, MGT-127-AC4, GS-39; Round 10 batch 4 Q56/Q57). Name + 1–2 statuses + 「出租 {o}／{r}」
// and one outline 查看 that opens R2-PROP (/m/properties/{id}); one model at 390 and 1280 (CSS only stacks).

const fill = (text: string, vars: Record<string, string | number>) =>
  Object.entries(vars).reduce((out, [key, value]) => out.replaceAll(`{${key}}`, String(value)), text);

export function propertiesListHref(input: PropertyListInput = {}) {
  const p = new URLSearchParams();
  if (input.q) p.set("q", input.q);
  if (input.page && input.page !== "1") p.set("page", input.page);
  return `/m/properties${p.size ? `?${p}` : ""}`;
}

/** 待出租 when nothing is let (MGT-231-AC2); otherwise 出租中, with 即將到期 first when an active lease ends within 60 days. */
export function propertyStatusLabels(row: Pick<PropertyListRow3, "occupied" | "endingSoon">, locale: Locale) {
  const c = propertyCopy(locale);
  if (row.occupied <= 0) return [c.vacant];
  return row.endingSoon ? [c.list.endingSoon, c.active] : [c.active];
}

/** MGT-112-AC7: skeleton rows in the loaded positions; no count and no amount. */
export function PropertiesListLoading({ locale }: { locale: Locale }) {
  return <section className="v3-ops" aria-busy="true" aria-label={propertyCopy(locale).loading}>
    {[0, 1, 2, 3].map(n => <div className="v3-ops-skeleton" key={n} aria-hidden="true" />)}
  </section>;
}

export type PropertyListActions = { canCreate: boolean; canImport: boolean; emptyAction: { href: string } | null };

function Search({ q, locale }: { q: string; locale: Locale }) {
  const t = makeT(locale), c = propertyCopy(locale).list;
  return <form action="/m/properties" role="search" className="v3-ops-search">
    <label className="sr-only" htmlFor="v3-property-search">{t("i_search")}</label>
    <input id="v3-property-search" name="q" type="search" defaultValue={q} placeholder={t("i_search_ph_properties")} maxLength={80} />
    <button className="btn" type="submit">{t("i_search")}</button>
    {q && <Link className="btn" href={propertiesListHref()}>{c.clearSearch}</Link>}
  </form>;
}

export function PropertiesListView({ data, locale, params, actions }: {
  data: PropertyListResult | {state:"mgt175";list:ListData}; locale: Locale; params: PropertyListInput; actions: PropertyListActions;
}) {
  if(data.state==="mgt175") return <Mgt175List kind="properties" data={data.list} locale={locale} params={params} canCreate={actions.canCreate} emptyAction={actions.emptyAction?.href}/>;
  const t = makeT(locale), c = propertyCopy(locale), l = c.list;
  const title = <h1 className="sr-only">{t("s_e03a6ec")}</h1>;
  const q = data.state === "ready" ? data.q : String(params.q ?? "").trim().slice(0, 80);
  if (data.state !== "ready") return <section className="v3-ops" data-testid="v3-property-list">{title}
    <div className="v3-ops-card"><div className="v3-ops-toolbar"><Search q={q} locale={locale} /></div>
      {/* MGT-112-AC8: in place; the typed search is kept; the one action is the solid retry (GS-02). */}
      <div className="v3-ops-empty" role="alert"><p>{c.failed}</p>
        <Link className="btn pri" href={propertiesListHref({ q, page: params.page })}>{c.retry}</Link></div></div></section>;
  const { rows, page } = data;
  // total is the matching count (searchProperties): 0 means empty / no result; an empty page past the end is
  // neither, so it links back to page 1 with the search kept (Codex S1 r1).
  const empty = data.total === 0 && !q;
  return <section className="v3-ops" data-testid="v3-property-list">{title}
    {!empty && <header className="v3-ops-head">
      <p className="v3-ops-lead" data-testid="property-occupancy">{fill(c.occupancy, data.totals)}</p>
      {rows.length > 0 && <nav className="v3-ops-actions" aria-label={t("s_e03a6ec")}>
        {actions.canImport && <Link className="btn txt" href="/m/import" data-testid="import-link">{l.importText}</Link>}
        <a className="btn txt" href="/api/export" data-testid="export-properties">{l.exportText}</a>
        <Link className="btn txt" href="/m/archive">{l.archiveText}</Link>
        {actions.canCreate && <Link className="btn pri" href="/m/properties/new"><PropertyEntryStatus label={l.create} working={t("i_portal_working")} /></Link>}
      </nav>}
    </header>}
    <div className="v3-ops-card">
      {!empty && <div className="v3-ops-toolbar"><Search q={q} locale={locale} /></div>}
      {!rows.length ? empty ? <div className="v3-ops-empty">
        <EmptyIllustration name="home" /><h2>{t("es_PROP_title")}</h2><p>{t("es_PROP_reason")}</p>
        {actions.emptyAction && <Link className="btn pri" href={actions.emptyAction.href}>{t("es_PROP_action")}</Link>}
      </div> : data.total === 0 ? <div className="v3-ops-empty" role="status">
        {/* MGT-112-AC6 (Round 10 Q16): 「清除搜尋」 is the solid button and the only action. */}
        <EmptyIllustration name="search" /><h2>{l.noResult}</h2><p>{l.noResultHint}</p>
        <Link className="btn pri" href={propertiesListHref()}>{l.clearSearch}</Link>
      </div> : <div className="v3-ops-empty">
        <Link className="btn" href={propertiesListHref({ q, page: "1" })}>{t("i_search_prev")}</Link></div> :
      <table className="v3-ops-table"><thead><tr>
        <th scope="col">{t("s_e03a6ec")}</th><th scope="col">{c.status}</th><th scope="col"><span className="sr-only">{l.view}</span></th>
      </tr></thead>
        <LinkedRows>{rows.map(row => <tr key={row.id} data-testid="property-row">
          <td><span className="v3-ops-row-link">
            <strong>{displaySampleName(row.name)}</strong>
            <span>{[row.address, fill(l.rowOccupancy, { occupied: row.occupied, rooms: row.rooms })].filter(Boolean).join("・")}</span></span></td>
          <td data-label={c.status}><span className="v3-ops-badges">
            {propertyStatusLabels(row, locale).map((label, index) => <ManagerStatusTag status={propertyStatusLabels(row, "zh-TW")[index]} key={label}>{label}</ManagerStatusTag>)}</span></td>
          <td><Link data-row-link="" aria-label={`${l.view} ${displaySampleName(row.name)}`} className="btn v3-ops-action" href={`/m/properties/${row.id}`}>{l.view}</Link></td>
        </tr>)}</LinkedRows>
      </table>}
    </div>
    {rows.length > 0 && (page > 1 || data.hasNext) && <nav className="v3-ops-pager" aria-label={t("s_e03a6ec")}>
      {page > 1 && <Link className="btn" href={propertiesListHref({ q, page: String(page - 1) })}>{t("i_search_prev")}</Link>}
      {data.hasNext && <Link className="btn" href={propertiesListHref({ q, page: String(page + 1) })}>{t("i_search_next")}</Link>}
    </nav>}
  </section>;
}
