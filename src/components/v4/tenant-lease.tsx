import type { ReactNode } from "react";
import Link from "@/components/link";
import { dictionary, makeT, type Locale } from "@/i18n";
import { firstPeriodCopy } from "@/i18n/first-period";
import { brandV3TenantLeaseRepairCopy } from "@/i18n/lanes/brand-v3-tenant-lease-repair";
import { sentSettlementCopy } from "@/i18n/lanes/brand-v3-sent-settlement";
import { signerCopy3 } from "@/i18n/lanes/brand-v3-signer";
import { signerCopy4 } from "@/i18n/lanes/brand-v4-signer";
import { slashDay } from "@/i18n/lanes/brand-v4-signer";
import { brandV4TenantCopy } from "@/i18n/lanes/brand-v4-tenant";
import { tenantLeaseHistoryCopy } from "@/i18n/tenant-lease-history";
import { brandV4TenantLeaseCopy } from "@/i18n/lanes/brand-v4-tenant-lease";
import { tenantSignedPdfStrings } from "@/i18n/tenant-signed-pdf";
import type { SignerView3 } from "@/lib/esign-signer-v3";
import { LEASE_OPEN_PATH } from "@/lib/lease-open";
import type { TenantLeaseTerms } from "@/server/b090-tenant-lease-repair";
import { firstInvoicePlan } from "@/server/first-invoice-plan";
import { formatDate, moneyLabel } from "@/server/format";
import { assertTenantHandoverAdmitted } from "@/server/handover";
import type { PaperContractView } from "@/server/paper-contract-v3";
import { taipeiToday } from "@/server/money";
import { signedPdfUploadedAt } from "@/server/paper-lease-history-time";
import { sentSettlement } from "@/server/sent-settlement";
import { tenantMovedOutOn } from "@/server/tenant-lease-history";
import type { CalendarMode, Session } from "@/server/types";
import { PdfDownloadButton } from "@/components/pdf-download-button";
import { handoverHref } from "@/components/v3/tenant/handover-card";
import { sentSettlementHref } from "@/components/v3/topup/entry";

const Frame = ({ children, ...rest }: { children: ReactNode } & React.ComponentProps<"section">) => <div className="b4"><div className="b4-region"><section {...rest} className="b4-tenant-lease">{children}</section></div></div>;
const Go = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;
/** 2027/1/10 as the 4.0 pages write it; the company's own calendar keeps its own way. */
const dayOf = (day: string, locale: Locale, calendar: CalendarMode) => locale === "zh-TW" && calendar === "gregorian" ? slashDay(day.slice(0, 10)) : formatDate(day, locale, calendar, dictionary(locale));

type SignedPdf = { id: string; current: boolean; created_at: string | Date };

/** The way to the handover and to a sent settlement, each only when today's page would show it. */
export async function LeaseWaysV4({ session, leaseId, handover, children }: { session: Session; leaseId: string; /** A closed lease chosen by the server has its own address. */ handover?: string; children?: ReactNode }) {
  const [admitted, settled] = await Promise.all([handover ? true : assertTenantHandoverAdmitted(session, leaseId).then(() => true, () => false),
    handover ? false : sentSettlement(session, leaseId).then(result => result.state === "ready")]);
  return <LeaseWayRows locale={session.locale} handover={admitted ? handover ?? handoverHref(leaseId) : null} settlement={settled ? sentSettlementHref(leaseId) : null}>{children}</LeaseWayRows>;
}
export function LeaseWayRows({ locale, handover, settlement, children }: { locale: Locale; handover: string | null; settlement: string | null; children?: ReactNode }) {
  if (!handover && !settlement && !children) return null;
  return <ul className="b4-list b4-tenant-ways">{children}
    {handover ? <li><Link className="b4-lease" href={handover} prefetch={handover === "/t/lease/closed-handover" ? false : undefined} data-testid="tenant-lease-handover"><b>{brandV4TenantLeaseCopy(locale).handover}</b><Go /></Link></li> : null}
    {settlement ? <li><Link className="b4-lease" href={settlement} data-testid="tenant-settlement-entry"><b>{sentSettlementCopy(locale).title}</b><Go /></Link></li> : null}</ul>;
}

