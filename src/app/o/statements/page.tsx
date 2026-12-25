import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { Suspense } from "react";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { OwnerReportPage, OwnerReportLoading } from "@/components/v3/o/report/page";
import { requireCurrentConsent } from "@/server/consent-gate";
import { OwnerReportLoadingV4, OwnerReportPageV4 } from "@/components/v4/owner-report";
import { pageBrandV4 } from "@/server/brand-v4";
import { OwnerJoinedNotice } from "@/components/owner-joined-notice";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { isS3Statement, moneyLabel, ownerSettlementBig, signedMoney, statementPeriodNetBig } from "@/server/statement-format";
import { listStatements } from "@/server/queries";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function OwnerStatementsPage({ searchParams }: { searchParams: Promise<{ month?: string | string[] }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (await brandV3EnabledForOrg(session.orgId)) {
    const { month } = await searchParams;
    if (await pageBrandV4(session.orgId)) return <>
      <OwnerJoinedNotice />
      <Suspense key={typeof month === "string" ? month : "latest"} fallback={<OwnerReportLoadingV4 locale={session.locale} />}><OwnerReportPageV4 session={session} month={month} /></Suspense>
    </>;
    return <>
      <OwnerJoinedNotice />
      <Suspense key={typeof month === "string" ? month : "latest"} fallback={<OwnerReportLoading locale={session.locale} />}>
        <OwnerReportPage session={session} month={month} />
      </Suspense>
    </>;
  }
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const rows = await listStatements(session).catch(() => null);
  if (!rows) return <p role="alert">{brandV3OwnerStateCopy(session.locale).error}</p>;
  return (
    <div>
      <h2>{t("i_owner_nav_stmt")}</h2>
      {rows.length === 0 ? (
        <p>{t("i_statement_empty")}</p>
      ) : (
        rows.map((row) => {
          if (row.unavailable) return (
            <p key={row.id}>
              {row.period_start.slice(0, 7)} · {row.currency} · <span role="alert">{brandV3OwnerStateCopy(session.locale).error}</span>
            </p>
          );
          const figures = ownerSettlementBig({
            opening: row.opening,
            rent: row.rent,
            other: row.other,
            fee: row.fee,
            expenses: row.expenses,
            payouts: row.payouts,
            closing: row.closing,
          });
          const payable = isS3Statement(row.calculationPolicy) ? figures.closing : statementPeriodNetBig(figures);
          const amount = payable < 0
            ? signedMoney(payable, row.currency, session.locale, v2)
            : moneyLabel(payable, row.currency, session.locale);
          return (
            <p key={row.id}>
              <Link href={`/o/statements/${row.id}`}>
                {row.period_start.slice(0, 7)} ·{" "}
                {payable < 0 ? (
                  <span className="chip warn" data-testid="owner-owes">
                    {t("owner_owes")} {v2 ? <span className="amount-neg">{amount}</span> : amount}
                  </span>
                ) : (
                  amount
                )}
              </Link>
            </p>
          );
        })
      )}
    </div>
  );
}
