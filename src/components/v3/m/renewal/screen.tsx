'use client';

import React, { useId, useRef, useState } from 'react';
import Link from '@/components/link';
import { makeT, type Locale } from '@/i18n';
import { formatDate, moneyLabel } from '@/server/format';
import { dictionary } from '@/i18n';
import { overlappingLease } from '@/server/lease-rules';
import { renewalV3Copy, fill, type RenewalV3Copy } from '@/i18n/lanes/brand-v3-renewal';
import { actionCompareRenewalTerms, actionRecordRenewalIntent, actionSaveRenewalTerms, actionReadRenewal } from '@/server/b071-renewal-ui-actions';
import { actionOpenRenewalCreate } from '@/server/b071-renewal-actions';
import { RENEWAL_CHANNELS, RENEWAL_CHOICES, partyRevisions, renewalComparison, renewalFieldCodes, type RenewalReply, type RenewalChannel, type RenewalFieldCode, type RenewalNotice, type RenewalParty, type RenewalState, type RenewalView } from '@/lib/b071-renewal-ui';
import { RENEWAL_REPLY_KEYS, type RenewalChoice, type RenewalInputs } from '@/lib/b071-renewal';
import type { RenewalTerms } from '@/lib/renewal-comparison';
import { ManagerStatusTag } from '../status-tag';
import { Illustration } from '../../illustrations';

type Calendar = 'gregorian' | 'roc';
type Ctx = { c: RenewalV3Copy; t: ReturnType<typeof makeT>; locale: Locale; calendar: Calendar; view: RenewalView; reload: () => Promise<void>;
  /** hub #234: owners whose rule did not accept the last checked terms (new rent lower than now). */
  ruleLower: ReadonlySet<string>; setRuleLower: (keys: string[]) => void };

/** Full-year civil dates, as the approved staff frames (ROC calendar keeps its existing formatter). */
function civil(date: string | null, locale: Locale, calendar: Calendar) {
  if (!date) return '';
  return calendar === 'roc' ? formatDate(date, locale, calendar, dictionary(locale)) : date;
}
const choiceLabel = (c: RenewalV3Copy, choice: RenewalChoice) => choice === 'renew' ? c.renew : choice === 'decline' ? c.decline : c.undecided;
/** Status keys are the zh-TW approved labels (PLT-58-AC4 §5); unlisted labels keep no tone, as that rule requires. */
const CHOICE_KEY: Record<RenewalChoice, string> = { renew: '要續約', decline: '不續約', undecided: '尚未決定' };
function Tag({ status, children }: { status: string; children: React.ReactNode }) {
  return <ManagerStatusTag status={status} fallback={<span className="v3-rnw-label">{children}</span>}>{children}</ManagerStatusTag>;
}
function sourceLabel(c: RenewalV3Copy, source: RenewalParty['source'] | RenewalNotice['source'], channel: RenewalChannel | null) {
  if (source === 'tenant_app') return c.tenantApp;
  if (source === 'owner_app') return c.ownerApp;
  if (source === 'rule') return c.ruleSource;
  if (source === 'staff' && channel) return c[channel];
  return null;
}
const partyTitle = (c: RenewalV3Copy, side: 'tenant' | 'owner', name: string) => side === 'tenant' ? fill(c.tenantCard, { 租客: name }) : fill(c.ownerCard, { 屋主: name });
const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
function newKey(ref: React.MutableRefObject<{ key: string; payload: string } | null>, payload: unknown) {
  const text = JSON.stringify(payload);
  if (!ref.current || ref.current.payload !== text) ref.current = { key: crypto.randomUUID(), payload: text };
  return ref.current.key;
}
function replyMessage(c: RenewalV3Copy, reply: RenewalReply) {
  return reply.status === 'conflict' ? c.stale : reply.status === 'denied' ? c.noPermission : c.saveFailed;
}