/** How the first month was counted, closed until asked for. The same sum as on today's card. */
function FirstMonth({ basis, locale }: { basis: unknown; locale: Locale }) {
  if (basis === null) return null;
  const c = firstPeriodCopy(locale);
  let sum;
  try { sum = firstInvoicePlan({ rentMinor: 0, depositMinor: 0, utility: null, basis }).calculation; } catch { return <p className="b4-err" role="alert">{c.unavailable}</p>; }
  if (!sum) return null;
  return <details className="b4-tenant-first" data-testid="first-period-summary"><summary>{c.summary}</summary>
    <dl className="b4-facts"><div><dt>{c.period}</dt><dd>{slashDay(sum.periodStart)} – {slashDay(sum.periodEnd)}</dd></div>
      <div><dt>{sum.prorated ? `${c.formula} (${sum.days} ${c.days})` : c.full}</dt><dd>{moneyLabel(sum.rentMinor, sum.currency, locale)}</dd></div></dl>
    <p className="b4-m">{c.note}</p></details>;
}

/** te-lease-paper: the files of a lease signed on paper. */
export function TenantPaperV4({ view, leaseId }: { view: PaperContractView | null; leaseId: string }) {
  if (!view?.contract) return null;
  const c = brandV4TenantLeaseCopy("zh-TW"), signed = c.signedOn(slashDay(view.contract.signedOn));
  return <section data-testid="signer-paper-v4"><h2 className="b4-h2">{c.paper}</h2><ul className="b4-list">{view.contract.files.map(item => <li key={item.id}><div><b className="b4-sign-file">{item.name}</b><br /><span className="b4-m">{signed}</span></div>
    <a className="b4-lk" href={`/api/paper-contract/${leaseId}/${item.id}`} target="_blank" rel="noreferrer" aria-label={`${c.download} ${item.name}`}>{c.download}</a></li>)}</ul></section>;
}

/** te-lease and te-lease-paper. The renewal question (te-lease-ask and what follows it) stays in 3.0. */
export function TenantLeaseV4({ terms, place, locale, calendar, status, today = taipeiToday(), movedOutOn = null, firm, photos, online, paper, draft, signedPdfs, firstPeriod, ways }: {
  terms: TenantLeaseTerms; place: string; locale: Locale; calendar: CalendarMode; /** Only a lease in force "runs until" a day: not one that still waits for a signature, and not after its last day. */ status: string; today?: string; /** The day of moving out that the company recorded. */ movedOutOn?: string | null; firm: string;
  /** Signed, with ID photos still to come. */ photos: boolean; online: SignerView3 | null; paper: ReactNode; /** The file this app would make, offered while no copy is signed. */ draft: string | null;
  signedPdfs: readonly SignedPdf[]; firstPeriod: unknown; ways: (files: ReactNode) => ReactNode;
}) {
  const c = brandV3TenantLeaseRepairCopy(locale).lease, own = brandV4TenantLeaseCopy(locale), t = makeT(locale), copies = tenantSignedPdfStrings(locale), day = (value: string) => dayOf(value, locale, calendar);
  const file = online && ["completed", "superseded"].includes(online.versionStatus) ? <li><a className="b4-lease" href={`/api/esign/${online.caseId}/${online.versionId}?final=1`} download><b>{signerCopy3.download}</b><Go /></a></li> : null;
  return <Frame data-testid="tenant-lease-v4">
    <h1 className="b4-h1">{status === "active" && terms.end && terms.end >= today && !movedOutOn ? own.until(day(terms.end)) : c.title}</h1>
    {photos ? <div className="b4-note warn" data-testid="tenant-lease-photos"><p>{signerCopy3.done}</p><p>{signerCopy4.photosSigned}</p><a className="b4-lk" href="/t/id">{t("idv_start")}</a></div> : null}
    <dl className="b4-facts" data-testid="tenant-lease-terms">
      <div><dt>{c.place}</dt><dd>{place}</dd></div>
      <div><dt>{c.period}</dt><dd>{c.periodValue.replace("{start}", day(terms.start)).replace("{end}", /* An older lease may have none. */ terms.end ? day(terms.end) : tenantLeaseHistoryCopy(locale).noEnd)}</dd></div>
      {movedOutOn ? <div data-testid="tenant-lease-moved-out"><dt>{brandV4TenantCopy(locale).movedOutOn}</dt><dd>{day(movedOutOn)}</dd></div> : null}
      <div data-minor={terms.rentMinor}><dt>{c.rent}</dt><dd>{c.rentValue.replace("{amount}", moneyLabel(terms.rentMinor, terms.currency, locale))}</dd></div>
      {terms.dueDay !== null ? <div><dt>{c.dueDay}</dt><dd>{c.dueDayValue.replace("{day}", String(terms.dueDay))}</dd></div> : null}
      <div data-minor={terms.depositMinor}><dt>{c.deposit}</dt><dd>{moneyLabel(terms.depositMinor, terms.currency, locale)}</dd></div>
    </dl>
    {paper}
    {signedPdfs.length ? <section aria-label={copies.title}><h2 className="b4-h2">{copies.title}</h2><ul className="b4-list">{signedPdfs.map(pdf => <li key={pdf.id}><div>{pdf.current ? copies.current : copies.historical}<br />
      <span className="b4-m">{copies.uploaded}{locale === "zh-TW" ? "：" : ": "}{signedPdfUploadedAt(pdf.created_at, locale, calendar)?.label}</span></div>
      <span className="b4-row"><a className="b4-lk" href={`/t/lease/signed/${pdf.id}`} target="_blank" rel="noopener noreferrer">{copies.view}</a><a className="b4-lk" href={`/t/lease/signed/${pdf.id}`} download>{copies.download}</a></span></li>)}</ul><p className="b4-m">{copies.notice}</p></section> : null}
    {ways(file)}
    {draft ? <div className="b4-tenant-draft"><PdfDownloadButton href={draft} label={t("s_874a842")} failed={t("pdf_failed")} fontFailed={t("pdf_font_missing")} testId="download-lease-pdf" /></div> : null}
    <FirstMonth basis={firstPeriod} locale={locale} />
    <p className="b4-m">{t("i_firm_uses", { firm, brand: t("i_brand") })}</p>
  </Frame>;
}

