import { Suspense } from "react";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { BankV3Page, type BankSearchParams } from "@/components/v3/m/bank/page";
import { BankLoading } from "@/components/v3/m/bank/bank";
import { ManagementEmptyState } from "@/components/management-empty-state";
import { requireCurrentConsent } from "@/server/consent-gate";
import { makeT } from "@/i18n";
import { BankMatching } from "@/components/bank-matching";
import { bankBoard, bankMatchingEnabled } from "@/server/bank-matching";
import { ApproveForm, BankImport } from "@/components/dialogs";
import { RecordedAlert } from "@/components/recorded-row";
import { reportPanelOn } from "@/server/payment-panel-links";
import { matchReportHref } from "@/server/waiting-report-rows";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { sampleCsv } from "@/server/domain";
import { moneyLabel } from "@/server/format";
import { matchAbout } from "@/i18n/lanes/bank-suggestion";
import { bankMatchRows } from "@/server/bank-match-rows";
import { latestUnmatchedPayment } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function BankPage({ searchParams }: { searchParams: Promise<BankSearchParams> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const t = makeT(session.locale);
  const params = await searchParams;
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const matching = await bankMatchingEnabled(session);
  // R1-BANK redesigns the bank-matching board only. An org without `bank_matching` keeps today's import/match page
  // (also under brand_v3) instead of a v3 "unavailable" state (found on staging, deploy 10 preview).
  if (v3 && matching) {
    // The v3-only public stylesheet follows the existing shell/today asset convention.
    // eslint-disable-next-line @next/next/no-css-tags
    return <><link rel="stylesheet" href="/brand/v3/bank.css" /><Suspense fallback={<BankLoading locale={session.locale} />}><BankV3Page session={session} params={params} /></Suspense></>;
  }
  if (matching) {
    const board = await bankBoard(session);
    if (!board) throw new Error("Bank matching unavailable");
    return <><PageHeader title={t("i_nav_bank")} crumb={t("s_01cca89")} /><ErrorBanner t={t} error={params.error} /><BankMatching data={board} locale={session.locale} recorded={params.recorded ? { payment: board.suggestions.find(s => s.id === params.recorded)?.payment ?? params.recorded, line: params.line, panel: await reportPanelOn(session) } : undefined} empty={<ManagementEmptyState session={session} page="BANK" />} /></>;
  }
  const [payment, matches] = await Promise.all([latestUnmatchedPayment(session), bankMatchRows(session)]);
  // MGT-226-AC7: the match that wasn't approved, because that payment may already be recorded.
  const recordedHref = params.recorded ? await matchReportHref(session, params.recorded) : null;
  const sample = payment
    ? sampleCsv({
        paidOn: payment.paid_on,
        amountMinor: Number(payment.amount_minor),
        last5: payment.last5 ?? "00000",
        currency: payment.currency,
      })
    : "";
  return (
    <>
      <PageHeader title={t("i_nav_bank")} crumb={t("s_01cca89")} />
      <ErrorBanner t={t} error={params.error} />
      <div className="grid2">
        <div id="bank-import"><BankImport sample={sample} primary={matches.length > 0} /></div>
        <div className="card">
          <div className="hd">
            <h3>{t("i_match")}</h3>
          </div>
          {matches.length === 0 ? (
            <ManagementEmptyState session={session} page="BANK" />
          ) : (
            <table className="t rf">
              <tbody>
                {matches.map((match) => (
                  <tr key={match.id}>
                    <td>
                      <div>{matchAbout(displaySampleName(match.tenant), match.about, session.locale)}
                      <div className="small muted">
                        {[match.posted_on, match.last5].filter(Boolean).join(" · ")}
                      </div></div>
                    </td>
                    <td className="num" data-label={t("i_amount_label")}>
                      {moneyLabel(Number(match.amount), match.currency, session.locale)}
                    </td>
                    <td className="r">
                      {params.recorded === match.id && recordedHref ? <RecordedAlert locale={session.locale} href={recordedHref} /> : null}
                      <ApproveForm id={match.id} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  );
}
