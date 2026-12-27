import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { WaitMark } from "@/components/v3/wait-mark";
import { requireCurrentConsent } from "@/server/consent-gate";
import { makeT } from "@/i18n";
import { PayDialog } from "@/components/dialogs";
import { ErrorBanner, chargeKey } from "@/components/ui";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { electricityMonthLabel, moneyLabel, signedMoney } from "@/server/format";
import { tenantPayeeVisible, unsignedRentNoteKey } from "@/server/pay-note";
import { tenantLeaseMoney } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { selectedLease } from "@/lib/tenant-lease";
import { tenantNotificationScope } from "@/components/v3/notifications/tenant-landing";
import { TenantPayee } from "@/components/tenant-payee";
import { TenantBillSummary, TenantPaymentHistory } from "@/components/tenant-payment-history";
import { tenantPaymentHistoryCopy } from "@/i18n/tenant-payment-history";
import { tenantPaymentHistory } from "@/server/tenant-payment-history";
import { tenantEndedLeaseBills } from "@/server/ended-lease-bills";
import { EndedBills, EndedBillsLine, EndedLeasesLink } from "@/components/v3/tenant/ended-bills";
import { EndedBillsLineV4, EndedBillsV4, NoBillsV4 } from "@/components/v4/tenant-past";
import { pageBrandV4 } from "@/server/brand-v4";
import { ENDED_BILLS_PATH, endedLeaseHome } from "@/lib/tenant-pay-home";
import { redirect } from "next/navigation";
import { openLeaseCompany } from "@/lib/lease-open";
import { getSession } from "@/server/session";
import { actionRecordPayment } from "@/server/actions";
import { actionEditTenantReport, actionWithdrawTenantReport } from "@/server/b117-report-actions";
import { TenantPayV3Route } from "@/components/v3/tenant/pay-route";

export const dynamic = "force-dynamic";

