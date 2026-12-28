import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { brandV3NavigationCopy, brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { esignCopy } from "@/i18n/lanes/brand-v3-esign";
import { inviteCardCopy } from "@/i18n/lanes/brand-v3-invite-card";
import { mgt180Copy } from "@/i18n/lanes/brand-v3-mgt180";
import { mgt202 } from "@/i18n/lanes/brand-v3-mgt202";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { renewalV3Copy } from "@/i18n/lanes/brand-v3-renewal";
import { prepaidCopy } from "@/i18n/lanes/brand-v3-prepaid-rent";
import { brandV3TenantPayCopy } from "@/i18n/lanes/brand-v3-tenant-pay";
import { tenantsCopy } from "@/i18n/lanes/brand-v3-tenants";
import { rentReminderLines } from "@/i18n/lanes/rent-reminder-left-out";
import { makeT } from "@/i18n";
import { moneyLabel } from "@/server/format";
import type { Mgt180Lease } from "@/server/mgt180-lease-page";
import { displaySampleName } from "@/server/sandbox-data";
import { mgt180BillHref, mgt180BillOrder, mgt180MoveOutHref, type Mgt180LineOne, type Mgt180Tab } from "../v3/m/leases/mgt180-rules";
import { MGT180_SIGNING_ANCHOR, mgt180Rent, type Mgt180BillsCard, type Mgt180Header, type Mgt180TenantsCard, type Mgt180TermsCard } from "../v3/m/leases/mgt180-view";
import { billShownMinor } from "../v3/m/money/action-cell";
import { LeaseEndChip, leaseEndAmount, leaseEndReceived, leaseEndStatus } from "../v3/m/money/lease-end";
import { managerStatusTone } from "../v3/status-tone";
import { listDate } from "../v3/m/wide-list-format";
import { MenuV4 } from "./menu";

/** Brand 4.0 one lease (hub wave5 `l-new`, `l-sign`, `l-active`, `l-out`, `l-acc`): what MGT-180 shows, with its props, as one
 * page with thin lines. zh-TW only, like the page it replaces. */
const t = makeT("zh-TW"), L = "zh-TW" as const, page = (id: string) => `/m/leases/${encodeURIComponent(id)}`;
const tabHref = (id: string, tab: Mgt180Tab) => `${page(id)}${tab === "summary" ? "" : `?tab=${tab}`}`;
const day = (value: string | null | undefined) => value ? listDate(value, value, true) : "—";
/** Sentences of the page carry dates as 2027-03-14; 4.0 writes 2027/3/14 everywhere. */
const slashes = (text: string) => text.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_, y, m, d) => `${y}/${Number(m)}/${Number(d)}`);
const Arrow = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const Frame = ({ children, ...rest }: { children: ReactNode } & React.ComponentProps<"section">) => <div className="b4"><div className="b4-region"><section {...rest} className="b4-lease-page">{children}</section></div></div>;
/** Without a way into the lease list (lease-menu.ts) the word stays and leads nowhere. */
const Back = ({ noList }: { noList?: boolean }) => noList ? <span className="b4-back">{t("s_fba85ae")}</span> : <Link className="b4-back" href="/m/leases"><Arrow d="M15 6l-6 6 6 6" />{t("s_fba85ae")}</Link>;

/** The first sentence of 3.0 as the heading, with its links. */
function Sentence({ line, tenant, room }: { line: Mgt180LineOne } & Pick<Parameters<typeof Mgt180Header>[0], "tenant" | "room">) {
  const who = line.who ? { name: line.who.name, href: `/m/tenants/${encodeURIComponent(line.who.contactId)}` } : tenant;
  return line.text.split(/(\{姓名\}|\{房間\})/).map((part, n) => part === "{姓名}" ? who ? <Link key={n} href={who.href}>{who.name}</Link> : null
    : part === "{房間}" ? <Link key={n} href={room.href}>{room.label}</Link> : <React.Fragment key={n}>{slashes(part)}</React.Fragment>);
}

