import React from "react";
import Link from "@/components/link";
import { makeT } from "../../../../i18n";
import { mgt180Copy } from "../../../../i18n/lanes/brand-v3-mgt180";
import { mgt202 } from "../../../../i18n/lanes/brand-v3-mgt202";
import { brandV3NavigationCopy, brandV3OwnerStateCopy } from "../../../../i18n/lanes/brand-v3";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { prepaidCopy } from "../../../../i18n/lanes/brand-v3-prepaid-rent";
import { brandV3TenantPayCopy } from "../../../../i18n/lanes/brand-v3-tenant-pay";
import { esignCopy } from "../../../../i18n/lanes/brand-v3-esign";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { renewalV3Copy } from "../../../../i18n/lanes/brand-v3-renewal";
import { rentReminderLines } from "../../../../i18n/lanes/rent-reminder-left-out";
import { tenantsCopy } from "../../../../i18n/lanes/brand-v3-tenants";
import { tenantOverviewCopy } from "../../../../i18n/lanes/brand-v3-tenant-overview";
import { moneyLabel } from "../../../../server/format";
import { displaySampleName } from "../../../../server/sandbox-data";
import type { RentReminderLeftOut } from "../../../../server/rent-reminder-left-out";
import type { Mgt180Bill, Mgt180Lease, Mgt180Tenant } from "../../../../server/mgt180-lease-page";
import { ManagerStatusTag } from "../status-tag";
import { billShownMinor } from "../money/action-cell";
import { LeaseEndChip, leaseEndAmount, leaseEndReceived, leaseEndStatus } from "../money/lease-end";
import { mgt180BillHref, mgt180BillOrder, mgt180MoveOutHref, type Mgt180LineOne, type Mgt180Tab, type Mgt180Urgent } from "./mgt180-rules";

/** MGT-180 presentation only (no reads). zh-TW: the copy card and every reused string are approved in zh-TW only. */
const t = makeT("zh-TW");
const L = "zh-TW" as const;
const href = (id: string, tab: Mgt180Tab) => `/m/leases/${encodeURIComponent(id)}${tab === "summary" ? "" : `?tab=${tab}`}`;

/** The one id the rendered 簽約 slot carries (top or bottom; only one renders), for ?tab=sign and the 繳款 link. Not
 * "esign": the MGT-158 card already carries that id on some paths, and an id must be unique. */
export const MGT180_SIGNING_ANCHOR = "lease-signing";

export function Mgt180Styles() {
  // eslint-disable-next-line @next/next/no-css-tags -- ON-only lease page stylesheet, scoped to html[data-brand="v2"][data-brand-v3]
  return <link rel="stylesheet" href="/brand/v3/lease-page.css" />;
}

/** AC1 line 1: {姓名} links to the tenant page and {房間} to the room page; every other part is text. */
export function Mgt180LineOneText({ line, tenant, room, link }: { line: Mgt180LineOne; tenant?: { name: string; href: string }; room: { label: string; href: string }; link?: { href: string; text: string } }) {
  const parts = line.text.split(/(\{姓名\}|\{房間\})/);
  if (line.who) tenant = { name: line.who.name, href: `/m/tenants/${encodeURIComponent(line.who.contactId)}` };
  return <p className="v3-lease-line1" data-line={line.kind}>{parts.map((part, n) =>
    part === "{姓名}" ? tenant ? <Link key={n} href={tenant.href}>{tenant.name}</Link> : null
      : part === "{房間}" ? <Link key={n} href={room.href}>{room.label}</Link>
      : <React.Fragment key={n}>{part}</React.Fragment>)}{link && <> <Link href={link.href} data-testid="mgt180-line-link">{link.text}</Link></>}</p>;
}

