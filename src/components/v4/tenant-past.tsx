import type { ReactNode } from "react";
import Link from "@/components/link";
import { dictionary, makeT, type Locale } from "@/i18n";
import { leaseEndCopy } from "@/i18n/lanes/b124-lease-end";
import { sentSettlementCopy } from "@/i18n/lanes/brand-v3-sent-settlement";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { brandV3TenantPayCopy } from "@/i18n/lanes/brand-v3-tenant-pay";
import { signerCopy3 } from "@/i18n/lanes/brand-v3-signer";
import { slashDay } from "@/i18n/lanes/brand-v4-signer";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import { tenantEndedBillsCopy } from "@/i18n/lanes/tenant-ended-bills";
import { tenantLeaseHistoryCopy } from "@/i18n/tenant-lease-history";
import { tenantPaymentHistoryCopy } from "@/i18n/tenant-payment-history";
import { ENDED_BILLS_PATH, endedLeaseHome } from "@/lib/tenant-pay-home";
import { endedBillRow, endedBillsToPay, type EndedLeaseBill, type EndedLeaseBills } from "@/server/ended-lease-bills-rules";
import { formatDate, moneyLabel } from "@/server/format";
import { SIGNED_PDF_UPLOAD_ZONE, signedPdfUploadedAt } from "@/server/paper-lease-history-time";
import { displaySampleName } from "@/server/sandbox-data";
import type { PastLeaseContract } from "@/server/past-lease-contract";
import type { TenantEndedLeaseDetail, TenantEndedLeaseList, TenantEndedLeaseSummary } from "@/server/tenant-lease-history";
import type { tenantPaymentHistory } from "@/server/tenant-payment-history";
import type { CalendarMode } from "@/server/types";
import { endedBillText } from "../v3/tenant/ended-bills";
import { sentSettlementHref } from "../v3/topup/entry";
import { SheetV4 } from "./sheet";
import { TenantPaperV4 } from "./tenant-lease";

/** Brand 4.0, the leases that have ended (hub wave6 `te-past-*`). Reads, amounts and words are those of 3.0; the open bill itself is TenantPayV4. */

const Icon = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const Go = () => <Icon d="M9 6l6 6-6 6" />;
const Frame = ({ children, ...rest }: { children: ReactNode; "data-testid": string }) => <div className="b4"><div className="b4-region"><section {...rest} className="b4-tenant">{children}</section></div></div>;
const dayOf = (day: string, locale: Locale, calendar: CalendarMode) => locale === "zh-TW" && calendar === "gregorian" ? slashDay(day.slice(0, 10)) : formatDate(day, locale, calendar, dictionary(locale));
export const pastPlace = (lease: TenantEndedLeaseSummary) => displaySampleName([lease.propertyLabel, lease.unitLabel, lease.roomLabel].filter(Boolean).join(" "));
const period = (lease: TenantEndedLeaseSummary, locale: Locale, calendar: CalendarMode) => `${dayOf(lease.startsOn, locale, calendar)}–${lease.endsOn ? dayOf(lease.endsOn, locale, calendar) : tenantLeaseHistoryCopy(locale).noEnd}`;
/** 「已結束，2025/10/1–2027/9/30，2026/12/10 搬離」: the contract's own dates, then the day somebody moved out when the company recorded one. */
export const pastLine = (lease: TenantEndedLeaseSummary, locale: Locale, calendar: CalendarMode) => [tenantLeaseHistoryCopy(locale).ended, period(lease, locale, calendar),
  ...(lease.movedOutOn ? [brandV4TenantCopy(locale).movedOut.replace("{date}", dayOf(lease.movedOutOn, locale, calendar))] : [])].join(comma(locale));
const comma = (locale: Locale) => locale === "zh-TW" ? "，" : ", ", colon = (locale: Locale) => locale === "zh-TW" ? "：" : ": ";

// ---------- Open bills of ended leases: 首頁 and 繳款 (TEN-64) ----------

