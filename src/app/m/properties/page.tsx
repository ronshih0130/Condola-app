import { PropertyEntryStatus } from "@/components/property-entry-status";
import { ManagementEmptyState } from "@/components/management-empty-state";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { archiveCopy } from "@/i18n/record-archive";
import { makeT } from "@/i18n";
import { ListPager, ListSearch, listSummary } from "@/components/list-search";
import { PageHeader } from "@/components/ui";
import { searchProperties } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { Suspense } from "react";
import { dailyOpsPanelEnabledForOrg } from "@/server/b057-daily-ops-flags";
import { PropertiesListV3Page } from "@/components/v3/m/properties/list-page";
import { PropertiesListLoading } from "@/components/v3/m/properties/list";

export const dynamic = "force-dynamic";

export default async function PropertiesPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const raw = await searchParams;
  // B-057 S1: brand_v3 + daily_ops_panel (fail closed). OFF renders today's page unchanged.
  if (await dailyOpsPanelEnabledForOrg(session.orgId)) {
    // eslint-disable-next-line @next/next/no-css-tags
    return <><link rel="stylesheet" href="/brand/v3/ops-list.css" /><Suspense key={`${(raw as {tab?:string}).tab ?? "all"}:${raw.q ?? ""}:${raw.page ?? ""}`} fallback={<PropertiesListLoading locale={session.locale} />}><PropertiesListV3Page session={session} params={raw} /></Suspense></>;
  }
  const t = makeT(session.locale);
  const result = await searchProperties(session, raw);
  const { rows, q, page, hasNext, total, from, to } = result;
  const summary = listSummary(t, result);
  return (
    <>
      <PageHeader
        title={t("s_e03a6ec")}
        actions={rows.length > 0 ?
          <>
            <Link className="btn" href="/m/archive">{archiveCopy(session.locale).entry}</Link>
            <a className="btn" href="/api/export" data-testid="export-properties">
              {t("s_de922fa")}
            </a>
            {session.role === "admin" || session.role === "manager" ? (
              <Link className="btn" href="/m/import" data-testid="import-link">
                {t("im_title")}
              </Link>
            ) : null}
            <Link className="btn pri" href="/m/properties/new">
              <PropertyEntryStatus label={`+ ${t("s_aed91da")}`} working={t("i_portal_working")} />
            </Link>
          </> : null
        }
      />
      <div className="card">
        <ListSearch
          action="/m/properties"
          q={q}
          label={t("i_search")}
          placeholder={t("i_search_ph_properties")}
          clearLabel={t("i_search_clear")}
        />
        {rows.length === 0 ? <ManagementEmptyState session={session} page={q || page > 1 ? "SRCH" : "PROP"} actionHref={q || page > 1 ? "/m/properties" : undefined} /> : (
        <table className="t rf" data-testid="property-list">
          <thead>
            <tr>
              <th>{t("s_f19d4fb")}</th>
              <th>{t("s_d2c40b1")}</th>
              <th>{t("i_room")}</th>
              <th>{t("i_occ")}</th>
              <th>{t("i_owner")}</th>
              <th>{t("i_currency_label")}</th>
            </tr>
          </thead>
          <LinkedRows>
            {rows.map((row) => (
              <tr key={row.id} className="click">
                <td>
                  <Link className="hit" href={`/m/properties/${row.id}`}>
                    <b>{displaySampleName(row.name)}</b>
                  </Link>
                  <div className="small muted">{row.address_display}</div>
                </td>
                <td data-label={t("s_d2c40b1")}>{row.rental_mode === "by_room" ? t("i_by_room") : t("i_whole_unit")}</td>
                <td data-label={t("i_room")}>{row.rooms}</td>
                <td data-label={t("i_occ")}>
                  {row.occupied}/{row.rooms}
                </td>
                <td data-label={t("i_owner")}>{row.owner_name ? displaySampleName(row.owner_name) : ""}</td>
                <td data-label={t("i_currency_label")}>{row.currency}</td>
              </tr>
            ))}
          </LinkedRows>
        </table>
        )}
      </div>
      <ListPager
        path="/m/properties"
        q={q}
        page={page}
        hasNext={hasNext}
        prevLabel={t("i_search_prev")}
        nextLabel={t("i_search_next")}
        summary={summary}
        total={total}
        from={from}
        to={to}
      />
    </>
  );
}