export function LeaseHeaderV4({ id, title, line, lineLink, urgent, tenant, room, menu, tabs, current, noList, names, children }: Omit<Parameters<typeof Mgt180Header>[0], "crumb"> & {
  /** everybody who rents, for the line under the heading; children: what has to be read before anything else */
  names: string[]; children?: ReactNode;
}) {
  const label: Record<Mgt180Tab, string> = { ...mgt180Copy.tabs, renewal: renewalV3Copy(L).entry };
  return <>
    <Back noList={noList} />
    <header className="b4-lease-head" data-testid="mgt180-head">
      <div><h1 id="mgt180-title" className="b4-h1" data-line={line?.kind}>{line ? <Sentence line={line} tenant={tenant} room={room} /> : title}</h1>
        {/* The names stand here unless the heading already says one of them. */}
        <p className="b4-m">{[line ? title : "", line && names.some(name => line.text.includes(name) || line.text.includes("{姓名}")) && names.length < 2 ? "" : names.join("、")].filter(Boolean).join("，")}</p>
        {lineLink ? <Link className="b4-lk" href={lineLink.href} data-testid="mgt180-line-link">{lineLink.text}</Link> : null}</div>
      {menu.length ? <MenuV4 label={brandV3NavigationCopy(L).more}>{menu}</MenuV4> : null}
    </header>
    {urgent ? <Link className="b4-lease-urgent" href={urgent.href} data-urgent={urgent.kind}><span className={`b4-st ${urgent.tone}`}>{slashes(urgent.text)}</span><Arrow d="M9 6l6 6-6 6" /></Link> : null}
    {children}
    <nav className="b4-lease-tabs" aria-labelledby="mgt180-title" data-testid="mgt180-tabs">
      {tabs.map(tab => <Link key={tab} href={tabHref(id, tab)} aria-current={tab === current ? "page" : undefined} data-tab={tab}>{label[tab]}</Link>)}
    </nav>
  </>;
}
export const LeaseFrameV4 = ({ tab, children }: { tab: Mgt180Tab; children: ReactNode }) => <Frame data-testid="mgt180-lease" data-tab={tab}>{children}</Frame>;

export function LeaseTenantsV4({ tenants, joined, phones, change }: Parameters<typeof Mgt180TenantsCard>[0]) {
  const e = esignCopy(L), role = inviteCardCopy(L);
  if (!tenants.length) return null;
  return <section id="lease-tenants" data-testid="mgt180-tenants" aria-labelledby="mgt180-tenants-title">
    <h2 id="mgt180-tenants-title" className="b4-h2">{tenantsCopy(L).title}</h2>
    {change?.saved ? <p className="b4-note" role="status" data-testid="cotenant-saved">{change.saved}</p> : null}
    <ul className="b4-list">{tenants.map(tenant => {
      const own = change?.row(tenant), about = [
        tenants.length > 1 ? <span key="role" data-testid="mgt180-role">{tenant.role === "primary" ? role.primary : role.coTenant}</span> : null,
        joined && !own?.saysJoined ? <span key="joined" className={joined.has(tenant.contactId) ? undefined : "b4-st warn"}>{joined.has(tenant.contactId) ? e.joined : e.notJoined}</span> : null,
      ].filter(Boolean);
      return <li key={tenant.contactId} data-contact={tenant.contactId}><div><Link className="b4-lease-name" href={`/m/tenants/${encodeURIComponent(tenant.contactId)}`}>{displaySampleName(tenant.name)}</Link>
        {about.length ? <span className="b4-m b4-line">{about.map((part, n) => <React.Fragment key={n}>{n ? "・" : ""}{part}</React.Fragment>)}</span> : null}
        {phones ? <span className="b4-m b4-line num" data-testid="mgt180-phone">{tenant.phone?.replace(/^\+886(9\d{2})(\d{3})(\d{3})$/, "0$1-$2-$3") || "—"}</span> : null}</div>{own?.below}</li>;
    })}</ul>
    {change?.add}
  </section>;
}

