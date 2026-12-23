import type { ReactNode } from "react";
import { makeT } from "@/i18n";
import { leaseEndCopy } from "@/i18n/lanes/b124-lease-end";
import { tenantPaymentHistoryCopy } from "@/i18n/tenant-payment-history";
import { PayDialog } from "@/components/dialogs";
import { TenantPayee } from "@/components/tenant-payee";
import { TenantPayV3Route } from "@/components/v3/tenant/pay-route";
import { actionRecordPayment } from "@/server/actions";
import { actionEditTenantReport, actionWithdrawTenantReport } from "@/server/b117-report-actions";
import { moneyLabel } from "@/server/format";
import type { Session } from "@/server/types";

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
