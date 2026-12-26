import { contactNotificationCopy } from "../../../../i18n/lanes/notification-center";
import React from "react";
import { randomUUID } from "node:crypto";
import { taipeiDate } from "../../../../lib/b071-renewal-ui";
import { mgt174Copy } from "../../../../i18n/lanes/brand-v3-mgt174";
import { inviteCardCopy } from "../../../../i18n/lanes/brand-v3-invite-card";
import { TenantContactDialog } from "../../../tenant-directory-edit";
import { directoryContactEditView } from "../../../../server/tenant-directory-edit";
import type { Session } from "../../../../server/types";
import type { JoinCard } from "../../../../server/join-card";
import { InviteCardV3 } from "../invite-card";
import { JoinCardV3 } from "../join-card";
import { UrgentLine } from "../properties/urgent-line";
import { currentTenantLease, formerTenantLease, currentRoomAssociation } from "./overview-rules";
import Link from "@/components/link";
import { makeT } from "../../../../i18n";
import { tenantOverviewCopy as c } from "../../../../i18n/lanes/brand-v3-tenant-overview";
import { tenantsCopy } from "../../../../i18n/lanes/brand-v3-tenants";
import { tenantOneCopy } from "../../../../i18n/lanes/brand-v3-tenant-one";
import { renewalCopy } from "../../../../i18n/renewal";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { leaseEndCopy } from "../../../../i18n/lanes/b124-lease-end";
import { brandV3OwnerStateCopy } from "../../../../i18n/lanes/brand-v3";
import { phoneHistoryCopy } from "../../../../i18n/lanes/brand-v3-phone-history";
import { phoneHistoryHref } from "./phone-history";
import { mgt180PaymentHistoryHref } from "../leases/mgt180-rules";
import { moneyLabel } from "../../../../server/format";
import { displaySampleName } from "../../../../server/sandbox-data";
import { correctedTenantInvite } from "./overview-data";
import type { TenantPageInvite } from "../../../../server/invite-card";
import type { OverviewMonth, OverviewReach, TenantOneReady, TenantOverview } from "../../../../server/b3-tenant-one";
import { statusKey } from "../../../ui";
import { ManagerStatusTag } from "../../m/status-tag";
import { ReminderEvidenceLines, type ReminderEvidence } from "./reminder-evidence";
import { tenantOneLead, TenantOneView } from "./tenant-one";

type Section = keyof OverviewReach;
const t = makeT("zh-TW");
const money = moneyPageCopy("zh-TW");
/** One month of 繳款: its state and its amount, in the words of the money page. A month whose bills were all stopped names the stop and what had been received
 * before it (MGT-157-AC15); without received money it stays 「—」. */
export function overviewMonth(month: OverviewMonth): { word: string; amount: string } {
  if (month.status !== "stopped") return { word: money[month.status], amount: moneyLabel(month.totalMinor, month.currency, "zh-TW") };
  const received = moneyLabel(month.confirmedMinor, month.currency, "zh-TW"), stops = leaseEndCopy("zh-TW");
  if (!month.stopKind) return { word: "—", amount: received };
  return { word: month.stopKind === "void" ? stops.voided : stops.writtenOff, amount: `${money.paid} ${received}` };
}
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
    {contactCard && <div className="v3-overview-side">{contactCard}</div>}<div className="v3-overview-stack">{children}</div>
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
function tenantInviteCard(invite: TenantPageInvite, id: string, name: string) {
  if (invite.data.state==="joined") return null;
  return <div id="tenant-invite">
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/invite-card.css" />
    <InviteCardV3 tenantPage kind="tenant" contactId={id} leaseId={invite.leaseId} targetId={invite.targetId}
      title={inviteCardCopy("zh-TW").tenantTitle.split("・")[0]} name={name} data={invite.data} requestId={randomUUID()} locale="zh-TW"/>
  </div>;
}

