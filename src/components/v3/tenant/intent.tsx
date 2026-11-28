'use client';

import React, { useRef, useState } from 'react';
import { B089_COPY as c } from '../../../i18n/lanes/brand-v3-b089';
import { dictionary, type Locale } from '../../../i18n';
import { formatDate } from '../../../server/format';
import type { IntentChoice, IntentResult } from '../../../server/b089-tenant-intent';
import { asIntentView, intentFrame, makeIntentCommand, retainRequest, validMoveOutDate, type IntentCommand, type TenantIntentView } from './intent-model';

type Load = { state: 'ready'; view: TenantIntentView } | { state: 'error' | 'loading' | 'off' };
type Props = { initial: Load; leaseId: string; company: string; locale: Locale; home?: boolean };
const fill = (line: string, values: Record<string,string>) => line.replace(/\{([^}]+)\}/g, (match, key) => values[key] ?? match);
const endpoint = '/api/tenant-intent';
const monthDay = (d: string) => `${Number(d.slice(5,7))}/${Number(d.slice(8,10))}`;
export function intentDateRangeText(line: string, view: Pick<TenantIntentView, 'calendar' | 'endDate'>, locale: Locale) {
  return fill(line, {date:formatDate(view.endDate, locale, view.calendar, dictionary(locale))});
}
export function TenantIntentLoading() {
  return <div className="t-b089-loading" aria-busy="true" aria-label={c.loading}><div className="t-ls-skel t-ls-skel-lead" aria-hidden="true"/><div className="t-ls-skel t-ls-skel-card" aria-hidden="true"/></div>;
}
export function TenantIntentNoLease() { return <p data-testid="b089-nolease">{c.noLease}</p>; }
export function TenantIntent({ initial, leaseId, company, locale, home = false }: Props) {
  const [load, setLoad] = useState(initial);
  const [editing, setEditing] = useState(false);
  const [sheet, setSheet] = useState<'date' | 'withdraw' | null>(null);
  const [date, setDate] = useState('');
  const [error, setError] = useState<'date' | 'save' | 'stale' | null>(null);
  const [retryCommand, setRetryCommand] = useState<IntentCommand | null>(null);
  const pending = useRef<IntentCommand | null>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLElement | null>(null);

  async function reload(preserveStale = false) {
    setLoad({state:'loading'});
    try {
      const response = await fetch(endpoint + '?leaseId=' + encodeURIComponent(leaseId), {cache:'no-store'});
      if (response.status === 404) { setLoad({state:'off'}); return; }
      const result = await response.json() as IntentResult;
      const view = asIntentView(result);
      setLoad(view ? {state:'ready',view} : {state:'error'});
    } catch { setLoad({state:'error'}); }
    if (!preserveStale) setError(null);
  }
  function closeSheet() {
    dialog.current?.close();
    setSheet(null); setError(null);
    trigger.current?.focus();
  }
  function openSheet(next: 'date' | 'withdraw', event: React.MouseEvent<HTMLButtonElement>, initialDate = '') {
    trigger.current = event.currentTarget;
    setError(null); setDate(initialDate); setSheet(next);
  }
  // Callback ref opens the native modal only after the selected sheet mounts.
  function attachDialog(node: HTMLDialogElement | null) {
    dialog.current = node;
    if (node && !node.open) node.showModal();
  }
  async function submit(command: IntentCommand) {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null);
    const sent = pending.current ?? command;
    pending.current = sent;
    let reply: IntentResult | null = null;
    try {
      const response = await fetch(endpoint, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(sent)});
      // The gate's bare 404 is definitive; no mutation was admitted.
      if (response.status === 404) reply = {status:'not_found'};
      else if (response.status === 401 || response.status === 403) reply = {status:'forbidden'};
      else {
        const body = await response.json() as IntentResult;
        if (body && typeof body.status === 'string') reply = body;
      }
    } catch { /* Network or response loss: do not change the command or id. */ }
    if (retainRequest(reply)) {
      setRetryCommand(sent); setError('save');
    } else {
      pending.current = null;
      setRetryCommand(null);
      if (reply?.status === 'saved') {
        closeSheet(); setEditing(false); await reload();
      } else if (['stale','conflict','answered','locked','not_found','disabled','forbidden'].includes(reply?.status ?? '')) {
        closeSheet(); setEditing(false); setError('stale'); await reload(true);
      } else if (reply?.status === 'invalid_date') {
        setError('date'); field.current?.focus();
      } else {
        setError('save');
        // Keep the user's inputs; a subsequent retry creates a new request id.
        setRetryCommand(sent);
      }
    }
    setBusy(false); inFlight.current = false;
  }
  if (load.state === 'off') return null;
  if (load.state === 'loading') return <TenantIntentLoading/>;
  if (load.state === 'error') return <div className="t-b089-card" role="alert">{error === 'stale' && <p>{c.stale}</p>}<p>{c.readFailed}</p><button className="t-b089-outline" onClick={() => void reload()}>{c.retry}</button></div>;
  if (load.state !== 'ready') return null;
  const {view} = load;
  const frame = intentFrame(view, home);
  const format = (d: string) => formatDate(d, locale, view.calendar, dictionary(locale));
  const text = (line: string, d = view.endDate) => fill(line, {company, date:format(d)});
  const plannedOn = view.notice?.planned_on;
  const ask = frame === 'ask' || (editing && view.editable && !view.staffActed);
  const frozen = !!pending.current;
  const command = (action: IntentCommand['action'], choice?: IntentChoice, planned?: string) =>
    makeIntentCommand(view, leaseId, crypto.randomUUID(), action, choice, planned);
  const choose = (choice: IntentChoice, event: React.MouseEvent<HTMLButtonElement>) => {
    setRetryCommand(null);
    if (choice === 'decline') openSheet('date', event, editing && view.choice === 'decline' ? plannedOn ?? '' : '');
    else if (editing && choice === view.choice) {setEditing(false);setError(null);}
    else void submit(command(view.choice ? 'change' : 'answer', choice));
  };
  const savedText = (line: string, d = view.endDate) => fill(line, {company, date:monthDay(d)});
  const saved = view.choice === 'renew' ? savedText(c.renewed) : view.choice === 'undecided' ? savedText(c.uncertain) :
    plannedOn ? savedText(c.notice, plannedOn) : null;
  const co = view.answererName && view.recordedOn && view.choice && (view.choice !== 'decline' || plannedOn)
    ? fill(view.choice === 'renew' ? c.coRenew : view.choice === 'undecided' ? c.coUndecided : c.coNotice,
      { '名字':view.answererName, 'M/D':monthDay(view.recordedOn), date:plannedOn ? monthDay(plannedOn) : '', company }) : null;
  const retry = () => {
    if (!retryCommand) return;
    void submit(pending.current ?? command(retryCommand.action, retryCommand.form.choice, retryCommand.form.plannedOn));
  };
  const saveError = error === 'save' ? <div role="alert"><p>{c.saveFailed}</p>{retryCommand ? <button className="t-b089-outline" disabled={busy} onClick={retry}>{c.retry}</button> : null}</div> : null;
  if (frame === 'nolease') return <>{error === 'stale' && <p role="alert">{c.stale}</p>}<TenantIntentNoLease/></>;
  if (frame === 'none') return error === 'stale' ? <p role="alert">{c.stale}</p> : null;
  return <section className={'t-b089-card' + (home ? ' t-home-card' : '')} data-testid="b089-intent" data-frame={frame}>
    {error === 'stale' && <p role="alert">{c.stale}</p>}
    {!sheet && saveError}
    {ask ? <>
      <h2>{savedText(c.question)}</h2>
      <div className="t-b089-actions">
        <button className={home ? 't-b089-outline' : 't-b089-primary'} disabled={busy || frozen} onClick={e => choose('renew',e)}>{c.renew}</button>
        <button className="t-b089-outline" disabled={busy || frozen} onClick={e => choose('decline',e)}>{c.decline}</button>
        <button className="t-b089-text" disabled={busy || frozen} onClick={e => choose('undecided',e)}>{c.undecided}</button>
        {editing && <button className="t-b089-text" disabled={busy || frozen} onClick={() => {setEditing(false);setError(null);setRetryCommand(null);}}>{c.cancel}</button>}
      </div>
      {!home && <p className="t-b089-help">{text(c.helper)}</p>}
    </> : frame === 'cotenant' ? <>{co && <h2>{co}</h2>}{view.staffActed && <p>{text(c.locked)}</p>}</> : <>
      {saved && !(frame === 'locked' && view.choice === 'undecided') && <h2>{saved}</h2>}
      {frame === 'locked' ? <p>{text(c.locked)}</p> : view.editable && <div className="t-b089-actions">
        <button className="t-b089-text" disabled={busy || frozen} onClick={() => {setEditing(true);setRetryCommand(null);setError(null);}}>{c.modify}</button>
        {frame === 'notice' && view.notice?.source === 'tenant_app' && <button className="t-b089-text" disabled={busy || frozen} onClick={e => openSheet('withdraw',e)}>{c.withdraw}</button>}
      </div>}
    </>}
    {sheet && <dialog ref={attachDialog} className="t-b089-sheet" aria-labelledby="b089-sheet-title" onCancel={e => {e.preventDefault(); if (!busy && !frozen) closeSheet();}}>
      {saveError}
      <h2 id="b089-sheet-title">{sheet === 'date' ? c.date : c.withdrawTitle}</h2>
      {sheet === 'date' ? <>
        <input ref={field} type="date" aria-label={c.date} aria-describedby="b089-date-help" aria-invalid={error === 'date'} value={date} min={view.today} max={view.endDate}
          disabled={busy || frozen} onChange={e => {setDate(e.target.value);setError(null);setRetryCommand(null);}}/>
        <p id="b089-date-help" role={error === 'date' ? 'alert' : undefined}>{intentDateRangeText(error === 'date' ? c.dateError : c.dateHelp, view, locale)}</p>
      </> : <p>{text(c.withdrawHelp)}</p>}
      <div className="t-b089-actions">
        <button className="t-b089-primary" disabled={busy || frozen} onClick={() => {
          if (sheet === 'withdraw') void submit(command('withdraw'));
          else if (editing && view.choice === 'decline' && date === plannedOn) {closeSheet();setEditing(false);setRetryCommand(null);}
          else if (!validMoveOutDate(date, view)) {setError('date');field.current?.focus();}
          else void submit(command(view.choice ? 'change' : 'file','decline',date));
        }}>{sheet === 'date' ? c.send : c.confirmWithdraw}</button>
        <button className="t-b089-text" disabled={busy || frozen} onClick={closeSheet}>{c.cancel}</button>
      </div>
    </dialog>}
  </section>;
}
