'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { readHandoverScheduleAction, saveHandoverScheduleAction } from '../../../server/r34-handover-schedule-actions';
import type { HandoverScheduleInput } from '../../../server/r34-handover-schedule';
import type { Session } from '../../../server/types';
import { scheduleDate, scheduleDraft, scheduleState, definitiveScheduleReply, scheduleNotFound, type ScheduleState } from '../../../lib/handover-schedule-ui';
import { HANDOVER_SCHEDULE_COPY as COPY, SCHEDULE_UI_COPY as UI } from '../../../i18n/lanes/brand-v3-handover-schedule';
import { R3MO_COPY as SHARED } from '../../../i18n/lanes/brand-v3-r3mo';

/** MGT-131-AC9: local sheet edits never publish handover evidence or send notifications. */
export function HandoverScheduleEditor({ leaseId, initial, locale, calendar }: {
  leaseId: string; initial: ScheduleState; locale: Session['locale']; calendar: Session['calendar'];
}) {
  const [state, setState] = useState(initial);
  const [draft, setDraft] = useState(scheduleDraft(initial.state === 'ready' ? initial.view.current : null));
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false);
  const [stale, setStale] = useState(false), [message, setMessage] = useState(''), [fieldError, setFieldError] = useState('');
  const [toast, setToast] = useState(false), [freshReadNeeded, setFreshReadNeeded] = useState(false);
  const pending = useRef<HandoverScheduleInput | null>(null), inFlight = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null), date = useRef<HTMLInputElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const label = useId(), dateError = useId();
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else if (dialog.current?.open) { dialog.current.close(); trigger.current?.focus(); }
  }, [open]);
  useEffect(() => { if (open && !busy) date.current?.focus(); }, [open, busy]);
  async function reload(keepDraft: boolean) {
    if (inFlight.current || pending.current) return;
    inFlight.current = true; setBusy(true);
    try {
      const next = scheduleState(await readHandoverScheduleAction({ leaseId }));
      if (next.state === 'ready') {
        setState(next); setStale(false); setMessage(''); setFreshReadNeeded(false);
        if (!keepDraft) setDraft(scheduleDraft(next.view.current));
      } else {
        if (!open) setState(next);
        setMessage(next.state === 'denied' ? SHARED.noPermission : SHARED.readFailed);
      }
    } catch { setMessage(SHARED.readFailed); }
    finally { inFlight.current = false; setBusy(false); }
  }
  function show() {
    if (!pending.current) {
      setDraft(scheduleDraft(state.state === 'ready' ? state.view.current : null)); setFieldError(''); setMessage(''); setStale(false);
    }
    setToast(false); setOpen(true);
    if (!pending.current) { setFreshReadNeeded(true); void reload(false); }
  }
  function close() { if (!inFlight.current) setOpen(false); }
  async function save() {
    if (inFlight.current || stale || freshReadNeeded || state.state !== 'ready' || !state.view.canWrite) return;
    if (!pending.current) {
      if (!draft.date) { setFieldError(COPY.date_required); date.current?.focus(); return; }
      if ([...draft.note.replace(/^[\p{White_Space}\uFEFF]+|[\p{White_Space}\uFEFF]+$/gu, '')].length > 2000) { setMessage(COPY.noteTooLong); return; }
      pending.current = { leaseId, requestId: crypto.randomUUID(), expectedRevision: state.view.expectedRevision,
        contextFingerprint: state.view.contextFingerprint, intentRevision: state.view.intentRevision,
        noticeRevision: state.view.noticeRevision, ...draft };
    }
    inFlight.current = true; setBusy(true); setMessage(''); setFieldError('');
    const request = pending.current;
    try {
      const result = await saveHandoverScheduleAction(request);
      if (!definitiveScheduleReply(result)) { setUncertain(true); setMessage(SHARED.saveFailed); return; }
      // Every definitive reply clears the id. Only an unknown outcome retains the exact payload.
      pending.current = null; setUncertain(false);
      if (result.status === 'saved' || result.status === 'unchanged') {
        setState({ state: 'ready', view: { ...state.view, expectedRevision: Number(result.revision),
          current: { scheduled_on: request.date, scheduled_time: request.time || null, note: request.note ?? '' } } });
        setFreshReadNeeded(true); setOpen(false); setToast(true);
      } else if (result.status === 'stale' || result.status === 'conflict') {
        setStale(true); setMessage(result.message ?? COPY.staleGeneric);
      } else if (result.status === 'invalid') {
        if (result.key === 'date_required' || result.key === 'date_invalid') { setFieldError(COPY[result.key]); date.current?.focus(); }
        else setMessage(result.key === 'noteTooLong' ? COPY.noteTooLong : SHARED.saveFailed);
      } else if (result.status === 'denied') {
        setState({ state: 'denied' }); setMessage(SHARED.noPermission);
      } else { setStale(true); setMessage(SHARED.saveFailed); }
    } catch (error) {
      if (scheduleNotFound(error)) { pending.current = null; setUncertain(false); setStale(true); }
      else setUncertain(true);
      setMessage(SHARED.saveFailed);
    } finally { inFlight.current = false; setBusy(false); }
  }
  if (state.state === 'off') return null;
  const writable = state.state === 'ready' && state.view.canWrite;
  return <div className="r34-schedule" data-r34-schedule="">
    {state.state === 'loading' && <div className="r34-skeleton" aria-busy="true" />}
    {state.state === 'denied' && <p role="alert">{SHARED.noPermission}</p>}
    {state.state === 'error' && <p role="alert">{SHARED.readFailed} <button type="button" className="r34-text" disabled={busy} onClick={() => void reload(false)}>{SHARED.retry}</button></p>}
    {state.state === 'ready' && <div className="r34-line">
      {state.view.current && <span>{UI.scheduled}{scheduleDate(state.view.current, locale, calendar)}</span>}
      {writable && <button ref={trigger} type="button" className="r34-text" onClick={show}>{state.view.current ? UI.edit : UI.schedule}</button>}
    </div>}
    {toast && <p role="status" className="r34-toast">{COPY.handoverScheduled}</p>}
    {(writable || open) && <dialog ref={dialog} className="r34-sheet" aria-labelledby={label} onCancel={event => { event.preventDefault(); close(); }}>
      <h2 id={label}>{UI.schedule}</h2>
      {busy && freshReadNeeded && <div className="r34-skeleton" aria-busy="true" />}
      <form noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>{UI.date} <span className="r34-required">{SHARED.required}</span>
          <input ref={date} type="date" required value={draft.date} disabled={busy || uncertain || !writable} aria-invalid={!!fieldError} aria-describedby={fieldError ? dateError : undefined} onChange={event => { setDraft({ ...draft, date: event.target.value }); setFieldError(''); }} />
        </label>
        {fieldError && <p id={dateError} className="r34-error" role="alert">{fieldError}</p>}
        <label>{UI.time}<input type="time" value={draft.time} disabled={busy || uncertain || !writable} onChange={event => setDraft({ ...draft, time: event.target.value })} /></label>
        <label>{UI.note}<textarea value={draft.note} disabled={busy || uncertain || !writable} onChange={event => setDraft({ ...draft, note: event.target.value })} /></label>
        {message && <p role="alert" className="r34-error">{message}</p>}
        {(stale || freshReadNeeded) && <button type="button" className="r34-text" disabled={busy} onClick={() => void reload(true)}>{SHARED.latest}</button>}
        <div className="r34-actions"><button type="button" className="r34-text" disabled={busy} onClick={close}>{UI.cancel}</button>
          {writable && <button className="btn" type="submit" disabled={busy || stale || freshReadNeeded}>{busy ? SHARED.saving : uncertain || (message && !stale) ? SHARED.retry : UI.save}</button>}
        </div>
      </form>
    </dialog>}
  </div>;
}