/** The directory checks its own flag and current contact authority, including custom roles. */
export async function tenantEditor(session: Session, id: string, plain?: TenantOneReady) {
  const view = await directoryContactEditView(session, id, "v3").catch(()=>null);
  if (!view) return;
  const visible = view.state==="enabled" || view.state==="notice";
  const scope = `${session.userId}:${session.orgId}:${session.environment}`;
  const invite = plain && session.locale==="zh-TW" ? await correctedTenantInvite(session,plain,view).catch(()=>null) : null;
  return {
    editable: view.state === "enabled",
    withdrawn: visible && view.withdrawn,
    render: (jump?: string) => <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      {visible && <link rel="stylesheet" href="/brand/v3/invite-card.css" />}
      <TenantContactDialog key={`${scope}:${id}`} locale={session.locale} scope={scope} contactId={id} view={view} plain={!!plain} jump={jump}>
        {invite && visible && tenantInviteCard(invite,id,view.name)}
      </TenantContactDialog>
    </>,
  };
}

/** What both looks of the page say and offer: one place for the sentence, the invitation and the edit entry. */
export function overviewParts({ data, editor, join }: { join?: JoinCard | null; editor?: Awaited<ReturnType<typeof tenantEditor>>; data: Extract<TenantOverview, { state: "ready" }> }) {
  const { lease, payments, messages } = data;
  const leases = lease?.state === "ready" ? lease.leases : [];
  const activeLead = tenantOneLead({ state: "ready", id: data.id, name: data.name, canViewContact: false, mobileRequired: false, leases }, "zh-TW");
  const name = displaySampleName(data.name);
  const current = currentTenantLease(leases);
  const hasCurrent = leases.some(item => item.status === "active" || item.status === "pending_signature");
  const former = formerTenantLease(leases);
  const invite = currentRoomAssociation(data.invite, former);
  const withdrawn = editor?.withdrawn;
  const notJoined = !!invite && invite.data.state !== "joined";
  const room = invite?.targetId && invite.place ? invite : undefined;
  const format = (pattern:string,unit:string,date="") => pattern.replace(/\{(姓名|單位|date)\}/g,(_,key:string)=>({"姓名":name,"單位":displaySampleName(unit),date} as Record<string,string>)[key]!);
  const lead = current?.startDate && (current.status==="pending_signature" || current.startDate > taipeiDate(new Date())) ? format(mgt174Copy.future,current.place,current.startDate)
    : activeLead !== name ? activeLead
    : room?.place && !withdrawn ? format(notJoined ? mgt174Copy.invited : mgt174Copy.joined,room.place)
    : former?.movedOutDate ? format(mgt174Copy.former,former.place,former.movedOutDate) : undefined;
  const latest = !notJoined && messages?.state === "ready" ? messages.latest : null;
  const inviteCard = notJoined && invite && tenantInviteCard(invite,data.id,name);
  // PLT-77-AC4: after a cancelled join the same invitation card opens from 「邀請租客」, next to the contact correction.
  const inviteLive = !!invite && (invite.data.state === "pending" || invite.data.state === "elsewhere");
  const again = !!join && !join.joined && !join.closed && !inviteLive;
  const edit = again && editor?.render(inviteCard ? "#tenant-invite" : undefined);
  const card = join ? <JoinCardV3 card={join} kind="tenant" contactId={data.id} name={data.name} live={inviteLive} edit={edit}>
    {!join.joined && inviteCard}</JoinCardV3> : inviteCard;
  const distinctLeases = payments?.state === "ready" && new Set(payments.months.map(item => item.leaseId)).size > 1;
  return { name, lead, leases, current, hasCurrent, room, notJoined, inviteCard, latest, edit, card, distinctLeases };
}

