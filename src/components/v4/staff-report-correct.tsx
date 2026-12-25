"use client";

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { makeT, type Locale } from "../../i18n";
import { panelClosed } from "./panel-closed";
import { brandV4StaffReportsCopy } from "../../i18n/lanes/brand-v4-staff-reports";
import { ownerNetLedgerCopy } from "../../i18n/owner-net-ledger";
import { OwnerNetLedgerPanel, type VersionDrawing } from "../owner-net-ledger-panel";

/** 產生新版本 (hub wave5 `o-staff-correct`): the button opens the panel with the reason. What is sent, tried again and refused is OwnerNetLedgerPanel's.
 * `next`: the number of the version it creates; null when the report itself can't be read. */
export function StaffReportCorrectV4({ statementId, next, locale }: { statementId: string; next: number | null; locale: Locale }) {
  return <OwnerNetLedgerPanel view={{ statementId, canRecord: true, recoveryOnly: true }} locale={locale} negativeLabel="" draw={drawing => <Correct drawing={drawing} next={next} locale={locale} />} />;
}
function Correct({ drawing: d, next, locale }: { drawing: VersionDrawing; next: number | null; locale: Locale }) {
  const t = ownerNetLedgerCopy(locale), c = brandV4StaffReportsCopy(locale), id = useId(), box = useRef<HTMLDialogElement>(null), [open, setOpen] = useState(false);
  // 月結 and the preview link to `#correct`: they mean the form, so it is open on arrival. Once: a report that can be read again is a new page part,
  // and an address that still said so would open the empty form after a correction, as if nothing had been saved.
  // After the router's own effect: on a direct load it runs later than this one, and until then the router doesn't learn of a new address and would write the old one back.
  useEffect(() => {
    if (window.location.hash !== "#correct") return;
    setOpen(true);
    const later = setTimeout(() => window.history.replaceState(null, "", window.location.pathname + window.location.search));
    return () => clearTimeout(later);
  }, []);
  useEffect(() => { if (d.notice) setOpen(false); }, [d.notice]);
  useLayoutEffect(() => { const dialog = box.current; if (!dialog) return; if (open && !dialog.open) dialog.showModal(); else if (!open && dialog.open) dialog.close(); }, [open]);
  const close = () => { if (!d.sending) setOpen(false); };
  return <div className="b4-report-correct" id="correct">
    <button type="button" className="b4-btn" onClick={() => setOpen(true)} data-testid="report-correct-open">{t.record}</button>
    {d.notice ? <p role="status">{d.notice}</p> : null}
    <dialog ref={box} className="b4-dlg" aria-labelledby={`${id}-title`} onCancel={event => { event.preventDefault(); close(); }} onClose={() => panelClosed(box.current, open && d.sending, close)}><div className="b4-pn">
      <div className="hd"><h2 id={`${id}-title`} className="b4-h1">{c.correct}</h2>
        <button type="button" className="b4-x" aria-label={makeT(locale)("i_close")} disabled={d.sending} onClick={close}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
      <p>{c.says(next)}</p>
      <form className="b4-form" onSubmit={d.record} data-testid="report-correct-form">
        <div className="b4-f"><label htmlFor={`${id}-reason`}>{t.reason}</label><textarea id={`${id}-reason`} className="b4-inp" rows={3} required maxLength={500} value={d.reason} disabled={d.sending || d.retrying} aria-describedby={`${id}-hint`} onChange={event => d.setReason(event.target.value)} />
          <p id={`${id}-hint`} className="b4-help">{c.reasonHint}</p></div>
        {d.notes ? <div className="b4-note warn" role="alert" data-testid="version-too-much">{d.notes.map(note => <p key={note}>{note}</p>)}</div> : null}
        {d.error ? <p className="b4-err" role="alert">{d.error}</p> : null}
        <div className="b4-acts"><button type="submit" className="b4-btn pri wide" disabled={d.sending} aria-busy={d.sending || undefined}>{d.sending ? t.loading : d.retrying ? t.retry : t.record}</button>
          <button type="button" className="b4-lk" disabled={d.sending} onClick={close}>{makeT(locale)("i_cancel")}</button></div>
      </form></div></dialog>
  </div>;
}