export function LeaseTermsV4({ id, lease, lessor, room, edit, locked, depositTab, editing, note }: Parameters<typeof Mgt180TermsCard>[0] & { /** Why the move-out day can't change. */ note?: ReactNode }) {
  const deposit = lease.depositMinor && moneyLabel(lease.depositMinor, lease.currency, L);
  const row = (label: string, value: ReactNode) => <div><dt>{label}</dt><dd>{value}</dd></div>;
  return <section id="lease-terms" data-testid="mgt180-terms" aria-labelledby="mgt180-terms-title">
    <div className="b4-lease-h"><h2 id="mgt180-terms-title" className="b4-h2">{mgt180Copy.terms}</h2>{edit ? <Link className="b4-lk" href={`${page(id)}?edit=terms#lease-terms`} data-testid="mgt180-terms-edit">{t("s_ab26193")}</Link> : null}</div>
    {note}
    <dl className="b4-facts">
      {row(mgt180Copy.place, <Link href={room.href}>{room.label}</Link>)}
      {row(esignCopy(L).lessor, lessor)}
      {row(t("i_period"), <span className="num">{day(lease.startDate)} – {day(lease.endDate)}</span>)}
      {lease.moveOut ? row(mgt202.label, <span className="b4-lease-out">{lease.movedOutOn ? <span className="num">{day(lease.movedOutOn)}</span> : mgt202.none}
        {lease.moveOut.act && !note ? <Link className="b4-lk" href={mgt180MoveOutHref(id)} data-testid="mgt202-open">{lease.movedOutOn ? mgt202.correct : mgt202.record}</Link> : null}</span>) : null}
      {lease.rentMinor ? row(t("i_rent_label"), <span className="num">{mgt180Rent(lease)}</span>) : null}
      {row(t("i_due_day_label"), lease.dueDay ? renewalV3Copy(L).dueDayValue.replace("{n}", String(lease.dueDay)) : "—")}
      {deposit ? row(t("i_deposit_label"), depositTab ? <Link className="num" href={`${page(id)}?tab=deposit`}>{deposit}</Link> : <span className="num">{deposit}</span>) : null}
    </dl>
    {locked ? <p className="b4-m" data-testid="lease-terms-locked">{t("lease_terms_locked")}</p> : null}
    {editing ? <div className="b4-keep">{editing}</div> : null}
  </section>;
}