/** AC1 header and AC2 tab row. No page-level solid button: 「更多」 is outline and hidden when empty. */
export function Mgt180Header({ id, crumb, title, line, lineLink, urgent, tenant, room, menu, tabs, current, noList }: {
  id: string; crumb: string; title: string; line: Mgt180LineOne | null; lineLink?: { href: string; text: string }; urgent: Mgt180Urgent | null;
  tenant?: { name: string; href: string }; room: { label: string; href: string };
  menu: React.ReactNode[]; tabs: Mgt180Tab[]; current: Mgt180Tab; /** The lease list would refuse this viewer: 「租約」 is only a word (lease-menu.ts). */ noList?: boolean;
}) {
  const [, after] = crumb.split(" › ");
  const names: Record<Mgt180Tab, string> = { ...mgt180Copy.tabs, renewal: renewalV3Copy(L).entry };
  return <>
    <nav className="v3-lease-crumb" aria-label={mgt180Copy.crumb.split(" › ")[0]}>{noList ? t("s_fba85ae") : <Link href="/m/leases">{t("s_fba85ae")}</Link>}{after ? <> › {after}</> : null}</nav>
    <header className="v3-lease-head" data-testid="mgt180-head">
      <h1 id="mgt180-title">{title}</h1>
      {menu.length > 0 && <details className="v3-lease-more" data-testid="mgt180-more">
        <summary className="btn">{brandV3NavigationCopy(L).more}</summary>
        <div className="v3-lease-menu">{menu}</div>
      </details>}
      {line && <Mgt180LineOneText line={line} tenant={tenant} room={room} link={lineLink} />}
      {urgent && <p className="v3-lease-urgent" data-tone={urgent.tone} data-urgent={urgent.kind}><Link href={urgent.href}>{urgent.text}</Link></p>}
    </header>
    <nav className="v3-lease-tabs" aria-labelledby="mgt180-title" data-testid="mgt180-tabs">
      {tabs.map(tab => <Link key={tab} href={href(id, tab)} className={tab === current ? "on" : undefined}
        aria-current={tab === current ? "page" : undefined} data-tab={tab}>{names[tab]}</Link>)}
    </nav>
  </>;
}

/** AC3 item 3 租客: primary then co-tenants; name → tenant page; chip and phone only when the viewer may see them.
 * P-ACC gets neither (`chips`/`phones` false); the server already withheld the phone. */
export function Mgt180TenantsCard({ tenants, joined, phones, change }: { tenants: Mgt180Tenant[]; joined: Set<string> | null; phones: boolean;
  /** MGT-204-AC3, AC10: adding a co-tenant and taking one out. */
  change?: { saved?: string; add?: React.ReactNode; row: (tenant: Mgt180Tenant) => { below: React.ReactNode; saysJoined?: boolean } | null } }) {
  const e = esignCopy(L), role = inviteCardCopy(L);
  if (!tenants.length) return null;
  return <section className="v3-lease-card" id="lease-tenants" data-testid="mgt180-tenants" aria-labelledby="mgt180-tenants-title">
    <h2 id="mgt180-tenants-title">{tenantsCopy(L).title}</h2>
    {change?.saved && <p role="status" data-testid="cotenant-saved">{change.saved}</p>}
    {tenants.map(tenant => { const own = change?.row(tenant); return <React.Fragment key={tenant.contactId}><div className="v3-lease-row" data-contact={tenant.contactId}>
      <span><Link href={`/m/tenants/${encodeURIComponent(tenant.contactId)}`}>{displaySampleName(tenant.name)}</Link>
        {/* MGT-204-AC6: which of them is the main tenant, once there is more than one. */}
        {tenants.length > 1 && <span className="v3-lease-role" data-testid="mgt180-role">{tenant.role === "primary" ? role.primary : role.coTenant}</span>}
        {joined && !own?.saysJoined && <ManagerStatusTag status={joined.has(tenant.contactId) ? "已加入" : "未加入"}>{joined.has(tenant.contactId) ? e.joined : e.notJoined}</ManagerStatusTag>}</span>
      {phones && <span className="num" data-testid="mgt180-phone">{tenant.phone?.replace(/^\+886(9\d{2})(\d{3})(\d{3})$/, "0$1-$2-$3") || "—"}</span>}
    </div>{own?.below}</React.Fragment>; })}
    {change?.add}
  </section>;
}