/** MGT-130 R3-RNW-INTENT / R3-RNW-CMP / R31-STAFF. Zero outbound: nothing here sends, schedules or creates a thread. */
export function RenewalScreen({ leaseId, initial, locale, calendar, homeHref }: { leaseId: string; initial: RenewalState; locale: Locale; calendar: Calendar; homeHref: string }) {
  const c = renewalV3Copy(locale), t = makeT(locale);
  const [state, setState] = useState<RenewalState>(initial);
  const [reloading, setReloading] = useState(false), [reloadFailed, setReloadFailed] = useState(false);
  const [ruleLowerKeys, setRuleLowerKeys] = useState<string[]>([]);
  async function reload() {
    setReloading(true); setReloadFailed(false);
    try {
      const next = await actionReadRenewal({ leaseId });
      // Review r2: reconcile the local lower-rent override with the fresh server read (see ruleLower below).
      if (next.state === 'ready') { setState(next); setRuleLowerKeys(keys => keys.filter(k => next.view.parties.some(p => p.partyKey === k && p.revision === 0))); } else { setReloadFailed(true); if (state.state !== 'ready') setState(next); }
    } catch { setReloadFailed(true); }
    finally { setReloading(false); }
  }
  if (state.state !== 'ready') return state.state === 'loading' ? <RenewalSkeleton /> : state.state === 'denied' ? <RenewalDenied locale={locale} homeHref={homeHref} /> : <section className="v3-rnw" data-testid="renewal-error">
    <div className="v3-rnw-alert" role="alert"><p>{c.readFailed}</p>
      <button type="button" className="v3-rnw-outline" disabled={reloading} onClick={() => leaseId ? void reload() : window.location.reload()}>{c.retry}</button></div>
  </section>;
  // The lower-rent override is derived from the LATEST server state: it applies only while that owner still has no
  // explicit intent (revision 0, i.e. only the 租金不降 rule speaks for them). A recorded 要續約 (or any explicit answer)
  // always wins, and CMP / 建立續約租約 then follow the server's own eligibility.
  const ruleLower: ReadonlySet<string> = new Set(ruleLowerKeys.filter(k => state.view.parties.some(p => p.partyKey === k && p.side === 'owner' && p.revision === 0)));
  const view = state.view, ctx: Ctx = { c, t, locale, calendar, view, reload, ruleLower, setRuleLower: keys => setRuleLowerKeys(keys) };
  const owners = view.parties.filter(p => p.side === 'owner');
  return <section className="v3-rnw" data-testid="renewal-v3" aria-busy={reloading || undefined}>
    <p className="v3-rnw-crumb"><Link href="/m/leases">{c.lease}</Link><span aria-hidden="true">›</span><Link href={`/m/leases/${view.leaseId}`}>{view.address}</Link></p>
    {reloadFailed ? <div className="v3-rnw-alert" role="alert"><p>{c.readFailed}</p>
      <button type="button" className="v3-rnw-outline" disabled={reloading} onClick={() => void reload()}>{c.retry}</button></div> : null}
    {view.mutable && view.endDate && view.daysLeft !== null ? <header className="v3-rnw-head" data-testid="renewal-lead">
      <h1>{fill(c.lead, { 租客: view.tenantName, date: civil(view.endDate, locale, calendar), n: view.daysLeft })}</h1>
      <p>{c.leadHelp}</p>
    </header> : null}
    <div className="v3-rnw-cards">
      {view.parties.map(party => <PartyCard key={`${party.partyKey}:${party.revision}`} ctx={ctx} party={party} />)}
    </div>
    {view.notice ? <NoticeCard key={`notice:${view.noticeRevision}`} ctx={ctx} notice={view.notice} /> : null}
    {view.mutable && !view.bothRenew && owners.length === 1 ? <div className="v3-rnw-card v3-rnw-help"><p>{c.twoPartyHelp}</p></div> : null}
    {view.successorLeaseId ? <p className="v3-rnw-successor"><Link className="v3-rnw-text" href={`/m/leases/${view.successorLeaseId}`} data-testid="renewal-successor">{c.viewNewLease}</Link></p> : null}
    {view.bothRenew || view.savedTerms || (view.termsNeeded && view.mutable && view.canWrite) ? <Comparison key={`terms:${view.termsRevision}:${view.fingerprint}`} ctx={ctx} /> : null}
  </section>;
}

