import React, { type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { conversationCopy, messagesEmptyCopy } from "@/i18n/lanes/brand-v3-messages";
import { brandV4MessagesCopy } from "@/i18n/lanes/brand-v4-messages";
import { resolveEmptyCta } from "@/lib/empty-cta";
import { visitWhen } from "@/server/b088-visit-rules";
import type { ConversationHead, ConversationMessage, ConversationRow } from "@/server/conversations";
import type { TenantEndedLeaseSummary } from "@/server/tenant-lease-history";
import type { CalendarMode } from "@/server/types";
import type { SetupProgress } from "@/server/onboarding-progress";
import { brandV3TenantHomeCopy } from "@/i18n/lanes/brand-v3-tenant-home";
import { displaySampleName } from "@/server/sandbox-data";
import { LinkedRows } from "@/components/row-links";
import { ResponsiveList } from "../v3/m/responsive-list";
import { MessageBoxV4 } from "./message-box";
import { comma, pastLine, pastPlace, phoneHref } from "./past-line";

type Action = (form: FormData) => void | Promise<void>;
const Frame = ({ children, className = "", testId }: { children: ReactNode; className?: string; testId: string }) => <div className="b4"><div className="b4-region"><section className={`b4-lease-page b4-talks ${className}`} data-testid={testId}>{children}</section></div></div>;
const Icon = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;

/** Staff, all conversations (`d-msg`): whoever waits for an answer first, each part in the server's order (the latest message first). */
export function MessagesV4({ threads, locale }: { threads: ConversationRow[]; locale: Locale }) {
  const c = brandV4MessagesCopy(locale), talk = conversationCopy(locale), t = makeT(locale), waiting = threads.filter(row => row.waiting), rest = threads.filter(row => !row.waiting);
  const name = (row: ConversationRow) => displaySampleName(row.tenants.join(talk.names) || row.place), href = (row: ConversationRow) => `/m/messages/${row.id}`;
  const list = (title: string | null, rows: ConversationRow[]) => rows.length ? <section>{title ? <h2 className="b4-h2">{title}</h2> : null}<ul className="b4-list">{rows.map(row => <li key={row.id} data-testid="conversation-row">
    <Link className="b4-lease" href={href(row)}><span><b>{name(row)}</b><span className="b4-m b4-line">{displaySampleName(row.place)}</span>{row.preview ? <span className="b4-line b4-talks-last">{row.preview}</span> : null}</span><Icon d="M9 6l6 6-6 6" /></Link></li>)}</ul></section> : null;
  return <Frame testId="messages-v4" className="b4-talks-all">
    <h1 className="b4-h1">{(waiting.length ? c.title : c.titleNone).replace("{m}", String(threads.length)).replace("{n}", String(waiting.length))}</h1>
    <ResponsiveList className="b4-leases-list" enabled wide={<div className="v3-wide-only"><table className="b4-tb b4-talks-tb" aria-label={t("i_nav_msg")}>
      <thead><tr>{[t("s_74f19b0"), c.room, c.last, c.state].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <LinkedRows>{[...waiting, ...rest].map(row => <tr key={row.id} data-testid="conversation-row" data-clickable=""><td><Link className="b4-lease" href={href(row)} data-row-link=""><b>{name(row)}</b></Link></td><td>{displaySampleName(row.place)}</td>
        <td><span className="b4-talks-last">{row.preview}</span></td><td>{row.waiting ? <span className="b4-st warn">{talk.waiting}</span> : null}</td></tr>)}</LinkedRows></table></div>}>
      <div className="v3-narrow-only">{list(talk.waiting, waiting)}{list(waiting.length ? c.others : null, rest)}</div>
    </ResponsiveList>
  </Frame>;
}

/** No conversation yet (`d-msg-none`, `d-msg-empty`): today's sentences and the same rule for the button. */
export function MessagesEmptyV4({ setup, locale }: { setup: SetupProgress; locale: Locale }) {
  const t = makeT(locale), id = setup.tenantJoined ? "MSG_joined" : "MSG", copy = messagesEmptyCopy(locale, setup.tenantJoined), cta = resolveEmptyCta({ page: "MSG", setup, can: key => setup.permissions.includes(key) });
  return <Frame testId={`empty-${id}`}>
    <header><h1 className="b4-h1">{copy?.title ?? t(`es_${id}_title`)}</h1><p>{copy?.reason ?? t(`es_${id}_reason`)}</p>{cta.showAdminHint ? <p>{t("es_common_admin_hint")}</p> : null}</header>
    {cta.primary ? <Link className="b4-btn pri wide" href={cta.primary.href}>{t(cta.primary.key)}</Link> : null}
    {cta.links.slice(0, 2).map(link => <Link key={link.key} className="b4-lk" href={link.href}>{t(link.key)}</Link>)}
  </Frame>;
}

/** Every message with its sender and time (MGT-207-AC1), oldest first. `right`: the reader's own side. */
function Talk({ messages, locale, right }: { messages: ConversationMessage[]; locale: Locale; right: (message: ConversationMessage) => boolean }) {
  const copy = conversationCopy(locale);
  return <ul className="b4-chat">{messages.map(message => {
    const { date, time } = visitWhen(message.at, message.timezone, locale), from = message.from ? `${displaySampleName(message.from)}${message.roommate ? copy.roommate : ""}${comma(locale)}` : "";
    return <li key={message.id} data-testid="conversation-message" data-side={right(message) ? "right" : "left"}><span className="b4-m">{from}{date} {time}</span>{message.body ? <p>{message.body}</p> : null}</li>;
  })}</ul>;
}
/** The empty message is said under the box; any other refusal stands above it. */
const refusal = (error: string | undefined) => ({ box: error === "errors.required" ? error : null, page: error && error !== "errors.required" ? error : null });

/** Staff, one conversation (`d-chat`): the tenants on the left, the company on the right, whoever of the company wrote. */
export function ConversationV4({ id, head, messages, locale, error, action }: { id: string; head: ConversationHead; messages: ConversationMessage[]; locale: Locale; error?: string; action: Action }) {
  const t = makeT(locale), said = refusal(error);
  return <Frame testId="conversation-v4">
    <Link className="b4-back" href="/m/messages"><Icon d="M15 6l-6 6 6 6" />{t("i_nav_msg")}</Link>
    <header><h1 className="b4-h1">{displaySampleName(head.tenants.join(conversationCopy(locale).names)) || t("i_message")}</h1>
      <p><Link className="b4-lk" href={`/m/leases/${head.leaseId}`} data-testid="conversation-lease">{displaySampleName(head.place)}</Link></p></header>
    {said.page ? <p className="b4-note danger" role="alert" data-testid="error-banner">{errorText(t, said.page)}</p> : null}
    {messages.length ? <Talk messages={messages} locale={locale} right={message => Boolean(message.company)} /> : null}
    <MessageBoxV4 action={action} fields={{ threadId: id }} count={messages.length} label={t("i_message")} send={t("i_reply")} sending={t("i_portal_working")} required={errorText(t, "errors.required")} error={said.box ? errorText(t, "errors.required") : null} />
  </Frame>;
}

export type EarlierTalk = { id: string; company: string; start: string; messages: ConversationMessage[] };
/** The conversations of leases that have ended, to read only. `threads` null: they couldn't be read. */
export type EndedTalks = { threads: { id: string; lease: TenantEndedLeaseSummary; messages: ConversationMessage[] }[]; company: string; phone: string | null; email: string | null } | { threads: null };
const NONE: EndedTalks = { threads: [], company: "", phone: null, email: null };
/** A tenant's conversation with the company (`te-msg`): their own on the right; earlier, cancelled and ended leases are folded below and
 * can only be read. Without a running lease the latest ended one stands open, with the company's phone and Email where the box would be. */
export function TenantMessagesV4({ lease, messages, shared, box, earlier, ended = NONE, locale, calendar = "gregorian", error }: {
  ended?: EndedTalks; calendar?: CalendarMode;
  lease: { company: string; place: string } | null; messages: ConversationMessage[]; shared: boolean; box: { action: Action; fields: Record<string, string>; maxLength?: number; testId?: string } | null; earlier: EarlierTalk[]; locale: Locale; error?: string;
}) {
  const t = makeT(locale), c = brandV4MessagesCopy(locale), said = refusal(error), own = (message: ConversationMessage) => message.mine;
  const past = ended.threads ?? [], open = lease ? null : past[0] ?? null, dial = ended.threads && ended.phone ? phoneHref(ended.phone) : null;
  return <Frame testId="tenant-messages-v4">
    <header><h1 className="b4-h1">{lease || earlier.length || past.length || !ended.threads ? t("i_nav_msg") : t("i_empty")}</h1>{lease ? <p className="b4-m">{c.at.replace("{company}", () => lease.company).replace("{place}", () => displaySampleName(lease.place))}</p>
      : open && ended.threads ? <p className="b4-m b4-past-line">{c.at.replace("{company}", () => ended.company).replace("{place}", () => pastPlace(open.lease))}<br />{pastLine(open.lease, locale, calendar)}</p> : null}</header>
    {said.page ? <p className="b4-note danger" role="alert" data-testid="error-banner">{errorText(t, said.page)}</p> : null}
    {messages.length ? <Talk messages={messages} locale={locale} right={own} /> : null}
    {lease ? <div className="b4-chat-end">{shared && box ? <p className="b4-m" data-testid="conversation-shared">{conversationCopy(locale).shared}</p> : null}
      {box ? <MessageBoxV4 {...box} count={messages.length} label={t("i_message")} send={t("i_send")} sending={t("i_portal_working")} required={errorText(t, "errors.required")} error={said.box ? errorText(t, "errors.required") : null} /> : <p>{t("i_empty")}</p>}</div> : null}
    {open && ended.threads ? <><Talk messages={open.messages} locale={locale} right={own} /><div className="b4-chat-end" data-testid="ended-talk-contact"><p>{c.over.replace("{company}", () => ended.company)}</p>
      {ended.phone || ended.email ? <dl className="b4-facts">{ended.phone ? <div><dt>{c.phone}</dt><dd>{dial ? <a className="b4-lk" href={dial}>{ended.phone}</a> : ended.phone}</dd></div> : null}
        {ended.email ? <div><dt>Email</dt><dd><a className="b4-lk" href={`mailto:${ended.email}`}>{ended.email}</a></dd></div> : null}</dl> : null}</div></> : null}
    {!ended.threads ? <div role="alert" data-testid="ended-talks-failed"><p>{brandV3TenantHomeCopy(locale).readFailed}</p><Link className="b4-lk" href="/t/messages">{brandV3TenantHomeCopy(locale).retry}</Link></div> : null}
    {past.filter(talk => talk !== open).map(talk => <details key={talk.id} className="b4-chat-old" data-testid="ended-talk"><summary><span><b>{pastPlace(talk.lease)}</b><br /><span className="b4-m b4-past-line">{pastLine(talk.lease, locale, calendar)}</span></span><Icon d="M6 9l6 6 6-6" /></summary><Talk messages={talk.messages} locale={locale} right={own} /></details>)}
    {earlier.map(talk => <details key={talk.id} className="b4-chat-old"><summary><b>{c.ended.replace("{company}", () => talk.company).replace("{date}", talk.start.replace(/-0?/g, "/"))}</b><Icon d="M6 9l6 6 6-6" /></summary><Talk messages={talk.messages} locale={locale} right={own} /></details>)}
  </Frame>;
}