function Failed({ locale, href }: { locale: Locale; href: string }) {
  const home = brandV3TenantHomeCopy(locale);
  return <div role="alert" data-testid="ended-bills-failed"><p>{home.readFailed}</p><Link className="b4-lk" href={href}>{home.retry}</Link></div>;
}

/** te-past-home. What can't be read says so, above what can. */
export function EndedBillsV4({ result, locale, href }: { result: EndedLeaseBills; locale: Locale; href: string }) {
  const row = (bill: EndedLeaseBill) => <li key={bill.leaseId}><Link className="b4-lease" href={endedLeaseHome(bill.leaseId)} data-testid="ended-bill">
    <span><b>{displaySampleName(bill.place)}</b><br /><span className={endedBillRow(bill).kind === "due" ? "b4-st danger" : "b4-m"}>{endedBillText(bill, locale, true)}</span></span><Go /></Link></li>;
  if (result.state !== "ready") return <Frame data-testid="ended-bills-v4"><Failed locale={locale} href={href} /></Frame>;
  return <Frame data-testid="ended-bills-v4">{result.unreadable ? <Failed locale={locale} href={href} /> : null}
    <h1 className="b4-h1">{tenantEndedBillsCopy(locale).title}</h1><ul className="b4-list b4-tenant-ways">{result.bills.map(row)}</ul></Frame>;
}

/** te-past-line: under a running lease's bill, while something of an ended one is left to pay. It stands inside 繳款. */
export function EndedBillsLineV4({ result, locale }: { result: EndedLeaseBills; locale: Locale }) {
  if (result.state !== "ready") return <Failed locale={locale} href="/t/pay" />;
  const open = endedBillsToPay(result.bills), copy = tenantEndedBillsCopy(locale), failed = result.unreadable ? <Failed locale={locale} href="/t/pay" /> : null;
  if (!open.length) return failed;
  const text = open.length > 1 ? copy.several.replace("{n}", String(open.length))
    // A place that ends in a number or a letter gets a space before 「的租約」.
    : brandV4TenantCopy(locale).endedOne.replace("{place}", () => { const place = displaySampleName(open[0].place); return locale === "zh-TW" && /[0-9A-Za-z]$/.test(place) ? `${place} ` : place; }).replace("{amount}", () => moneyLabel(open[0].amountMinor, open[0].currency, locale));
  return <>{failed}<ul className="b4-list b4-tenant-ways"><li><Link className="b4-lease" href={open.length > 1 ? ENDED_BILLS_PATH : endedLeaseHome(open[0].leaseId)} data-testid="ended-bills-line"><span>{text}</span><Go /></Link></li></ul></>;
}

/** TEN-64-AC3: nothing to pay and no running lease, with the way to the leases that have ended. */
export function NoBillsV4({ locale }: { locale: Locale }) {
  return <Frame data-testid="tenant-pay-none-v4"><h1 className="b4-h1">{makeT(locale)("i_empty")}</h1><p><Link className="b4-lk" href="/t/history" data-testid="ended-leases-link">{tenantLeaseHistoryCopy(locale).link}</Link></p></Frame>;
}

// ---------- 已結束合約的歷史紀錄 ----------