/** The page with the day of moving out, when the company recorded one: read here, so that 3.0's page asks nothing more. */
export async function TenantLeaseV4Page({ session, leaseId, ...page }: Omit<React.ComponentProps<typeof TenantLeaseV4>, "movedOutOn"> & { session: Session; leaseId: string }) {
  return <TenantLeaseV4 {...page} movedOutOn={await tenantMovedOutOn(session, leaseId)} />;
}

/** te-lease-none: only the handover and the settlement are left. */
export const TenantNoLeaseV4 = ({ locale, children }: { locale: Locale; children?: ReactNode }) => <Frame data-testid="tenant-no-lease-v4"><h1 className="b4-h1">{brandV4TenantLeaseCopy(locale).none}</h1>{children}</Frame>;

/** te-lease-fail. */
export function TenantLeaseErrorV4({ locale }: { locale: Locale }) {
  const c = brandV3TenantLeaseRepairCopy(locale);
  return <Frame data-testid="tenant-lease-error"><h1 className="b4-h1">{c.lease.title}</h1><div role="alert"><p className="b4-say">{c.readFailed}</p></div><Link className="b4-btn" href="/t/lease">{c.retry}</Link></Frame>;
}

/** te-lease-two: the room first, then the company, as two rooms of one company would read the same otherwise. */
export function LeasePickerV4({ leases, toSign, pick, to, locale }: { leases: readonly { lease_id: string; firm_name: string; place: string }[]; toSign: readonly string[]; pick: (form: FormData) => void | Promise<void>; to?: string; locale: Locale }) {
  const t = makeT(locale);
  return <Frame data-testid="lease-picker"><h1 className="b4-h1">{t("i_select_lease")}</h1><p>{t("i_pick_hint")}</p>
    <ul className="b4-list">{leases.map(lease => <li key={lease.lease_id} className="b4-tenant-pick"><form action={to ? LEASE_OPEN_PATH : pick}>{to ? <><input type="hidden" name="lease" value={lease.lease_id} /><input type="hidden" name="to" value={to} /></> : <input type="hidden" name="leaseId" value={lease.lease_id} />}
      <button type="submit" className="b4-lease"><span><b>{lease.place}</b><br /><span className="b4-m">{lease.firm_name}</span></span>
        {toSign.includes(lease.lease_id) ? <span className="b4-st warn" data-testid="lease-to-sign">{t("i_pick_to_sign")}</span> : null}<Go /></button></form></li>)}</ul></Frame>;
}