/** As a row of 今天: `bill` lets the money page start its list at a bill that stands after the first fifty. */
const rowHref = (href: string, leaseId: string) => href.replace("#bill-", `&bill=${encodeURIComponent(leaseId)}#bill-`);
/** 繳款: month, its state, what is due on the right. A line that explains something stays outside the row's link. */
export function LeaseBillsV4({ id, bills, payRecord, signingComplete, signingLink, noReminder, prepaid }: Parameters<typeof Mgt180BillsCard>[0]) {
  const m = moneyPageCopy(L), pay = brandV3TenantPayCopy(L), leftOut = rentReminderLines(noReminder, L);
  return <section data-testid="mgt180-bills" aria-labelledby="mgt180-bills-title">
    <h2 id="mgt180-bills-title" className="b4-h2">{mgt180Copy.tabs.pay}</h2>
    {prepaid ? <p><Link className="b4-lk" href={prepaid} data-testid="to-prepaid">{prepaidCopy(L).title}</Link></p> : null}
    {!bills.length ? <p data-testid="mgt180-bills-empty">{signingComplete ? mgt180Copy.noBills : <>{t("i_no_invoice_yet")}{signingLink ? <> <Link className="b4-lk" href={`${page(id)}#${MGT180_SIGNING_ANCHOR}`}>{esignCopy(L).title}</Link></> : null}</>}</p>
      : <ul className="b4-list">{mgt180BillOrder(bills).map(bill => {
        const owned = leaseEndStatus(bill, L), word = bill.status === "stopped" ? null : m[bill.status];
        const amount = leaseEndAmount(bill) ?? (bill.status === "stopped" ? null : billShownMinor(bill)), received = leaseEndReceived(bill);
        const part = (bill.status === "overdue" || bill.status === "partial") && BigInt(bill.confirmedMinor) > BigInt(0) && BigInt(bill.remainingMinor) > BigInt(0);
        return <li id={`bill-${bill.month}`} key={bill.month} data-month={bill.month} data-status={bill.status}>
          <Link className="b4-lease b4-lease-bill" href={rowHref(mgt180BillHref(bill, payRecord), bill.leaseId)}><span><b>{pay.monthWithYear.replace("{year}", bill.month.slice(0, 4)).replace("{month}", String(Number(bill.month.slice(5, 7))))}</b>
            <span className="b4-line">{owned ?? (word ? <span className={`b4-st ${managerStatusTone(word) ?? "mute"}`}>{word}</span> : null)}<LeaseEndChip bill={bill} locale={L} /></span>
            {part ? <span className="b4-m b4-line num">{m.partialAmounts.replace("{paid}", moneyLabel(bill.confirmedMinor, bill.currency, L)).replace("{balance}", moneyLabel(bill.remainingMinor, bill.currency, L))}</span> : null}
            {received ? <span className="b4-m b4-line num" data-testid="money-received-amount">{m.paid} {moneyLabel(received, bill.currency, L)}</span> : null}</span>
            <b className="num">{amount === null ? "—" : moneyLabel(amount, bill.currency, L)}</b><Arrow d="M9 6l6 6-6 6" /></Link>
          {!["paid", "settled", "reported", "stopped"].includes(bill.status) && noReminder?.months.includes(bill.month) ? leftOut.map(line => <p key={line.reason} className="b4-m" data-testid="bill-no-reminder" data-reason={line.reason}>
            {line.text}{line.fill ? <> <Link className="b4-lk" href={line.fill.href}>{line.fill.label}</Link></> : null}</p>) : null}
        </li>;
      })}</ul>}
  </section>;
}

export const LeaseSuccessorV4 = ({ leaseId }: { leaseId: string }) => <p><Link className="b4-lk" data-testid="renewal-successor" href={page(leaseId)}>{renewalV3Copy(L).viewNewLease}</Link></p>;
/** A lease that was called off: who, when, why, and what the app does not do for you. */
export function LeaseCancelledV4({ lease, copy, create }: { lease: Pick<Mgt180Lease, "cancellation">; copy: { reason: string; manual: string; create: string }; create?: string }) {
  return <div className="b4-lease-gone" data-testid="mgt190-cancelled">
    {lease.cancellation ? <><p className="b4-m">{displaySampleName(lease.cancellation.actor)}・{slashes(lease.cancellation.at)}</p>
      {lease.cancellation.reason ? <dl className="b4-facts"><div><dt>{copy.reason}</dt><dd className="b4-lease-why">{lease.cancellation.reason}</dd></div></dl> : null}</> : null}
    <p className="b4-say">{copy.manual}</p>
    {create ? <Link className="b4-btn wide" href={create}>{copy.create}</Link> : null}
  </div>;
}
export function LeaseErrorV4({ id, noList }: { id: string; noList?: boolean }) {
  const c = brandV3OwnerStateCopy(L);
  return <Frame role="alert" data-testid="mgt180-error"><Back noList={noList} /><p className="b4-say">{c.error}</p><p><a className="b4-btn" href={page(id)}>{c.retry}</a></p></Frame>;
}
export const LeaseLoadingV4 = ({ noList }: { noList?: boolean }) => <Frame aria-busy="true" aria-label={tenantsCopy(L).loading} data-testid="mgt180-loading"><Back noList={noList} /><div className="b4-sk" aria-hidden="true"><i /><i /><i /><i /></div></Frame>;