/** te-past-list, -empty, -fail. */
export function PastLeasesV4({ result, later, locale, calendar }: { result: TenantEndedLeaseList; /** Not the first page. */ later: boolean; locale: Locale; calendar: CalendarMode }) {
  const t = tenantLeaseHistoryCopy(locale), sep = comma(locale);
  if (result.state === "unavailable") return <Frame data-testid="tenant-history"><h1 className="b4-h1">{t.title}</h1><p role="status">{t.unavailable}</p><p><Link className="b4-lk" href="/t/history">{brandV3TenantHomeCopy(locale).retry}</Link></p></Frame>;
  if (!result.items.length && !later) return <Frame data-testid="tenant-history"><h1 className="b4-h1">{t.empty}</h1></Frame>;
  return <Frame data-testid="tenant-history"><h1 className="b4-h1">{t.title}</h1>
    {result.items.length ? <ul className="b4-list b4-tenant-ways">{result.items.map(lease => <li key={lease.leaseId}><Link className="b4-lease" href={`/t/history/${lease.leaseId}`}>
      <span><b>{pastPlace(lease)}</b><br /><span className="b4-m">{[pastLine(lease, locale, calendar), ...(lease.archive.property || lease.archive.unit || lease.archive.room ? [t.archived] : [])].join(sep)}</span></span><Go /></Link></li>)}</ul>
      : <><p>{t.emptyPage}</p><p><Link className="b4-lk" href="/t/history">{t.first}</Link></p></>}
    {result.nextCursor ? <p><Link className="b4-lk" href={{ pathname: "/t/history", query: { after: result.nextCursor } }}>{t.next}</Link></p> : null}
  </Frame>;
}