/** The lease's own rent unit (「NT${amount}／季」, 「／年」, approved 11/29) and currency; monthly is the amount. */
export function mgt180Rent(lease: Pick<Mgt180Lease, "rentMinor" | "currency" | "rentFrequency">): string {
  const amount = moneyLabel(lease.rentMinor, lease.currency, L), c = renewalV3Copy(L);
  return lease.rentFrequency === "quarterly" ? c.perQuarter.replace("{amount}", amount)
    : lease.rentFrequency === "yearly" ? c.perYear.replace("{amount}", amount) : amount;
}

/** AC3 item 6 租約條件 (read only). 「修改」 opens the existing edit; the built lock line shows as is. */
export function Mgt180TermsCard({ id, lease, lessor, room, edit, locked, depositTab, editing }: {
  id: string; lease: Mgt180Lease; lessor: string; room: { label: string; href: string };
  edit: boolean; locked: boolean; depositTab: boolean; editing?: React.ReactNode;
}) {
  const deposit = lease.depositMinor && moneyLabel(lease.depositMinor, lease.currency, L);
  const row = (label: string, value: React.ReactNode, key: string) => <div className="v3-lease-row" key={key}><dt>{label}</dt><dd>{value}</dd></div>;
  return <section className="v3-lease-card v3-lease-terms" id="lease-terms" data-testid="mgt180-terms" aria-labelledby="mgt180-terms-title">
    <h2 id="mgt180-terms-title">{mgt180Copy.terms}{edit && <Link className="v3-lease-text" href={`/m/leases/${encodeURIComponent(id)}?edit=terms#lease-terms`} data-testid="mgt180-terms-edit">{t("s_ab26193")}</Link>}</h2>
    <dl>
      {row(mgt180Copy.place, <Link href={room.href}>{room.label}</Link>, "place")}
      {row(esignCopy(L).lessor, lessor, "lessor")}
      {row(t("i_period"), <span className="num">{lease.startDate ?? "—"} – {lease.endDate ?? "—"}</span>, "period")}
      {lease.moveOut && row(mgt202.label, <span className="v3-lease-move-out">{lease.movedOutOn ? <span className="num">{lease.movedOutOn}</span> : <span>{mgt202.none}</span>}
        {lease.moveOut.act && <Link className="v3-lease-text" href={mgt180MoveOutHref(id)} data-testid="mgt202-open">{lease.movedOutOn ? mgt202.correct : mgt202.record}</Link>}</span>, "moveOut")}
      {lease.rentMinor && row(t("i_rent_label"), <span className="num">{mgt180Rent(lease)}</span>, "rent")}
      {row(t("i_due_day_label"), lease.dueDay ? renewalV3Copy(L).dueDayValue.replace("{n}", String(lease.dueDay)) : "—", "due")}
      {deposit && row(t("i_deposit_label"), depositTab ? <Link href={`/m/leases/${encodeURIComponent(id)}?tab=deposit`}>{deposit}</Link> : deposit, "deposit")}
    </dl>
    {locked && <p className="v3-lease-note" data-testid="lease-terms-locked">{t("lease_terms_locked")}</p>}
    {editing}
  </section>;
}