function PartyCard({ ctx, party }: { ctx: Ctx; party: RenewalParty }) {
  const { c, view, locale, calendar } = ctx;
  // hub #234 / review: the server rejected the checked (lower) rent for this owner's 租金不降就交給管理方 rule, even if an
  // earlier saved rent had been rule-approved. The rule is not consent for these terms: present 尚未決定 with the form.
  const lowered = ctx.ruleLower.has(party.partyKey);
  const display: RenewalChoice | null = lowered ? 'undecided' : party.choice ?? (party.side === 'owner' ? 'undecided' : null);
  const recorded = !lowered && (party.revision > 0 || party.source === 'rule');
  const [editing, setEditing] = useState(false);
  const formOpen = view.canWrite && (editing || !recorded);
  const source = sourceLabel(c, party.source, party.channel);
  const date = party.source === 'rule' ? party.ruleDate : party.statedOn;
  return <article className="v3-rnw-card" data-party={party.partyKey} data-testid="renewal-party">
    <div className="v3-rnw-row"><h2>{partyTitle(c, party.side, party.name)}</h2>
      <span className="v3-rnw-tags">
        {party.source === 'rule' && !lowered ? <Tag status="依授權規則：交給管理方">{c.ruleIntent}</Tag> : display ? <Tag status={CHOICE_KEY[display]}>{choiceLabel(c, display)}</Tag> : null}
        {party.modified ? <Tag status="已修改">{c.modified}</Tag> : null}
      </span></div>
    {recorded && !editing ? <>
      {source ? <p className="v3-rnw-kv"><span>{c.source}</span><b>{source}</b></p> : null}
      {date ? <p className="v3-rnw-kv"><span>{c.date}</span><b>{civil(date, locale, calendar)}</b></p> : null}
      {party.recorderName ? <p className="v3-rnw-kv"><span>{c.recorder}</span><b>{party.recorderName}</b></p> : null}
      {view.canWrite ? <div className="v3-rnw-actions">
        <button type="button" className="v3-rnw-text" onClick={() => setEditing(true)}>{c.modify}</button>
        {display === 'undecided' && party.threadHref ? <a className="v3-rnw-outline" href={party.threadHref}>{c.ask}</a> : null}
      </div> : null}
      {view.canWrite && display === 'undecided' && party.threadHref ? <p className="v3-rnw-help">{fill(c.askHelp, { 對象: party.name })}</p> : null}
    </> : null}
    {formOpen ? <IntentForm ctx={ctx} party={party} initialChoice={party.revision > 0 ? party.choice : party.side === 'owner' ? 'undecided' : null}
      onCancel={recorded ? () => setEditing(false) : undefined} /> : null}
  </article>;
}

