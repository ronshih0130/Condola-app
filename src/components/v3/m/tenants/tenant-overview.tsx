import React from "react";
import Link from "next/link";
import { makeT } from "../../../../i18n";
import { tenantOverviewCopy as c } from "../../../../i18n/lanes/brand-v3-tenant-overview";
import { tenantsCopy } from "../../../../i18n/lanes/brand-v3-tenants";
import { tenantOneCopy } from "../../../../i18n/lanes/brand-v3-tenant-one";
import { renewalCopy } from "../../../../i18n/renewal";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { brandV3OwnerStateCopy } from "../../../../i18n/lanes/brand-v3";
import { phoneHistoryCopy } from "../../../../i18n/lanes/brand-v3-phone-history";
import { phoneHistoryHref } from "./phone-history";
import { moneyLabel } from "../../../../server/format";
import { displaySampleName } from "../../../../server/sandbox-data";
import type { OverviewReach, TenantOverview } from "../../../../server/b3-tenant-one";
import { statusKey } from "../../../ui";
import { ManagerStatusTag } from "../../m/status-tag";
import { tenantOneLead, TenantOneView } from "./tenant-one";

type Section = keyof OverviewReach;
const t = makeT("zh-TW");
const money = moneyPageCopy("zh-TW");
const contact = tenantsCopy("zh-TW");
const recovery = brandV3OwnerStateCopy("zh-TW");
const order: Section[] = ["contact", "lease", "payments", "repairs", "messages"];