export default async function TenantPayPage({ searchParams }: { searchParams: Promise<{ error?: string; done?: string; cursor?: string | string[]; reportId?: string | string[]; report?: string | string[]; edit?: string | string[]; withdraw?: string | string[]; ended?: string | string[] }> }) {
  await requireCurrentConsent(undefined, "page");
  // B-090 (OQ-107, REVIEW-CHECKLIST 13): the flag is read right after consent and session, before any data read.
  const current = await getSession();
  const v3 = await brandV3EnabledForOrg(current.orgId);
  // B-064 (via=n only, brand_v3 only): the notification's lease before the picker fallback; a lost lease is N-DEEP.
  const scope = v3 ? await tenantNotificationScope(current, searchParams, "pay") : null;
  if (scope?.state === "denied") return scope.page;
  // TEN-64 (Brand 3.0 only): the open bills of leases that have ended.
  const ended = v3 ? await tenantEndedLeaseBills(current) : null;
  const showsEnded = ended !== null && (ended.state !== "ready" || ended.bills.length > 0);
  const v4 = ended !== null && await pageBrandV4(current.orgId);
  if (showsEnded && (await searchParams).ended === "1") return v4 ? <EndedBillsV4 result={ended} locale={current.locale} href={ENDED_BILLS_PATH} /> : <EndedBills result={ended} locale={current.locale} href={ENDED_BILLS_PATH} />;
  const { session, lease } = scope?.state === "ok" ? { session: current, lease: scope.lease } : await selectedLease(current, v3 ? (await searchParams).report === "1" ? "/t/pay?report=1" : "/t/pay" : undefined);
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const params = await searchParams;
  if (!lease && ended) {
    // AC1: one lease, its page. A redirect while the page renders replaces the address, so "back" doesn't come here again.
    // AC6: no jump while another ended lease can't be read; the page says so beside the one that can.
    if (ended.state === "ready" && ended.bills.length === 1 && !ended.unreadable) redirect(endedLeaseHome(ended.bills[0].leaseId));
    if (showsEnded) return v4 ? <EndedBillsV4 result={ended} locale={session.locale} href="/t/pay" /> : <EndedBills result={ended} locale={session.locale} href="/t/pay" />;
    if (ended.state === "ready" && ended.hasEnded) return v4 ? <NoBillsV4 locale={session.locale} /> : <><p>{t("i_empty")}</p><EndedLeasesLink locale={session.locale} /></>;
  }
  if (!lease) return <p>{t("i_empty")}</p>;
  if (v3 && params.report === "1") openLeaseCompany(session, lease, "/t/pay?report=1");
  if (v3) openLeaseCompany(session, lease, "/t/pay");
  const endedLine = !showsEnded ? null : v4 ? <EndedBillsLineV4 result={ended} locale={session.locale} /> : <EndedBillsLine result={ended} locale={session.locale} />;
  // The older body has no 4.0 frame of its own.
  const legacyLine = v4 && endedLine ? <div className="b4"><div className="b4-region">{endedLine}</div></div> : endedLine;
  /** The existing 繳款 body (brand_v3 OFF, and brand_v3 ON while the payment-history gate is off), unchanged. */
  const legacyPay = async () => {
    const cursor = Array.isArray(params.cursor) ? '!' : params.cursor;
    const reportId = Array.isArray(params.reportId) ? '!' : params.reportId;
    const initialHistory = await tenantPaymentHistory(session, lease.lease_id, { view: 'current' });
    const history = initialHistory.state === 'ready' && (cursor !== undefined || reportId !== undefined)
      ? await tenantPaymentHistory(session, lease.lease_id, { view: 'current', cursor, reportId }) : initialHistory;
    if (history.state === 'unavailable') return <div><h2>{t("i_rich_pay")}</h2><p role="status">{tenantPaymentHistoryCopy(session.locale).unavailable}</p></div>;
    if (history.state === 'ready') {
      return <div>
        <h2>{t("i_rich_pay")}</h2>
        <ErrorBanner t={t} error={params.error} />
        <p>{displaySampleName([lease.property_name, lease.unit_label, lease.room_label].filter(Boolean).join(' '))}</p>
        <TenantBillSummary data={history} locale={session.locale} showLines />
        {history.lease.legacyPayeeVisible && <TenantPayee session={session} leaseId={lease.lease_id} />}
        {history.lease.canReport && <div id="report-payment"><PayDialog leaseId={lease.lease_id} dueMinor={history.bill.balanceMinor} currency={history.bill.currency} label={t("i_report_pay")} returnTo="tenant" /></div>}
        {legacyLine}
        <TenantPaymentHistory v3={v3} data={history} locale={session.locale} pathname="/t/pay" cursor={cursor} selectedReport={reportId} />
        <p className="fn">{t("i_pay_direct", { brand: t("i_brand") })}</p>
      </div>;
    }
    const money = await tenantLeaseMoney(session, lease.lease_id);
    if (!money) return <p>{t("i_empty")}</p>;
    const billEmpty =
      money.dueMinor <= 0 &&
      money.rentLines.length === 0 &&
      money.depositLines.length === 0 &&
      money.utilityLines.length === 0 &&
      money.otherLines.length === 0;
    const billLines = [...money.rentLines, ...money.depositLines, ...money.utilityLines, ...money.otherLines];
    const payeeLines = billLines.length === 0 && money.dueMinor > 0 ? undefined : billLines;
    const noteKey = unsignedRentNoteKey(money.lease.status, billEmpty);
    return (
      <div>
        <h2>{t("i_rich_pay")}</h2>
        <ErrorBanner t={t} error={params.error} />
        {params.done ? <div className="alert ok">{v3 ? <WaitMark /> : null}{t("i_pay_submitted")}</div> : null}
        <p>
          {displaySampleName(money.lease.place)}
        </p>
        {noteKey ? (
          <p className="small" data-testid="unsigned-rent-note">{t(noteKey)}</p>
        ) : (
          <>
            {money.rentLines.map((line, index) => (
              <p key={`rent-${line.amount}-${index}`} data-testid="tenant-rent-line">
                {t("i_charge_rent")} {moneyLabel(Number(line.amount), money.currency, session.locale)}
              </p>
            ))}
            {money.depositLines.map((line, index) => (
              <p key={`deposit-${line.amount}-${index}`} data-testid="tenant-deposit-line">
                {t("i_charge_deposit")} {moneyLabel(Number(line.amount), money.currency, session.locale)}
              </p>
            ))}
            {money.utilityLines.map((line, index) => (
              <p key={`${line.description}-${index}`} data-testid="tenant-utility-line">
                {electricityMonthLabel(line.periodStart, line.description && line.description !== "utility" ? line.description : t("i_charge_utility"))}{" "}
                {moneyLabel(Number(line.amount), money.currency, session.locale)}
              </p>
            ))}
            {money.otherLines.map((line, index) => (
              <p key={`other-${line.chargeType}-${index}`} data-testid="tenant-other-line" data-charge-type={line.chargeType}>
                {line.description || t(chargeKey(line.chargeType))} {signedMoney(Number(line.amount), money.currency, session.locale, v2)}
              </p>
            ))}
            <p className="b" data-testid="tenant-bill">{t("i_pay_total")} {moneyLabel(money.dueMinor, money.currency, session.locale)}</p>
            {tenantPayeeVisible(money.lease.status, billEmpty, payeeLines) && <TenantPayee session={session} leaseId={lease.lease_id} />}
            {money.dueMinor <= 0 ? (
              <div className={money.depositSettled ? "alert" : "alert ok"} data-testid="pay-status">{money.depositSettled ? tenantPaymentHistoryCopy(session.locale).nonpayable : t("i_pay_settled")}</div>
            ) : (
              <PayDialog
                leaseId={lease.lease_id}
                dueMinor={money.dueMinor}
                currency={money.currency}
                label={t("i_report_pay")}
                returnTo="tenant"
                status={money.paidMinor > 0 ? t("i_pay_partial") : undefined}
              />
            )}
          </>
        )}
        {legacyLine}
        <p className="fn">{t("i_pay_direct", { brand: t("i_brand") })}</p>
      </div>
    );
  };
  // B-090 slice 2, RT-PAY / RT-REPORT (TEN-52, TEN-53): under brand_v3 the 繳款 page and the 回報已繳 form, which posts to
  // the existing report action. While tenant_payment_history is not live for the org the v3 reader answers "off" and
  // the existing body above renders inside the v3 shell. brand_v3 OFF: the existing body, unchanged.
  if (v3) {
    return <TenantPayV3Route session={session} leaseId={lease.lease_id} company={lease.firm_name} brand={t("i_brand")} action={actionRecordPayment}
      place={displaySampleName([lease.property_name, lease.unit_label, lease.room_label].filter(Boolean).join(' '))}
      report={params.report === "1"} errorKey={typeof params.error === "string" && params.error ? params.error : undefined} legacy={legacyPay}
      edit={typeof params.edit === "string" ? params.edit : undefined} withdraw={typeof params.withdraw === "string" ? params.withdraw : undefined}
      {...(endedLine && { endedLine })}
      change={{ edit: actionEditTenantReport, withdraw: actionWithdrawTenantReport }}
      // B-064 notification landing (via=n only): the route re-validates its lease and item (PLT-43-AC2, AC8).
      {...((params as Record<string, unknown>).via === "n" ? { landing: params as Record<string, string | string[] | undefined> } : {})} />;
  }
  return legacyPay();
}