type Draft = { choice: RenewalChoice | null; channel: RenewalChannel | null; statedOn: string; plannedOn: string };
function IntentForm({ ctx, party, initialChoice, onCancel }: { ctx: Ctx; party: RenewalParty; initialChoice: RenewalChoice | null; onCancel?: () => void }) {
  const { c, t, view } = ctx;
  const plannedBefore = view.notice?.status === 'active' && view.notice.giverKey === party.partyKey ? view.notice.plannedOn ?? '' : '';
  const [draft, setDraft] = useState<Draft>({ choice: initialChoice, channel: null, statedOn: view.orgToday ?? '', plannedOn: plannedBefore });
  const [errors, setErrors] = useState<{ statedOn?: string; plannedOn?: string }>({});
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const request = useRef<{ key: string; payload: string } | null>(null), id = useId();
  const decline = draft.choice === 'decline';
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !draft.choice || !draft.channel) return;
    const next: typeof errors = {};
    if (!draft.statedOn) next.statedOn = c.dateRequired; else if (!validDate(draft.statedOn)) next.statedOn = t('i_date_invalid');
    if (decline) { if (!draft.plannedOn) next.plannedOn = c.dateRequired; else if (!validDate(draft.plannedOn)) next.plannedOn = t('i_date_invalid'); }
    setErrors(next); setMessage('');
    if (Object.keys(next).length) return;
    const payload = { leaseId: view.leaseId, partyKey: party.partyKey, expectedRevision: party.revision, noticeRevision: view.noticeRevision,
      fingerprint: view.intentFingerprint, choice: draft.choice, staffChannel: draft.channel, statedOn: draft.statedOn, ...(decline ? { plannedOn: draft.plannedOn } : {}) };
    const requestId = newKey(request, payload);
    setBusy(true);
    try {
      const reply = await actionRecordRenewalIntent({ ...payload, requestId });
      if (reply.status === 'saved') { request.current = null; await ctx.reload(); return; }
      if (reply.status !== 'error') request.current = null;
      if (reply.status === 'invalid_date') setErrors(decline ? { plannedOn: t('i_date_invalid') } : { statedOn: t('i_date_invalid') });
      else setMessage(replyMessage(c, reply));
    } catch { setMessage(c.saveFailed); /* Lost reply: keep the same request key for an exact retry. */ }
    finally { setBusy(false); }
  }
  const radio = (name: string, value: string, label: string, checked: boolean, onChange: () => void) =>
    <label key={value} className="v3-rnw-opt"><input type="radio" name={name} value={value} checked={checked} onChange={onChange} disabled={busy} /><span>{label}</span></label>;
  return <form className="v3-rnw-form" onSubmit={submit} noValidate data-testid="renewal-intent-form">
    <fieldset><legend>{c.intent}</legend><div className="v3-rnw-opts">
      {RENEWAL_CHOICES.map(choice => radio(`${id}-choice`, choice, choiceLabel(c, choice), draft.choice === choice, () => setDraft(d => ({ ...d, choice }))))}
    </div></fieldset>
    <fieldset><legend>{c.channel}</legend><div className="v3-rnw-opts">
      {RENEWAL_CHANNELS.map(channel => radio(`${id}-channel`, channel, c[channel], draft.channel === channel, () => setDraft(d => ({ ...d, channel }))))}
    </div></fieldset>
    <DateField id={`${id}-stated`} label={decline ? c.noticeDate : c.date} value={draft.statedOn} error={errors.statedOn} disabled={busy}
      onChange={value => { setDraft(d => ({ ...d, statedOn: value })); setErrors(e => ({ ...e, statedOn: undefined })); }} />
    {decline ? <>
      <DateField id={`${id}-planned`} label={c.plannedOn} value={draft.plannedOn} error={errors.plannedOn} disabled={busy}
        onChange={value => { setDraft(d => ({ ...d, plannedOn: value })); setErrors(e => ({ ...e, plannedOn: undefined })); }} />
      <p className="v3-rnw-help">{c.noticeHelp}</p>
    </> : null}
    {message ? <p className="v3-rnw-error" role="alert">{message}</p> : null}
    {(party.ruleConditional && party.ruleLower) || ctx.ruleLower.has(party.partyKey) ? <p className="v3-rnw-help" data-testid="renewal-rule-lower">{c.ruleOwnerLower}</p> : null}
    <div className="v3-rnw-actions">
      <button type="submit" className="v3-rnw-primary" disabled={busy || !draft.choice || !draft.channel} aria-busy={busy || undefined}>{c.record}</button>
      {party.threadHref ? <a className="v3-rnw-outline" href={party.threadHref}>{c.ask}</a> : null}
      {onCancel ? <button type="button" className="v3-rnw-text" disabled={busy} onClick={onCancel}>{c.cancel}</button> : null}
    </div>
    {party.threadHref ? <p className="v3-rnw-help">{fill(c.askHelp, { 對象: party.name })}</p> : null}
  </form>;
}

function DateField({ id, label, value, error, disabled, onChange }: { id: string; label: string; value: string; error?: string; disabled?: boolean; onChange: (value: string) => void }) {
  return <div className="v3-rnw-field"><label htmlFor={id}>{label}</label>
    <input id={id} type="date" value={value} disabled={disabled} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined} onChange={e => onChange(e.target.value)} />
    {error ? <p className="v3-rnw-error" id={`${id}-error`}>{error}</p> : null}</div>;
}

function NoticeCard({ ctx, notice }: { ctx: Ctx; notice: RenewalNotice }) {
  const { c, view, locale, calendar } = ctx;
  const [editing, setEditing] = useState(false);
  const giver = view.parties.find(p => p.partyKey === notice.giverKey) ?? null;
  const source = sourceLabel(c, notice.source, notice.channel);
  return <article className="v3-rnw-card" data-testid="renewal-notice">
    <div className="v3-rnw-row"><h2>{c.notice}</h2><span className="v3-rnw-tags">
      {notice.status === 'withdrawn' ? <Tag status="已撤回">{c.withdrawn}</Tag> : notice.modified ? <Tag status="已修改">{c.modified}</Tag> : null}
    </span></div>
    {notice.giverName && notice.giverSide ? <p className="v3-rnw-kv"><span>{c.giver}</span><b>{partyTitle(c, notice.giverSide, notice.giverName)}</b></p> : null}
    {!editing ? <>
      {source ? <p className="v3-rnw-kv"><span>{c.channel}</span><b>{source}</b></p> : null}
      {notice.noticeOn ? <p className="v3-rnw-kv"><span>{c.noticeDate}</span><b>{civil(notice.noticeOn, locale, calendar)}</b></p> : null}
      {notice.plannedOn ? <p className="v3-rnw-kv"><span>{c.plannedOn}</span><b>{civil(notice.plannedOn, locale, calendar)}</b></p> : null}
      {view.canWrite && notice.status === 'active' && giver ? <div className="v3-rnw-actions">
        <button type="button" className="v3-rnw-text" onClick={() => setEditing(true)}>{c.modify}</button></div> : null}
    </> : giver ? <NoticeForm ctx={ctx} notice={notice} giver={giver} onCancel={() => setEditing(false)} /> : null}
  </article>;
}

