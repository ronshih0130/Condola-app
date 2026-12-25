import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { brandV3NotificationsCopy } from "@/i18n/lanes/brand-v3-notifications";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { mgt175Copy } from "@/i18n/lanes/brand-v3-mgt175";
import { moneyPageCopy } from "@/i18n/lanes/brand-v3-money";
import { phoneHistoryCopy } from "@/i18n/lanes/brand-v3-phone-history";
import { tenantOneCopy } from "@/i18n/lanes/brand-v3-tenant-one";
import { tenantOverviewCopy as c } from "@/i18n/lanes/brand-v3-tenant-overview";
import { tenantsCopy } from "@/i18n/lanes/brand-v3-tenants";
import { contactNotificationCopy } from "@/i18n/lanes/notification-center";
import { renewalCopy } from "@/i18n/renewal";
import type { OverviewLease, TenantOverview } from "@/server/b3-tenant-one";
import { moneyLabel } from "@/server/format";
import { displaySampleName } from "@/server/sandbox-data";
import { statusKey } from "../ui";
import { mgt180PaymentHistoryHref } from "../v3/m/leases/mgt180-rules";
import { listPhone } from "../v3/m/lists/rules";
import { UrgentLine } from "../v3/m/properties/urgent-line";
import { phoneHistoryHref } from "../v3/m/tenants/phone-history";
import { ReminderEvidenceLines } from "../v3/m/tenants/reminder-evidence";
import { overviewParts, type TenantOverviewView } from "../v3/m/tenants/tenant-overview";
import { managerStatusTone } from "../v3/status-tone";
import { listDate } from "../v3/m/wide-list-format";

/** Brand 4.0 one tenant (hub wave2 `tenant`, `tenant-notjoined`): the reads, permissions and sentence of the overview (MGT-140, MGT-174).
 * Money and repairs come first, how to reach them last. zh-TW only, like the page it replaces. */
const L = "zh-TW" as const, t = makeT(L), money = moneyPageCopy(L), contact = tenantsCopy(L), recovery = brandV3OwnerStateCopy(L);
const Arrow = ({ d, className }: { d: string; className?: string }) => <svg className={className} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
const Frame = ({ children, ...rest }: { children: ReactNode } & React.ComponentProps<"section">) => <div className="b4"><div className="b4-region"><section {...rest} className="b4-lease-page b4-tenant">{children}</section></div></div>;
const Back = () => <Link className="b4-back" href="/m/tenants"><Arrow d="M15 6l-6 6 6 6" />{contact.title}</Link>;
const page = (id: string) => `/m/tenants/${encodeURIComponent(id)}`, slashes = (text: string) => text.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_, y, m, d) => `${y}/${Number(m)}/${Number(d)}`);
const Word = ({ status }: { status: string }) => { const text = t(statusKey(status)); return <span className={`b4-st ${managerStatusTone(text) ?? "mute"}`}>{text}</span>; };

export const TenantLoadingV4 = () => <Frame aria-busy="true" aria-label={contact.loading} data-testid="tenant-loading-v4"><Back /><div className="b4-sk" aria-hidden="true"><i /><i /><i /><i /></div></Frame>;

function Part({ name, action, children }: { name: "contact" | "lease" | "payments" | "repairs" | "messages"; action?: ReactNode; children: ReactNode }) {
  return <section data-overview-section={name} aria-labelledby={`tenant-${name}`}><div className="b4-lease-h"><h2 id={`tenant-${name}`} className="b4-h2">{c[name]}</h2>{action}</div>{children}</section>;
}
/** A plain link: it reads again even when the address stays the same. */
const Failed = ({ id }: { id: string }) => <div role="alert"><p>{recovery.error}</p><a className="b4-lk" href={page(id)}>{recovery.retry}</a></div>;
const rent = (lease: OverviewLease) => {
  const amount = moneyLabel(lease.rentMinor, lease.currency, L);
  return lease.rentFrequency === "monthly" ? t("i_per_month", { amount }) : lease.rentFrequency === "quarterly" || lease.rentFrequency === "yearly" ? `${renewalCopy(L)[lease.rentFrequency]} ${amount}` : amount;
};
const date = (value: string | null) => value ? listDate(value, value, true) : "—";