/** AC4 繳款: one card, every bill of this lease, newest month first: month (link) | amount due | the money page's status word. */
export function Mgt180BillsCard({ id, bills, payRecord, signingComplete, signingLink, noReminder, prepaid }: {
  id: string; bills: Mgt180Bill[]; payRecord: boolean; signingComplete: boolean; signingLink: boolean;
  /** MGT-216: tenants who get no rent reminder, by reason. Named under each unpaid bill with rent. */
  noReminder?: RentReminderLeftOut;
  /** MGT-245-AC1: where 「記錄預繳租金」 leads. */
  prepaid?: string | null;
}) {
  const m = moneyPageCopy(L), pay = brandV3TenantPayCopy(L), leftOut = rentReminderLines(noReminder, L);
  return <section className="v3-lease-card v3-lease-bills" data-testid="mgt180-bills" aria-labelledby="mgt180-bills-title">
    <h2 id="mgt180-bills-title">{mgt180Copy.tabs.pay}</h2>
    {prepaid ? <p><Link className="v3-lease-text" href={prepaid} data-testid="to-prepaid">{prepaidCopy(L).title}</Link></p> : null}
    {bills.length === 0 ? <p className="v3-lease-empty" data-testid="mgt180-bills-empty">{signingComplete ? mgt180Copy.noBills : <>
      {t("i_no_invoice_yet")}{signingLink && <> <Link href={`/m/leases/${encodeURIComponent(id)}#${MGT180_SIGNING_ANCHOR}`}>{esignCopy(L).title}</Link></>}</>}</p>
      : mgt180BillOrder(bills).map(bill => {
        const owned = leaseEndStatus(bill, L);
        const word = bill.status === "stopped" ? null : m[bill.status];
        const amount = leaseEndAmount(bill) ?? (bill.status === "stopped" ? null : billShownMinor(bill)), received = leaseEndReceived(bill);
        // MGT-141-AC1: a part-paid month (部分已繳, or 逾期未繳 after the due day) adds 「已繳 NT${paid}・還差 NT${balance}」.
        const partPaid = (bill.status === "overdue" || bill.status === "partial") && BigInt(bill.confirmedMinor) > BigInt(0) && BigInt(bill.remainingMinor) > BigInt(0);
        return <div className="v3-lease-bill" id={`bill-${bill.month}`} key={bill.month} data-month={bill.month} data-status={bill.status}>
          <Link href={mgt180BillHref(bill, payRecord)}>{pay.monthWithYear.replace("{year}", bill.month.slice(0, 4)).replace("{month}", String(Number(bill.month.slice(5, 7))))}</Link>
          <span className="num">{amount === null ? "—" : moneyLabel(amount, bill.currency, L)}</span>
          <span className="v3-lease-status">{owned ?? (word && <ManagerStatusTag status={word}>{word}</ManagerStatusTag>)}<LeaseEndChip bill={bill} locale={L} /></span>
          {partPaid && <span className="v3-lease-sub num">{m.partialAmounts
            .replace("{paid}", moneyLabel(bill.confirmedMinor, bill.currency, L)).replace("{balance}", moneyLabel(bill.remainingMinor, bill.currency, L))}</span>}
          {received && <span className="v3-lease-sub num" data-testid="money-received-amount">{m.paid} {moneyLabel(received, bill.currency, L)}</span>}
          {!["paid", "settled", "reported", "stopped"].includes(bill.status) && noReminder?.months.includes(bill.month) && leftOut.map(line => <span key={line.reason} className="v3-lease-sub v3-lease-noreminder" data-testid="bill-no-reminder" data-reason={line.reason}>
            {line.text}{line.fill && <> <Link href={line.fill.href}>{line.fill.label}</Link></>}</span>)}
        </div>;
      })}
  </section>;
}

/** 「查看新租約」 (MGT-130-AC6), text. */
export function Mgt180Successor({ leaseId }: { leaseId: string }) {
  return <p className="v3-lease-successor"><Link className="v3-lease-text" data-testid="renewal-successor" href={`/m/leases/${encodeURIComponent(leaseId)}`}>{renewalV3Copy(L).viewNewLease}</Link></p>;
}

/** G-ERR: the approved 「目前無法載入，請再試一次。」 with a plain re-navigation. */
export function Mgt180Error({ id }: { id: string }) {
  const c = brandV3OwnerStateCopy(L);
  return <section className="v3-lease" role="alert" data-testid="mgt180-error"><p>{c.error}</p>
    <a className="btn" href={`/m/leases/${encodeURIComponent(id)}`}>{c.retry}</a></section>;
}

/** G-LOAD: a skeleton with no names, statuses or amounts. */
export function Mgt180Loading() {
  return <section className="v3-lease" aria-busy="true" aria-label={tenantsCopy(L).loading} data-testid="mgt180-loading">
    <span className="v3-lease-skeleton" aria-hidden="true" /><span className="v3-lease-skeleton" aria-hidden="true" />
  </section>;
}

export const mgt180MessageLabel = tenantOverviewCopy.messageLink;