/** 退租通知 correction by the same giver (OQ-5): the notice stays one effective notice; another giver is refused. */
function NoticeForm({ ctx, notice, giver, onCancel }: { ctx: Ctx; notice: RenewalNotice; giver: RenewalParty; onCancel: () => void }) {
  const { c, t, view } = ctx;
  const [channel, setChannel] = useState<RenewalChannel | null>(notice.channel);
  const [noticeOn, setNoticeOn] = useState(notice.noticeOn ?? ''), [plannedOn, setPlannedOn] = useState(notice.plannedOn ?? '');
  const [errors, setErrors] = useState<{ noticeOn?: string; plannedOn?: string }>({});
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const request = useRef<{ key: string; payload: string } | null>(null), id = useId();
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !channel) return;
    const next: typeof errors = {};
    if (!noticeOn) next.noticeOn = c.dateRequired; else if (!validDate(noticeOn)) next.noticeOn = t('i_date_invalid');
    if (!plannedOn) next.plannedOn = c.dateRequired; else if (!validDate(plannedOn)) next.plannedOn = t('i_date_invalid');
    setErrors(next); setMessage('');
    if (Object.keys(next).length) return;
    const payload = { leaseId: view.leaseId, partyKey: giver.partyKey, expectedRevision: giver.revision, noticeRevision: view.noticeRevision,
      fingerprint: view.intentFingerprint, choice: 'decline' as const, staffChannel: channel, statedOn: noticeOn, plannedOn };
    const requestId = newKey(request, payload);
    setBusy(true);
    try {
      const reply = await actionRecordRenewalIntent({ ...payload, requestId });
      if (reply.status === 'saved') { request.current = null; await ctx.reload(); return; }
      if (reply.status !== 'error') request.current = null;
      if (reply.status === 'invalid_date') setErrors({ plannedOn: t('i_date_invalid') });
      else setMessage(replyMessage(c, reply));
    } catch { setMessage(c.saveFailed); }
    finally { setBusy(false); }
  }
  return <form className="v3-rnw-form" onSubmit={submit} noValidate data-testid="renewal-notice-form">
    <fieldset><legend>{c.channel}</legend><div className="v3-rnw-opts">
      {RENEWAL_CHANNELS.map(value => <label key={value} className="v3-rnw-opt"><input type="radio" name={`${id}-channel`} value={value} checked={channel === value} disabled={busy}
        onChange={() => setChannel(value)} /><span>{c[value]}</span></label>)}
    </div></fieldset>
    <DateField id={`${id}-notice`} label={c.noticeDate} value={noticeOn} error={errors.noticeOn} disabled={busy} onChange={v => { setNoticeOn(v); setErrors(e => ({ ...e, noticeOn: undefined })); }} />
    <DateField id={`${id}-planned`} label={c.plannedOn} value={plannedOn} error={errors.plannedOn} disabled={busy} onChange={v => { setPlannedOn(v); setErrors(e => ({ ...e, plannedOn: undefined })); }} />
    <p className="v3-rnw-help">{c.noticeHelp}</p>
    {message ? <p className="v3-rnw-error" role="alert">{message}</p> : null}
    <div className="v3-rnw-actions">
      <button type="submit" className="v3-rnw-primary" disabled={busy || !channel}>{c.save}</button>
      <button type="button" className="v3-rnw-text" disabled={busy} onClick={onCancel}>{c.cancel}</button>
    </div>
  </form>;
}

