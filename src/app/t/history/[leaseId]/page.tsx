import Link from '@/components/link';
import { redirect } from 'next/navigation';
import { tenantLeaseHistoryCopy } from '@/i18n/tenant-lease-history';
import { requireCurrentConsent } from '@/server/consent-gate';
import { getSession } from '@/server/session';
import { tenantEndedLeaseDetail } from '@/server/tenant-lease-history';
import { tenantPaymentHistory } from '@/server/tenant-payment-history';
import { TenantBillSummary, TenantPaymentHistory } from '@/components/tenant-payment-history';
import { tenantPaymentHistoryCopy } from '@/i18n/tenant-payment-history';
import { signedPdfUploadedAt } from '@/server/paper-lease-history-time';
import { makeT } from '@/i18n';
import { ErrorBanner } from '@/components/ui';
import { EndedLeaseLabel, EndedLeaseOwnReports, EndedLeasePay, EndedLeasePayV3 } from '@/components/ended-lease-pay';
import { TenantSettlementEntry } from '@/components/v3/topup/entry';
import { NotificationContextLine, NotificationStyles } from '@/components/v3/notifications/notifications';
import { readNotificationContext } from '@/lib/notification-context';
import { ownerPrivacy } from '@/server/auth';
import { brandV3EnabledForOrg } from '@/server/brand-v3';
import { endedLeaseDue } from '@/server/ended-lease-pay';
import { errorText } from '@/i18n/errors';
import { pageBrandV4 } from '@/server/brand-v4';
import { pastLeaseContract } from '@/server/past-lease-contract';
import { sentSettlement } from '@/server/sent-settlement';
import { pastPlace } from '@/components/v4/past-line';
import { PastLeaseV4, PastPaymentsFailed } from '@/components/v4/tenant-past';