export function TenantV4({ data, id, editor, join, reminderEvidence = [] }: Parameters<typeof TenantOverviewView>[0]) {
  if (data.state !== "ready") return <TenantRefusedV4 state={data.state} id={id} />;
  const { lease, payments, repairs, messages } = data, d = data.contact;
  const { name, lead, leases, current, hasCurrent, room, notJoined, inviteCard, latest, edit, card, distinctLeases } = overviewParts({ data, editor, join });
  return <Frame data-testid="tenant-v4">
    <Back />
    <header><h1 className="b4-h1">{name}</h1>{lead ? <p className="b4-say">{slashes(lead)}</p> : null}
      {data.urgency ? <UrgentLine item={"date" in data.urgency && data.urgency.date ? { ...data.urgency, date: slashes(data.urgency.date) } : data.urgency} month={payments?.state === "ready" && payments.currentMonth ? String(Number(payments.currentMonth.slice(5))) : ""} locale={L} /> : null}</header>
    <div className="b4-lease-body">
      {join?.joined ? null : card}
      {payments ? <Part name="payments">{payments.state === "unavailable" ? <Failed id={id} /> : !payments.months.length ? <p className="b4-m">{c.emptyPayments}</p>
        : <ul className="b4-list">{payments.months.map(month => {
          const word = month.status === "stopped" ? "—" : money[month.status], place = distinctLeases && leases.find(item => item.id === month.leaseId)?.place;
          const name = payments.currentMonth?.slice(0, 4) === month.month.slice(0, 4) ? money.month.replace("{month}", String(Number(month.month.slice(5)))) : month.month.replace("-", "/");
          return <li key={`${month.leaseId}:${month.month}`} data-status={month.status}><div><span className="num">{name}，{moneyLabel(month.totalMinor, month.currency, L)}</span>
            {place ? <span className="b4-m b4-line">{displaySampleName(place)}</span> : null}
            <ReminderEvidenceLines month={month} evidence={reminderEvidence} day={slashes} /></div>
            <span className="b4-tenant-due"><span className={`b4-st ${managerStatusTone(word) ?? "mute"}`}>{word}</span>
              {month.status !== "stopped" && month.status !== "paid" && BigInt(month.remainingMinor) > BigInt(0) ? <span className="b4-m b4-line num">{c.remaining.replace("{amount}", moneyLabel(month.remainingMinor, month.currency, L))}</span> : null}</span></li>;
        })}</ul>}
        <p><Link className="b4-lk" href={mgt180PaymentHistoryHref(leases, current)} prefetch={false}>{c.paymentLink}</Link></p></Part> : null}
      {repairs ? <Part name="repairs" action={<Link className="b4-lk" href="/m/tickets" prefetch={false}>{c.repairLink}</Link>}>{repairs.state === "unavailable" ? <Failed id={id} /> : !repairs.open.length ? <p className="b4-m">{c.emptyRepairs}</p>
        : <ul className="b4-list">{repairs.open.map(item => <li key={item.id}><Link className="b4-lease" href={`/m/tickets/${item.id}`} prefetch={false}><span><b>{item.title}</b><span className="b4-line"><Word status={item.status} /></span></span><Arrow className="go" d="M9 6l6 6-6 6" /></Link></li>)}</ul>}</Part> : null}
      {lease ? <Part name="lease" action={leases.length === 1 ? <Link className="b4-lk" href={`/m/leases/${leases[0].id}`} prefetch={false}>{c.leaseLink}</Link> : undefined}>
        {lease.state === "unavailable" ? <Failed id={id} /> : <>
          {!leases.length ? <p className="b4-m">{c.emptyLease}</p> : leases.length === 1 ? <dl className="b4-facts">
            <div><dt>{mgt175Copy(L).room}</dt><dd>{displaySampleName(leases[0].place)}</dd></div>
            <div><dt>{t("i_period")}</dt><dd className="num">{date(leases[0].startDate)} – {date(leases[0].endDate)}</dd></div>
            <div><dt>{t("i_rent_label")}</dt><dd className="num">{rent(leases[0])}</dd></div>
            {leases[0].status !== "active" ? <div><dt>{t("i_status")}</dt><dd><Word status={leases[0].status} /></dd></div> : null}</dl>
            : <ul className="b4-list">{leases.map(item => <li key={item.id}><Link className="b4-lease" href={`/m/leases/${item.id}`} prefetch={false}><span><b>{displaySampleName(item.place)}</b>
              <span className="b4-m b4-line num">{date(item.startDate)} – {date(item.endDate)}</span><span className="b4-m b4-line num">{rent(item)}</span>{item.status !== "active" ? <span className="b4-line"><Word status={item.status} /></span> : null}</span><Arrow className="go" d="M9 6l6 6-6 6" /></Link></li>)}</ul>}
          {!hasCurrent && (room?.targetId || data.canCreateLease) ? <p className="b4-tenant-do"><Link className="b4-btn wide" prefetch={false} href={room?.targetId ? `/m/leases/new?roomId=${encodeURIComponent(room.targetId)}&tenantId=${encodeURIComponent(data.id)}` : `/m/leases/new?tenantId=${encodeURIComponent(data.id)}`}>{t("s_f426ede")}</Link></p> : null}</>}
      </Part> : null}
      {messages ? <Part name="messages">{messages.state === "unavailable" ? <Failed id={id} /> : !latest ? <p className="b4-m">{notJoined ? t("es_MSG_title") : c.emptyMessages}</p>
        : <><p className="b4-tenant-msg"><span>{latest.preview ?? "—"}</span> <time className="b4-m num" dateTime={latest.at}>{latest.localDate === latest.today ? t("i_today") : slashes(latest.localDate)} {latest.localTime}</time></p>
          <p className="b4-tenant-do"><Link className="b4-btn wide" href={`/m/messages/${latest.threadId}`} prefetch={false}>{c.messageLink}</Link></p></>}</Part> : null}
      {join?.joined ? card : null}
      {d ? <Part name="contact"><dl className="b4-facts">
        <div><dt>{contact.phone}</dt><dd className="num">{listPhone(d.phone) ?? c.absent}</dd></div>
        <div><dt>{contact.line}</dt><dd>{d.lineLinked ? contact.joined : contact.notJoined}</dd></div>
        <div><dt>{tenantOneCopy(L).email}</dt><dd>{d.email || c.absent}</dd></div></dl>
        {d.notificationOff ? <p className="b4-m">{contactNotificationCopy[L].off}</p> : null}
        {!edit ? <div className="b4-tenant-edit">{editor?.render(inviteCard ? "#tenant-invite" : undefined)}</div> : null}
        {d.phoneHistory ? <p><Link className="b4-lk" href={phoneHistoryHref(data.id)} prefetch={false}>{phoneHistoryCopy(L).entry}</Link></p> : null}</Part> : null}
    </div>
  </Frame>;
}
function TenantRefusedV4({ state, id }: { state: Exclude<TenantOverview["state"], "ready">; id: string }) {
  return <Frame><Back /><h1 className="b4-h1">{contact.title}</h1>{state === "forbidden" ? <p className="b4-say" role="status">{brandV3NotificationsCopy(L).staffDenied}</p>
    : <div role="alert"><p className="b4-say">{contact.failed}</p><a className="b4-btn" href={page(id)}>{contact.retry}</a></div>}</Frame>;
}