function termValue(ctx: Ctx, terms: RenewalTerms) {
  const { c, locale, calendar } = ctx;
  const money = (minor: string) => moneyLabel(minor, terms.currency, locale);
  return {
    term: `${civil(terms.startDate, locale, calendar)}～${terms.endDate ? civil(terms.endDate, locale, calendar) : ''}`,
    // Only the monthly suffix is approved; other stored frequencies show the amount with the existing legacy label.
    // hub #233: the stored amount with the lease's own unit (／月 ／季 ／年).
    rent: terms.frequency === 'monthly' ? fill(c.perMonth, { amount: money(terms.rentMinor) }) : terms.frequency === 'quarterly' ? fill(c.perQuarter, { amount: money(terms.rentMinor) })
      : terms.frequency === 'yearly' ? fill(c.perYear, { amount: money(terms.rentMinor) }) : money(terms.rentMinor),
    dueDay: fill(c.dueDayValue, { n: terms.dueDay }),
    deposit: money(terms.depositMinor),
  };
}

const FIELDS: { key: keyof RenewalInputs; label: string; type: 'date' | 'text'; mode?: 'numeric' | 'decimal' }[] = [
  { key: 'startDate', label: 's_28aabc4', type: 'date' }, { key: 'months', label: 's_02229b6', type: 'text', mode: 'numeric' },
  { key: 'rent', label: 'i_base_rent', type: 'text', mode: 'decimal' }, { key: 'dueDay', label: 's_aa47e23', type: 'text', mode: 'numeric' },
  { key: 'depositMonths', label: 's_8ed103e', type: 'text', mode: 'decimal' },
];