export function TenantOverviewView({ data, id, editor, join, reminderEvidence = [] }: { join?: JoinCard | null; editor?: Awaited<ReturnType<typeof tenantEditor>>; data: TenantOverview; id: string; reminderEvidence?: ReminderEvidence[] }) {
  if (data.state !== "ready") return <TenantOneView data={data} locale="zh-TW" id={id} />;
  const { lease, payments, repairs, messages } = data;
  const frequency = renewalCopy("zh-TW");
  const { name, lead, leases, current, hasCurrent, room, notJoined, inviteCard, latest, edit, card, distinctLeases } = overviewParts({ data, editor, join });
  return <section className="v3-tenants v3-tenant-overview" data-testid="v3-tenant-overview">
    <header className="v3-tenants-lead"><h1>{name}</h1>{lead && <p>{lead}</p>}
      {data.urgency && <UrgentLine item={data.urgency} month={payments?.state==="ready" && payments.currentMonth ? String(Number(payments.currentMonth.slice(5))) : ""} locale="zh-TW"/>}
    </header>
    <Grid contactCard={(card || notJoined || data.contact) && <>
      {card}
      {data.contact && <OverviewCard section="contact">
        <dl>
          <div><dt>{contact.phone}</dt><dd className="num">{data.contact.phone?.replace(/^\+886(9\d{2})(\d{3})(\d{3})$/, "0$1-$2-$3") || c.absent}</dd></div>
          <div><dt>{contact.line}</dt><dd>{data.contact.lineLinked ? contact.joined : contact.notJoined}</dd></div>
          <div><dt>{tenantOneCopy("zh-TW").email}</dt><dd>{data.contact.email || c.absent}</dd></div>
        </dl>
        {data.contact.notificationOff && <p>{contactNotificationCopy["zh-TW"].off}</p>}
        {!edit && editor?.render(inviteCard ? "#tenant-invite" : undefined)}
        {data.contact.phoneHistory && <Action href={phoneHistoryHref(data.id)}>{phoneHistoryCopy("zh-TW").entry}</Action>}
      </OverviewCard>}</>}>
      {lease && <OverviewCard section="lease" action={leases.length === 1 ? <Action href={`/m/leases/${leases[0].id}`}>{c.leaseLink}</Action> : undefined}>
        {lease.state === "unavailable" ? <SectionError id={id} /> : <>
          {leases.length === 0 && <p>{c.emptyLease}</p>}
          {!hasCurrent && (room?.targetId || data.canCreateLease) && <Action outline href={room?.targetId ? `/m/leases/new?roomId=${encodeURIComponent(room.targetId)}&tenantId=${encodeURIComponent(data.id)}` : `/m/leases/new?tenantId=${encodeURIComponent(data.id)}`}>{t("s_f426ede")}</Action>}
          {leases.length > 0 && <ul>{leases.map(item => {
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
        </>}
      </OverviewCard>}
      {payments && <OverviewCard section="payments" action={<Action href={mgt180PaymentHistoryHref(leases, current)}>{c.paymentLink}</Action>}>
        {payments.state === "unavailable" ? <SectionError id={id} /> : payments.months.length === 0 ? <p>{c.emptyPayments}</p> :
          <ul>{payments.months.map(month => {
            const { word: label, amount } = overviewMonth(month);
            const place = leases.find(item => item.id === month.leaseId)?.place;
            return <li className="v3-overview-row v3-overview-payment" key={`${month.leaseId}:${month.month}`}>
              <span>{payments.currentMonth?.slice(0, 4) === month.month.slice(0, 4)
                ? money.month.replace("{month}", String(Number(month.month.slice(5)))) : month.month}
                {distinctLeases && place && <span className="v3-overview-sub">{displaySampleName(place)}</span>}
              </span>
              <span className="num v3-overview-due">{amount}</span>
              <span className="v3-overview-amount"><ManagerStatusTag status={label}>{label}</ManagerStatusTag>
                {month.status !== "stopped" && month.status !== "paid" && BigInt(month.remainingMinor) > BigInt(0) &&
                  <span className="num">{c.remaining.replace("{amount}", moneyLabel(month.remainingMinor, month.currency, "zh-TW"))}</span>}
              </span>
              <ReminderEvidenceLines month={month} evidence={reminderEvidence} />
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
        {messages.state === "unavailable" ? <SectionError id={id} /> : !latest ? <p>{notJoined ? t("es_MSG_title") : c.emptyMessages}</p> :
          <div className="v3-overview-row"><span>{latest.preview ?? "—"}</span>
            <time className="num" dateTime={latest.at}>{latest.localDate === latest.today ? t("i_today") : latest.localDate} {latest.localTime}</time>
          </div>}
      </OverviewCard>}
    </Grid>
  </section>;
}
