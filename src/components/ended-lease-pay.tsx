import type { ReactNode } from "react";
import { makeT } from "@/i18n";
import { leaseEndCopy } from "@/i18n/lanes/b124-lease-end";
import { tenantPaymentHistoryCopy } from "@/i18n/tenant-payment-history";
import { PayDialog } from "@/components/dialogs";
import { ErrorBanner } from "@/components/ui";
import { TenantPayee } from "@/components/tenant-payee";
import { TenantPaymentHistory } from "@/components/tenant-payment-history";
import { TenantWithdrawForm } from "@/components/v3/tenant/pay";
import { TenantPayV3Route } from "@/components/v3/tenant/pay-route";
import { actionRecordPayment } from "@/server/actions";
import { actionEditTenantReport, actionWithdrawTenantReport } from "@/server/b117-report-actions";
import { tenantReportEditEnabledForOrg } from "@/server/b117-report-change";
import { moneyLabel } from "@/server/format";
import { tenantPaymentHistory } from "@/server/tenant-payment-history";
import { endedLeaseHome } from "@/lib/tenant-pay-home";
import type { Session } from "@/server/types";
import { errorText } from "@/i18n/errors";
import { OwnReportsV4 } from "@/components/v4/tenant-past";

/**
 * TEN-59-AC1 on /t/history/[leaseId], while a bill of the ended lease is open: the approved label, then what 繳款 shows
 * (the bill, the payment account, the report form and a waiting report), for this lease and leading back to its page.
 */
export function EndedLeaseLabel({ session }: { session: Session }) {
  return <div className="v3-tenant-pay"><p><strong className="t-pay-badge t-pay-warn" data-testid="tenant-lease-ended-due">{leaseEndCopy(session.locale).leaseEnded}</strong></p></div>;
}

const text = (value: string | string[] | undefined) => typeof value === "string" && value ? value : undefined;

/** brand_v3 with the payment history on: the 繳款 body itself. */
export function EndedLeasePayV3({ session, leaseId, company, place, params }: {
  session: Session; leaseId: string; company: string; place: string; params: Record<string, string | string[] | undefined>;
}) {
  return <TenantPayV3Route ended session={session} leaseId={leaseId} company={company} brand={makeT(session.locale)("i_brand")} place={place}
    action={actionRecordPayment} change={{ edit: actionEditTenantReport, withdraw: actionWithdrawTenantReport }}
    report={params.report === "1"} errorKey={text(params.error)} edit={text(params.edit)} withdraw={text(params.withdraw)} legacy={async () => null} />;
}

/** The older 繳款 body: the account and 「回報付款」 for what is not reported yet. `bill` is the page's own bill summary. */
export function EndedLeasePay({ session, leaseId, due, bill }: {
  session: Session; leaseId: string; due: { currency: string; balanceMinor: number; pendingMinor: number }; bill: ReactNode;
}) {
  const t = makeT(session.locale), copy = tenantPaymentHistoryCopy(session.locale), rest = due.balanceMinor - due.pendingMinor;
  return <>
    {bill ?? <p className="b" data-testid="tenant-bill">{t("i_pay_total")} {moneyLabel(due.balanceMinor, due.currency, session.locale)}</p>}
    {!bill && due.pendingMinor > 0 ? <div data-testid="tenant-ended-pending"><p>{copy.pending}</p><p className="small">{copy.pendingNote}</p></div> : null}
    <TenantPayee session={session} leaseId={leaseId} />
    {rest > 0 ? <div id="report-payment"><PayDialog leaseId={leaseId} dueMinor={rest} currency={due.currency} label={t("i_report_pay")} returnTo="tenant" ended /></div> : null}
    <p className="fn">{t("i_pay_direct", { brand: t("i_brand") })}</p>
  </>;
}

/**
 * TEN-64: somebody who lived there without signing sees the reports of their own, and takes one back that still waits
 * (the gate of 修改／撤回 on 繳款). Nothing here reads or names the lease's bill.
 */
export async function EndedLeaseOwnReports({ session, leaseId, data, cursor, selectedReport, withdraw, errorKey, v4 = false }: {
  session: Session; leaseId: string; data: Extract<Awaited<ReturnType<typeof tenantPaymentHistory>>, { state: "ready" }>; cursor?: string; selectedReport?: string;
  withdraw: string | string[] | undefined; errorKey: string | undefined; /** The company's look is Brand 4.0. */ v4?: boolean;
}) {
  const page = endedLeaseHome(leaseId), can = await tenantReportEditEnabledForOrg(session.orgId), target = can ? text(withdraw) : undefined;
  // The reader finds a report of the caller's own only; any other id shows no question.
  const found = target ? await tenantPaymentHistory(session, leaseId, { view: "ended", reportId: target }) : null;
  const report = found?.state === "ready" ? found.reports.find(r => r.status === "submitted") : undefined;
  if (v4) return <OwnReportsV4 data={data} leaseId={leaseId} locale={session.locale} calendar={session.calendar} later={Boolean(cursor || selectedReport)} withdraw={can} asked={report}
    error={errorKey ? errorText(makeT(session.locale), errorKey) : undefined} renderId={globalThis.crypto.randomUUID()} action={actionWithdrawTenantReport} />;
  return <>
    {report ? <div className="v3-tenant-pay"><TenantWithdrawForm report={{ id: report.id, ...report.current }} locale={session.locale} errorKey={errorKey} renderId={globalThis.crypto.randomUUID()}
      action={actionWithdrawTenantReport} leaseId={leaseId} home={page} /></div> : <ErrorBanner t={makeT(session.locale)} error={errorKey} />}
    <TenantPaymentHistory data={data} locale={session.locale} pathname={page} cursor={cursor} selectedReport={selectedReport} allowReport={false} balance={false} withdraw={can} />
  </>;
}