function Comparison({ ctx }: { ctx: Ctx }) {
  const { c, t, view } = ctx;
  const saved = view.savedTerms;
  // Review r1 #1: a conditional owner rule needs candidate terms, so the editor also opens when the outcome depends on them.
  const open = view.bothRenew || view.termsNeeded;
  const [editing, setEditing] = useState(view.canWrite && view.mutable && open && !saved);
  const [inputs, setInputs] = useState<RenewalInputs>(view.initialInputs);
  const [depositReason, setDepositReason] = useState(view.depositReason);
  const [deposit, setDeposit] = useState<'reason' | 'block' | null>(view.depositState === 'reason' || view.depositState === 'block' ? view.depositState : null);
  const [errors, setErrors] = useState<Partial<Record<keyof RenewalInputs, string>>>({});
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const [createMessage, setCreateMessage] = useState(''), [creating, setCreating] = useState(false);
  const request = useRef<{ key: string; payload: string; fingerprint?: string } | null>(null), id = useId();
  const fieldText = (key: keyof RenewalInputs, code: RenewalFieldCode, label: string) => code === 'dateRequired' ? c.dateRequired : code === 'dateInvalid' ? t('i_date_invalid')
    : code === 'amountRequired' ? c.amountRequired : code === 'halfStep' ? t('i_deposit_half_step') : t('i_step_incomplete', { field: t(label) });
  function show(codes: Partial<Record<keyof RenewalInputs, RenewalFieldCode>>) {
    setErrors(Object.fromEntries(FIELDS.filter(f => codes[f.key]).map(f => [f.key, fieldText(f.key, codes[f.key]!, f.label)])));
  }
  function overlapError(): string | null {
    const next = renewalComparison(view.currentTerms, inputs);
    const hit = next ? overlappingLease(view.targetLeases, next.terms.startDate, next.terms.endDate ?? '') : null;
    return hit ? t('i_room_lease_exists', { start: hit.start, end: hit.end }) : null;
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setMessage('');
    const codes = renewalFieldCodes(inputs, view.currentTerms.currency, view.currentTerms.minorUnit);
    if (Object.keys(codes).length) { show(codes); return; }
    const overlap = overlapError();
    if (overlap) { setErrors({ startDate: overlap }); return; }
    setErrors({});
    const key = JSON.stringify([inputs, depositReason]);
    setBusy(true);
    try {
      // Review r1 #2: an unanswered save is retried with the SAME request id and the SAME compared fingerprint, so S1
      // replays its receipt instead of the page's advanced revision turning the retry into a conflict.
      let pending = request.current && request.current.payload === key ? request.current : null;
      if (!pending) {
        const parties = partyRevisions(view.parties[0]?.revision ?? 0, view.parties.filter(p => p.side === 'owner').map(p => ({ partyKey: p.partyKey, revision: p.revision })));
        const checked = await actionCompareRenewalTerms({ leaseId: view.leaseId, inputs, depositReason, base: { termsRevision: view.termsRevision, noticeRevision: view.noticeRevision, parties } });
        if ((checked.status !== 'ready' && checked.status !== 'not_ready') || !checked.fingerprint) {
          if (checked.fields) show(checked.fields);
          else if (checked.deposit) setDeposit(checked.deposit);
          else if (checked.status === 'not_ready' && checked.ruleOwners?.length) ctx.setRuleLower(checked.ruleOwners); // inputs kept; owner card explains
          else if (checked.status === 'not_ready') setMessage(checked.reason === 'owner' ? '' : overlapError() ?? c.saveFailed);
          else setMessage(replyMessage(c, checked));
          return;
        }
        ctx.setRuleLower([]);
        pending = request.current = { key: crypto.randomUUID(), payload: key, fingerprint: checked.fingerprint };
      }
      const reply = await actionSaveRenewalTerms({ leaseId: view.leaseId, requestId: pending.key, fingerprint: pending.fingerprint!, inputs, depositReason });
      // Review r2: {status:'error'} is an uncertain commit outcome (server exception), like a lost reply: keep the request id
      // and compared fingerprint so the identical retry reaches the receipt-aware save. Clear only on a definite outcome.
      if (reply.status !== 'error') request.current = null;
      if (reply.status === 'saved') { await ctx.reload(); return; }
      if (reply.deposit) setDeposit(reply.deposit);
      else if (reply.status === 'not_ready') setMessage(overlapError() ?? c.saveFailed);
      else setMessage(replyMessage(c, reply));
    } catch { setMessage(c.saveFailed); /* Lost reply: keep request id + fingerprint for the exact retry. */ }
    finally { setBusy(false); }
  }
  async function create() {
    if (creating || !saved || view.savedRevision === null) return;
    setCreating(true); setCreateMessage('');
    try {
      const reply = await actionOpenRenewalCreate({ leaseId: view.leaseId, termsRevision: view.savedRevision, fingerprint: view.fingerprint });
      if (reply.handoffId && /^[0-9a-f-]{36}$/i.test(reply.handoffId)) { window.location.assign(`/m/leases/new/renewal/${reply.handoffId}`); return; }
      setCreateMessage(reply.error === RENEWAL_REPLY_KEYS.conflict ? c.stale : reply.error === RENEWAL_REPLY_KEYS.denied ? c.noPermission : c.saveFailed);
    } catch { setCreateMessage(c.saveFailed); }
    setCreating(false);
  }
  const before = termValue(ctx, view.currentTerms), after = saved ? termValue(ctx, saved) : null;
  const diff = saved ? renewalComparison(view.currentTerms, view.initialInputs)?.diff ?? null : null;
  // A frequency change (e.g. 現在 ／季 → 續約後 ／月) is a change of the rent row (hub #233).
  const changed = { term: Boolean(diff && (diff.startDate || diff.endDate)), rent: Boolean(diff?.rent || diff?.frequency), dueDay: Boolean(diff?.dueDay), deposit: Boolean(diff?.deposit) };
  const canCreate = view.canWrite && view.mutable && view.bothRenew && view.ready && Boolean(saved) && !editing;
  return <section className="v3-rnw-cmp" data-testid="renewal-cmp">
    {view.mutable && view.bothRenew && view.canWrite && ctx.ruleLower.size === 0 ? <header className="v3-rnw-head v3-rnw-cmp-head"><h2>{c.cmpLead}</h2>
      {view.canWrite ? <button type="button" className="v3-rnw-primary" data-testid="renewal-create" disabled={!canCreate || creating} aria-busy={creating || undefined} onClick={() => void create()}>{c.create}</button> : null}
    </header> : null}
    {createMessage ? <p className="v3-rnw-error" role="alert">{createMessage}</p> : null}
    <div className="v3-rnw-cards">
      {after ? <div className="v3-rnw-card"><table className="v3-rnw-table">
        <thead><tr><th scope="col">{c.item}</th><th scope="col">{c.now}</th><th scope="col">{c.after}</th><th scope="col"><span className="v3-rnw-sr">{c.changed}</span></th></tr></thead>
        <tbody>{(['term', 'rent', 'dueDay', 'deposit'] as const).map(key => <tr key={key}>
          <th scope="row">{c[key]}</th><td>{before[key]}</td><td>→ {after[key]}</td><td>{changed[key] ? <Tag status="有變動">{c.changed}</Tag> : null}</td>
        </tr>)}</tbody>
      </table></div> : null}
      {view.mutable && view.bothRenew && view.canWrite && ctx.ruleLower.size === 0 ? <div className="v3-rnw-card"><h2>{c.next}</h2><p>{c.nextBody}</p><p className="v3-rnw-help">{c.nextNote}</p>
        {view.canWrite && !editing ? <div className="v3-rnw-actions"><button type="button" className="v3-rnw-text" onClick={() => setEditing(true)}>{c.editTerms}</button></div> : null}
      </div> : null}
    </div>
    {!view.bothRenew && view.termsNeeded && view.mutable && view.canWrite && !editing ? <div className="v3-rnw-actions">
      <button type="button" className="v3-rnw-text" onClick={() => setEditing(true)}>{c.editTerms}</button></div> : null}
    {editing && view.canWrite && !view.bothRenew && view.termsNeeded && !saved && ctx.ruleLower.size === 0
      ? <p className="v3-rnw-help" data-testid="renewal-rule-terms-first">{c.ruleTermsFirst}</p> : null}
    {editing && view.canWrite ? <form className="v3-rnw-card v3-rnw-form" onSubmit={save} noValidate data-testid="renewal-terms-form">
      <div className="v3-rnw-grid">{FIELDS.map(field => <div className="v3-rnw-field" key={field.key}>
        <label htmlFor={`${id}-${field.key}`}>{t(field.label)}</label>
        <input id={`${id}-${field.key}`} type={field.type} inputMode={field.mode} value={inputs[field.key]} disabled={busy}
          aria-invalid={errors[field.key] ? true : undefined} aria-describedby={errors[field.key] ? `${id}-${field.key}-error` : undefined}
          onChange={e => { const value = e.target.value; setInputs(v => ({ ...v, [field.key]: value })); setErrors(v => ({ ...v, [field.key]: undefined })); }} />
        {errors[field.key] ? <p className="v3-rnw-error" id={`${id}-${field.key}-error`}>{errors[field.key]}</p> : null}
      </div>)}</div>
      {deposit === 'block' ? <p className="v3-rnw-error" role="alert">{t('deposit_policy_block', { cap: view.depositCap ?? 0 })}</p> : null}
      {deposit === 'reason' ? <div className="v3-rnw-field">
        <p className="v3-rnw-help">{view.depositCap === 2 ? t('lease_deposit_cap') : t('lease_deposit_over', { months: inputs.depositMonths, cap: view.depositCap ?? 0 })}</p>
        <label htmlFor={`${id}-reason`}>{t('deposit_policy_reason')}</label>
        <textarea id={`${id}-reason`} value={depositReason} disabled={busy} onChange={e => setDepositReason(e.target.value)} />
      </div> : null}
      {message ? <p className="v3-rnw-error" role="alert">{message}</p> : null}
      <div className="v3-rnw-actions">
        <button type="submit" className="v3-rnw-primary" disabled={busy} aria-busy={busy || undefined}>{c.save}</button>
        {saved ? <button type="button" className="v3-rnw-text" disabled={busy} onClick={() => { setEditing(false); setErrors({}); setMessage(''); ctx.setRuleLower([]); }}>{c.cancel}</button> : null}
      </div>
    </form> : null}
  </section>;
}

/** GS-02 loading: skeletons hold the layout; no intent, date or count. */
export function RenewalSkeleton() {
  return <section className="v3-rnw" aria-busy="true" data-testid="renewal-loading">
    <div className="v3-rnw-skeleton v3-rnw-skeleton-title" aria-hidden="true" />
    <div className="v3-rnw-cards" aria-hidden="true">{[0, 1].map(i => <div className="v3-rnw-card" key={i}><span className="v3-rnw-skeleton" /><span className="v3-rnw-skeleton" /><span className="v3-rnw-skeleton" /></div>)}</div>
  </section>;
}

/** B1-NOPERM (GS-03, #220 r16 text): drawing 26, one sentence, one way back. */
export function RenewalDenied({ locale, homeHref }: { locale: Locale; homeHref: string }) {
  const c = renewalV3Copy(locale);
  return <section className="v3-rnw v3-rnw-denied" data-testid="renewal-denied">
    <Illustration name="26" />
    <p>{c.noPermission}</p>
    <a className="v3-rnw-primary" href={homeHref}>{c.home}</a>
  </section>;
}