export const dynamic = 'force-dynamic';
export default async function TenantHistoryDetail({ params, searchParams }: { params: Promise<{ leaseId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireCurrentConsent(undefined, 'page', '/t/history');
  const session = await getSession();
  if (session.kind !== 'tenant') redirect('/m');
  const v3 = await brandV3EnabledForOrg(session.orgId), v4 = v3 && await pageBrandV4(session.orgId);
  const { leaseId } = await params;
  const t = tenantLeaseHistoryCopy(session.locale);
  const result = await tenantEndedLeaseDetail(session, leaseId);
  const query = await searchParams;
  const cursor = Array.isArray(query.cursor) ? '!' : query.cursor;
  const reportId = Array.isArray(query.reportId) ? '!' : query.reportId;
  const initialPayments = result.state === 'unavailable' ? null : await tenantPaymentHistory(session, leaseId, { view: 'ended' });
  const payments = initialPayments?.state === 'ready' && (cursor !== undefined || reportId !== undefined)
    ? await tenantPaymentHistory(session, leaseId, { view: 'ended', cursor, reportId }) : initialPayments;
  // TEN-59-AC1: while a bill of this lease is open, the bill, the payment account and the report form of 繳款 show here.
  const due = result.state === 'unavailable' ? null : await endedLeaseDue(session, leaseId);
  // CoS, 2026-12-23: somebody who lived there without signing sees no bill, amount or payment page; only reports of their own.
  const hidden = due?.state === 'hidden';
  const ownReports = hidden && payments?.state === 'ready' && payments.reports.length > 0 ? payments : null;
  const open = due?.state === 'ready' && due.balanceMinor > 0 ? due : null;
  // A report that is still waiting when the last bill has been paid another way: its state and 撤回 stay, as on 繳款.
  const waiting = due?.state === 'ready' && due.pendingMinor > 0;
  // TEN-59-AC2: a bill that was voided, written off or settled from the deposit keeps its line in 之前的繳款.
  const stopped = due?.state === 'ready' && due.stopped;
  const bodyV3 = (open || waiting || stopped) && v3 && payments?.state === 'ready';
  const error = typeof query.error === 'string' ? query.error : undefined;
  const context = v3 ? readNotificationContext(query) : null;
  if (v4) {
    const shared = { locale: session.locale, calendar: session.calendar, page: `/t/history/${encodeURIComponent(leaseId)}` }, message = error ? errorText(makeT(session.locale), error) : null;
    if (result.state === 'unavailable') return <PastLeaseV4 {...shared} result={result} owing={false} lead={false} settled={false} />;
    const settled = (await sentSettlement(session, leaseId)).state === 'ready';
    const contract = hidden ? undefined : await pastLeaseContract(session, leaseId);
    const failed = !hidden && (payments?.state === 'unavailable' || due?.state === 'unavailable'), body = !hidden && !failed && payments?.state === 'ready';
    return <PastLeaseV4 {...shared} result={result} contract={contract} owing={Boolean(open)} lead={body && Boolean(open || waiting)} settled={settled}
      creditMinor={body && payments?.state === 'ready' && payments.bill.state === 'credit' ? { amount: Math.abs(payments.bill.balanceMinor), currency: payments.bill.currency } : undefined}
      notice={<>{context ? <><NotificationStyles /><NotificationContextLine context={context} locale={session.locale} now={new Date()} /></> : null}{message && !body && !ownReports ? <p className="b4-note danger" role="alert" data-testid="error-banner">{message}</p> : null}</>}>
      {ownReports ? <EndedLeaseOwnReports v4 session={session} leaseId={leaseId} data={ownReports} cursor={cursor} selectedReport={reportId} withdraw={query.withdraw} errorKey={error} />
        : failed ? <PastPaymentsFailed locale={session.locale} page={shared.page} />
        : body ? <EndedLeasePayV3 session={session} leaseId={leaseId} company={(await ownerPrivacy(session.orgId)).name} params={query} place={pastPlace(result.lease)} />
        : open ? <div className="b4-tenant b4-keep"><EndedLeasePay session={session} leaseId={leaseId} due={open} bill={null} /></div> : null}
    </PastLeaseV4>;
  }
  return <main data-testid="tenant-history-detail"><Link href="/t/history">{t.back}</Link><h1>{t.title}</h1>{result.state === 'unavailable' ? <p role="status">{t.unavailable}</p> : <>
    <h2>{result.lease.propertyLabel} / {result.lease.unitLabel}{result.lease.roomLabel ? ` / ${result.lease.roomLabel}` : ''}</h2>
    <p>{t.dates}{session.locale === "zh-TW" ? "：" : ": "}{result.lease.startsOn}–{result.lease.endsOn ?? t.noEnd} ({t.ended})</p>
    {(result.lease.archive.property || result.lease.archive.unit || result.lease.archive.room) && <p>{t.archived}</p>}
    {context && <><NotificationStyles /><NotificationContextLine context={context} locale={session.locale} now={new Date()} /></>}
    {open && <EndedLeaseLabel session={session} />}
    {!bodyV3 && !ownReports && <ErrorBanner t={makeT(session.locale)} error={error} />}
    {hidden ? (ownReports && <EndedLeaseOwnReports session={session} leaseId={leaseId} data={ownReports} cursor={cursor} selectedReport={reportId} withdraw={query.withdraw} errorKey={error} />) : payments?.state === 'unavailable' || due?.state === 'unavailable' ? <p role="status">{tenantPaymentHistoryCopy(session.locale).unavailable}</p> : bodyV3 && result.state === 'ready' ? <EndedLeasePayV3 session={session} leaseId={leaseId} company={(await ownerPrivacy(session.orgId)).name} params={query}
      place={[result.lease.propertyLabel, result.lease.unitLabel, result.lease.roomLabel].filter(Boolean).join(' ')} /> : payments?.state === 'ready' ? <>{open ? <EndedLeasePay session={session} leaseId={leaseId} due={open} bill={<TenantBillSummary data={payments} locale={session.locale} showLines />} /> : <TenantBillSummary data={payments} locale={session.locale} />}<TenantPaymentHistory data={payments} locale={session.locale} pathname={`/t/history/${leaseId}`} cursor={cursor} selectedReport={reportId} allowReport={false} /></> : open ? <EndedLeasePay session={session} leaseId={leaseId} due={open} bill={null} /> : null}
    {v3 && <TenantSettlementEntry session={session} leaseId={leaseId} />}
    <h2>{t.papers}</h2>{result.pdfAvailability === 'unavailable' ? <p>{t.papersUnavailable}</p> : result.pdfs.length === 0 ? <p>{t.noPapers}</p> : <ul>{result.pdfs.map(pdf => { const uploaded = signedPdfUploadedAt(pdf.uploadedAt, session.locale, session.calendar); return <li key={pdf.id}>{pdf.current ? t.current : t.prior} — {t.uploaded}{session.locale === "zh-TW" ? "：" : ": "}<time dateTime={pdf.uploadedAt}>{uploaded?.label ?? t.papersUnavailable}</time> — <Link href={`/t/history/${result.lease.leaseId}/signed/${pdf.id}`}>{t.download}</Link></li>; })}</ul>}
  </>}</main>;
}