/** The day a file was uploaded, in Taipei; with the time only where the lease has another file of that day. */
function uploadedOn(pdfs: { uploadedAt: string }[], locale: Locale, calendar: CalendarMode) {
  const parts = pdfs.map(({ uploadedAt }) => {
    const at = signedPdfUploadedAt(uploadedAt, locale, calendar);
    return at && new Intl.DateTimeFormat("sv-SE", { timeZone: SIGNED_PDF_UPLOAD_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(at.iso)).split(" ");
  });
  return parts.map(at => at && `${dayOf(at[0], locale, calendar)}${parts.filter(other => other?.[0] === at[0]).length > 1 ? ` ${at[1]}` : ""}`);
}

/**
 * te-past-open, -reported, -paid, -occ: one ended lease. First what is still open and how to pay (`children`), then the settlement, the
 * lease's dates and the files. While something is open the amount is the heading, and the place stands small above it.
 */
export function PastLeaseV4({ result, contract, page, children, notice, owing, lead, creditMinor, settled, locale, calendar }: {
  result: TenantEndedLeaseDetail; /** What this person signed; left out for somebody who only lived there. */ contract?: PastLeaseContract; /** This page's own address, to try again. */ page: string; /** What the bill holds in the tenant's favour, as 3.0 says it. */ creditMinor?: { amount: number; currency: string }; children?: ReactNode; notice?: ReactNode; /** A bill is open: 「已退租・待收」. */ owing: boolean; /** `children` has a heading of its own. */ lead: boolean;
  /** A settlement was sent to this tenant. */ settled: boolean; locale: Locale; calendar: CalendarMode;
}) {
  const t = tenantLeaseHistoryCopy(locale);
  const back = <Link className="b4-back" href="/t/history"><Icon d="M15 6l-6 6 6 6" />{t.back}</Link>;
  if (result.state === "unavailable") return <Frame data-testid="tenant-history-detail">{back}<h1 className="b4-h1">{t.title}</h1><p role="status">{t.unavailable}</p><p><Link className="b4-lk" href={page}>{brandV3TenantHomeCopy(locale).retry}</Link></p></Frame>;
  const { lease, pdfs } = result, place = pastPlace(lease), uploaded = uploadedOn(pdfs, locale, calendar), bill = tenantPaymentHistoryCopy(locale), signed = contract?.state === "ready" ? contract : null, unread = contract?.state === "failed";
  return <div className="b4"><div className="b4-region"><div className="b4-past" data-testid="tenant-history-detail">
    <div className="b4-tenant">{back}{notice}
      {lead ? <p className="b4-m" data-testid="past-place">{place}</p> : <h1 className="b4-h1" data-testid="past-place">{place}</h1>}
      {owing ? <p><span className="b4-st warn" data-testid="tenant-lease-ended-due">{leaseEndCopy(locale).leaseEnded}</span></p> : null}
      {creditMinor ? <p data-testid="past-credit">{bill.creditBalance}{colon(locale)}{moneyLabel(creditMinor.amount, creditMinor.currency, locale)}</p> : null}</div>
    {children}
    <div className="b4-tenant">
      {settled || signed?.online ? <ul className="b4-list b4-tenant-ways">
        {signed?.online ? <li><a className="b4-lease" href={`/api/esign/${signed.online.caseId}/${signed.online.versionId}?final=1`} download data-testid="past-signed"><b>{signerCopy3.download}</b><Go /></a></li> : null}
        {settled ? <li><Link className="b4-lease" href={sentSettlementHref(lease.leaseId)} data-testid="tenant-settlement-entry"><b>{sentSettlementCopy(locale).title}</b><Go /></Link></li> : null}</ul> : null}
      <section data-testid="past-dates"><h2 className="b4-h2">{t.ended}</h2><dl className="b4-facts"><div><dt>{t.dates}</dt><dd>{period(lease, locale, calendar)}</dd></div>
        {lease.movedOutOn ? <div data-testid="past-moved-out"><dt>{brandV4TenantCopy(locale).movedOutOn}</dt><dd>{dayOf(lease.movedOutOn, locale, calendar)}</dd></div> : null}</dl>
        {lease.archive.property || lease.archive.unit || lease.archive.room ? <p className="b4-m">{t.archived}</p> : null}</section>
      {signed?.paper ? <TenantPaperV4 view={signed.paper} leaseId={lease.leaseId} /> : null}
      {/* 「沒有檔案」 is only said when there is none: not beside a signed contract, and not when a read failed. */}
      {signed && !pdfs.length ? null : <section data-testid="past-files"><h2 className="b4-h2">{t.papers}</h2>{!pdfs.length && (unread || result.pdfAvailability === "unavailable") ? <p role={unread ? "status" : undefined}>{t.papersUnavailable}</p> : !pdfs.length ? <p>{t.noPapers}</p>
        : <ul className="b4-list">{pdfs.map((pdf, i) => <li key={pdf.id}><div><b>{pdf.current ? t.current : t.prior}</b><br />
          <span className="b4-m">{t.uploaded} <time dateTime={pdf.uploadedAt}>{uploaded[i] ?? t.papersUnavailable}</time></span></div>
          <Link className="b4-lk" href={`/t/history/${lease.leaseId}/signed/${pdf.id}`}>{t.download}</Link></li>)}</ul>}
        {unread ? <>{pdfs.length ? <p role="status">{t.papersUnavailable}</p> : null}<p><Link className="b4-lk" href={page}>{brandV3TenantHomeCopy(locale).retry}</Link></p></> : null}</section>}
    </div>
  </div></div></div>;
}

/** Everything about payments failed to load: said in its place, the rest of the page stays. */
export const PastPaymentsFailed = ({ locale, page }: { locale: Locale; page: string }) => <div className="b4-tenant"><div><p role="status">{tenantPaymentHistoryCopy(locale).unavailable}</p>
  <p><Link className="b4-lk" href={page}>{brandV3TenantHomeCopy(locale).retry}</Link></p></div></div>;

type Reports = Extract<Awaited<ReturnType<typeof tenantPaymentHistory>>, { state: "ready" }>;
type Report = Reports["reports"][number];
const TONE: Partial<Record<string, string>> = { confirmed: "ok", submitted: "warn", rejected: "danger" };

/** te-past-occ: somebody who lived there without signing sees the reports of their own. Nothing here reads or names the lease's bill. */
export function OwnReportsV4({ data, leaseId, locale, calendar, later, withdraw, asked, error, renderId, action }: {
  data: Reports; leaseId: string; locale: Locale; calendar: CalendarMode; /** A later page, or one report. */ later: boolean; /** 撤回 is offered. */ withdraw: boolean;
  /** The report that 撤回 was pressed for. */ asked?: Report; error?: string; renderId: string; action: (form: FormData) => void | Promise<void>;
}) {
  const copy = brandV3TenantPayCopy(locale), copy4 = brandV4TenantCopy(locale), t = tenantPaymentHistoryCopy(locale), page = endedLeaseHome(leaseId), sep = colon(locale);
  const money = (r: Report) => moneyLabel(Number(r.current.amountMinor), r.current.currency, locale), day = (value: string) => dayOf(value, locale, calendar);
  const row = (r: Report) => {
    const status: string = r.status, gone = status === "withdrawn" || status === "replaced", waits = status === "submitted"; // The reader also passes on a report that was taken back or edited.
    return <li key={r.id} id={`report-${r.id}`} data-status={r.status}><div><b className="num">{gone ? <s>{money(r)}</s> : money(r)}</b><br />
      <span className="b4-m">{(status === "withdrawn" ? copy4.withdrawn : copy4.mine).replace("{date}", day(r.current.paidOn))}</span>
      {r.status === "rejected" ? <><br /><span className="b4-m">{r.rejectionReason ? copy4.reason.replace("{reason}", r.rejectionReason) : t.rejectionReasonUnavailable}</span></> : null}
      {r.recorded ? <><br /><span className="b4-m" data-testid="tenant-report-recorded">{r.recorded.amountMinor === null ? mgt226Copy(locale).tenant(r.recorded.company)
        : mgt226Copy(locale).tenantAmount(r.recorded.company, moneyLabel(Number(r.recorded.amountMinor), r.current.currency, locale))}</span></> : null}
      {r.status === "reversed" ? <><br /><span className="b4-m">{t.reversalReasonUnavailable}</span></> : null}
      {r.original.state !== "unavailable" && (r.original.amountMinor !== r.current.amountMinor || r.original.paidOn !== r.current.paidOn) ? <><br /><span className="b4-m">{t.original}{sep}{moneyLabel(Number(r.original.amountMinor), r.original.currency, locale)}{comma(locale)}{day(r.original.paidOn)}</span></> : null}
      {withdraw && waits ? <><br /><Link className="b4-lk" href={{ pathname: page, query: { withdraw: r.id } }} data-testid="tenant-report-withdraw">{copy.withdraw}</Link></> : null}</div>
      <span className={`b4-st ${TONE[r.status] ?? "mute"}`}>{copy.history[r.status as keyof typeof copy.history]}</span></li>;
  };
  return <div className="b4-tenant">
    {error && !asked ? <p className="b4-note danger" role="alert" data-testid="error-banner">{error}</p> : null}
    <section data-testid="tenant-payment-history"><h2 className="b4-h2">{copy.historyTitle}</h2>{data.reports.length ? <ul className="b4-list">{data.reports.map(row)}</ul> : <p>{t.empty}</p>}</section>
    {data.nextCursor ? <p><Link className="b4-lk" href={{ pathname: page, query: { cursor: data.nextCursor } }}>{t.next}</Link></p> : null}
    {later ? <p><Link className="b4-lk" href={page}>{t.first}</Link></p> : null}
    {asked ? <SheetV4 title={copy.withdrawTitle} close={makeT(locale)("i_close")} back={page}><form className="b4-form" action={action} data-testid="tenant-withdraw-sheet">
      <dl className="b4-facts"><div><dt>{copy4.transfer.replace("{date}", day(asked.current.paidOn))}</dt><dd className="num">{money(asked)}</dd></div></dl>
      <p>{copy.withdrawBody}</p>{error ? <p className="b4-note danger" role="alert" data-testid="tenant-withdraw-failed">{error}</p> : null}
      <input type="hidden" name="paymentId" value={asked.id} /><input type="hidden" name="requestId" value={renderId} /><input type="hidden" name="endedLease" value={leaseId} />
      <div className="b4-acts"><button type="submit" className="b4-btn pri wide" data-testid="tenant-withdraw-confirm">{error ? brandV3TenantHomeCopy(locale).retry : copy.withdrawConfirm}</button><Link className="b4-lk" href={page}>{copy.cancel}</Link></div>
    </form></SheetV4> : null}
  </div>;
}