function OverviewCard({ section, action, children }: { section: Section; action?: React.ReactNode; children: React.ReactNode }) {
  const titleId = `tenant-overview-${section}-title`;
  return <section className="v3-tenants-card v3-overview-card" data-overview-section={section} aria-labelledby={titleId}>
    <header><h2 id={titleId}>{c[section]}</h2>{action}</header>
    {children}
  </section>;
}
function Grid({ contactCard, children }: { contactCard?: React.ReactNode; children: React.ReactNode }) {
  return <div className={`v3-overview-grid${contactCard ? " v3-overview-with-contact" : ""}`}>
    {contactCard}<div className="v3-overview-stack">{children}</div>
  </div>;
}
function Action({ href, children, outline = false }: { href: string; children: React.ReactNode; outline?: boolean }) {
  return <Link className={outline ? "v3-overview-action v3-overview-outline" : "v3-overview-action"} href={href} prefetch={false}>{children}</Link>;
}
function SectionError({ id }: { id: string }) {
  return <div className="v3-overview-error" role="alert"><p>{recovery.error}</p>
    {/* A plain navigation forces a fresh read even when the failed page URL is unchanged. */}
    <a className="v3-overview-action v3-overview-outline" href={`/m/tenants/${encodeURIComponent(id)}`}>{recovery.retry}</a>
  </div>;
}
export function TenantOverviewLoading({ reach }: { reach: Readonly<OverviewReach> }) {
  const skeleton = (section: Section) => <OverviewCard section={section} key={section}>
    <span className="v3-overview-skeleton" aria-hidden="true" /><span className="v3-overview-skeleton" aria-hidden="true" />
  </OverviewCard>;
  return <section className="v3-tenants v3-tenant-overview" aria-busy="true" aria-label={contact.loading}>
    <header className="v3-tenants-lead"><span className="v3-overview-skeleton" aria-hidden="true" /></header>
    <Grid contactCard={reach.contact ? skeleton("contact") : undefined}>
      {order.filter(section => section !== "contact" && reach[section]).map(skeleton)}
    </Grid>
  </section>;
}
export function TenantOverviewView({ data, id }: { data: TenantOverview; id: string }) {
  if (data.state !== "ready") return <TenantOneView data={data} locale="zh-TW" id={id} />;
  const { lease, payments, repairs, messages } = data;
  const leases = lease?.state === "ready" ? lease.leases : [];
  const frequency = renewalCopy("zh-TW");
  const lead = tenantOneLead({ state: "ready", id: data.id, name: data.name, canViewContact: false, mobileRequired: false, leases }, "zh-TW");
  const latest = messages?.state === "ready" ? messages.latest : null;
  const distinctLeases = payments?.state === "ready" && new Set(payments.months.map(item => item.leaseId)).size > 1;
  return <section className="v3-tenants v3-tenant-overview" data-testid="v3-tenant-overview">
    <header className="v3-tenants-lead"><h1>{lead}</h1></header>
    <Grid contactCard={data.contact && <OverviewCard section="contact">
        <dl>
          <div><dt>{contact.phone}</dt><dd className="num">{data.contact.phone || c.absent}</dd></div>
          <div><dt>{contact.line}</dt><dd>{data.contact.lineLinked ? contact.joined : contact.notJoined}</dd></div>
          <div><dt>{tenantOneCopy("zh-TW").email}</dt><dd>{data.contact.email || c.absent}</dd></div>
        </dl>
        {data.contact.phoneHistory && <Action href={phoneHistoryHref(data.id)}>{phoneHistoryCopy("zh-TW").entry}</Action>}
      </OverviewCard>}>
      {lease && <OverviewCard section="lease" action={leases.length === 1 ? <Action href={`/m/leases/${leases[0].id}`}>{c.leaseLink}</Action> : undefined}>
        {lease.state === "unavailable" ? <SectionError id={id} /> : leases.length === 0 ? <p>{c.emptyLease}</p> :
          <ul>{leases.map(item => {
            const amount = moneyLabel(item.rentMinor, item.currency, "zh-TW");
            return <li key={item.id}>
              <div className="v3-overview-row"><span>{displaySampleName(item.place)}</span>
                <span className="num">{item.rentFrequency === "monthly" ? t("i_per_month", { amount }) : item.rentFrequency === "quarterly" || item.rentFrequency === "yearly" ? `${frequency[item.rentFrequency]} ${amount}` : amount}</span>
              </div>
              <div className="v3-overview-row">
                <span className="num">{item.startDate ?? "—"}～{item.endDate ?? "—"}</span>
                {item.status !== "active" && <ManagerStatusTag status={t(statusKey(item.status))}>{t(statusKey(item.status))}</ManagerStatusTag>}
                {leases.length > 1 && <Action href={`/m/leases/${item.id}`}>{c.leaseLink}</Action>}
              </div>
            </li>;
          })}</ul>}
      </OverviewCard>}
      {payments && <OverviewCard section="payments" action={<Action href="/m/payments">{c.paymentLink}</Action>}>
        {payments.state === "unavailable" ? <SectionError id={id} /> : payments.months.length === 0 ? <p>{c.emptyPayments}</p> :
          <ul>{payments.months.map(month => {
            const label = month.status === "stopped" ? "—" : money[month.status];
            const place = leases.find(item => item.id === month.leaseId)?.place;
            return <li className="v3-overview-row" key={`${month.leaseId}:${month.month}`}>
              <span>{payments.currentMonth?.slice(0, 4) === month.month.slice(0, 4)
                ? money.month.replace("{month}", String(Number(month.month.slice(5)))) : month.month}
                {distinctLeases && place && <span className="v3-overview-sub">{displaySampleName(place)}</span>}
              </span>
              <span className="v3-overview-amount"><ManagerStatusTag status={label}>{label}</ManagerStatusTag>
                {month.status !== "stopped" && month.status !== "paid" && BigInt(month.remainingMinor) > BigInt(0) &&
                  <span className="num">{c.remaining.replace("{amount}", moneyLabel(month.remainingMinor, month.currency, "zh-TW"))}</span>}
              </span>
            </li>;
          })}</ul>}
      </OverviewCard>}
      {repairs && <OverviewCard section="repairs" action={<Action href="/m/tickets">{c.repairLink}</Action>}>
        {repairs.state === "unavailable" ? <SectionError id={id} /> : repairs.open.length === 0 ? <p>{c.emptyRepairs}</p> :
          <ul>{repairs.open.map(item => <li className="v3-overview-row" key={item.id}><span>{item.title}</span>
            <ManagerStatusTag status={t(statusKey(item.status))}>{t(statusKey(item.status))}</ManagerStatusTag>
          </li>)}</ul>}
      </OverviewCard>}
      {messages && <OverviewCard section="messages" action={latest ? <Action outline href={`/m/messages/${latest.threadId}`}>{c.messageLink}</Action> : undefined}>
        {messages.state === "unavailable" ? <SectionError id={id} /> : !latest ? <p>{c.emptyMessages}</p> :
          <div className="v3-overview-row"><span>{latest.preview ?? "—"}</span>
            <time className="num" dateTime={latest.at}>{latest.localDate === latest.today ? t("i_today") : latest.localDate} {latest.localTime}</time>
          </div>}
      </OverviewCard>}
    </Grid>
  </section>;
}
