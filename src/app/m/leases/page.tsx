import { Suspense } from "react";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { LeasesV3Page } from "@/components/v3/m/leases/page";
import { LeasesLoading } from "@/components/v3/m/leases/leases";
import { ManagementEmptyState } from "@/components/management-empty-state";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { dictionary, makeT } from "@/i18n";
import { ListPager, ListSearch, listSummary } from "@/components/list-search";
import { Cell, RfTable } from "@/components/rf";
import { PageHeader, statusClass, statusKey } from "@/components/ui";
import { formatDate, moneyLabel } from "@/server/format";
import { searchLeases } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function LeasesPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const raw = await searchParams;
  if (await brandV3EnabledForOrg(session.orgId)) {
    // eslint-disable-next-line @next/next/no-css-tags
    return <><link rel="stylesheet" href="/brand/v3/leases.css" /><Suspense key={`${(raw as {tab?:string}).tab ?? "all"}:${raw.q ?? ""}:${raw.page ?? ""}`} fallback={<LeasesLoading locale={session.locale} />}><LeasesV3Page session={session} params={raw} /></Suspense></>;
  }
  const t = makeT(session.locale);
  const dict = dictionary(session.locale);
  const result = await searchLeases(session, raw);
  const { rows, q, page, hasNext, total, from, to } = result;
  const summary = listSummary(t, result);
  const money = (minor: string, currency: string) => moneyLabel(Number(minor), currency, session.locale);
  return (
    <>
      <PageHeader
        title={t("s_fba85ae")}
        actions={rows.length > 0 ?
          <Link className="btn pri" href="/m/leases/new">
            + {t("s_e96eefc")}
          </Link> : null
        }
      />
      <div className="card">
        <ListSearch action="/m/leases" q={q} label={t("i_search")} placeholder={t("i_search_ph_leases")} clearLabel={t("i_search_clear")} />
        {rows.length === 0 ? <ManagementEmptyState session={session} page={q || page > 1 ? "SRCH" : "LEASE"} actionHref={q || page > 1 ? "/m/leases" : undefined} /> : (
        <RfTable testId="lease-list">
          <thead>
            <tr>
              <th>{t("s_74f19b0")}</th>
              <th>{t("i_space")}</th>
              <th>{t("i_term")}</th>
              <th>{t("i_rent_label")}</th>
              <th>{t("i_deposit_label")}</th>
              <th>{t("i_elec")}</th>
              <th>{t("i_status")}</th>
            </tr>
          </thead>
          <LinkedRows>
            {rows.map((row) => (
              <tr key={row.id} className="click">
                <Cell>
                  <Link className="hit" href={`/m/leases/${row.id}`}>
                    {displaySampleName(row.tenant)}
                  </Link>
                </Cell>
                <Cell label={t("i_space")}>{displaySampleName(row.place)}</Cell>
                <Cell label={t("i_term")}>
                  {formatDate(row.start_date, session.locale, session.calendar, dict)} – {formatDate(row.end_date, session.locale, session.calendar, dict)}
                </Cell>
                <Cell label={t("i_rent_label")}>
                  <span data-testid="lease-rent" data-currency={row.currency.trim()}>{money(row.rent, row.currency)}</span>
                </Cell>
                <Cell label={t("i_deposit_label")}>
                  <span data-testid="lease-deposit" data-currency={row.currency.trim()}>{money(row.deposit, row.currency)}</span>
                </Cell>
                <Cell label={t("i_elec")}>
                  {row.electricity === "even"
                    ? t("i_split_even")
                    : row.electricity === "sub_meter"
                      ? t("i_split_sub")
                      : row.electricity === "days_occupied"
                        ? t("i_split_days")
                        : row.electricity === "shared"
                          ? t("i_elec_shared")
                          : row.electricity || t("i_elec_unset")}
                </Cell>
                <Cell label={t("i_status")}>
                  <span className={`chip ${statusClass(row.status)}`}>{t(statusKey(row.status))}</span>
                </Cell>
              </tr>
            ))}
          </LinkedRows>
        </RfTable>
        )}
      </div>
      <ListPager
        path="/m/leases"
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
