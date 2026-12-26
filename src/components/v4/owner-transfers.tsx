"use client";

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { makeT, type Locale } from "../../i18n";
import { panelClosed } from "./panel-closed";
import { reportRepliesCopy } from "../../i18n/owner-finance-replies";
import { ownerTransferCopy } from "../../i18n/owner-transfer";
import { OwnerTransfers, type TransferRecordDrawing, type TransfersDrawing } from "../owner-transfers";

const whole = (iso: string) => `${iso.slice(0, 4)}/${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;

/** 屋主轉帳紀錄 (hub wave5 `o-staff-transfer`): the form, then the records; 沖銷 opens its own panel. What is saved and tried again is OwnerTransfers'. */
export function OwnerTransfersV4(props: Omit<React.ComponentProps<typeof OwnerTransfers>, "draw">) {
  return <OwnerTransfers {...props} draw={drawing => <Drawing drawing={drawing} locale={props.locale === "zh-TW" ? "zh-TW" : "en"} />} />;
}
function Drawing({ drawing: d, locale }: { drawing: TransfersDrawing; locale: Locale }) {
  const t = ownerTransferCopy(locale), id = useId(), [undoing, setUndoing] = useState<string | null>(null), /* What was sent last, "record" or the number of the record to reverse: an error stands only where it belongs. */ [last, setLast] = useState(""), chosen = d.records.find(record => record.id === undoing && record.canReverse), locked = d.disabled || d.locked;
  // Nothing is being sent and still nothing may be: this browser can't keep an open request. That holds for the whole page, so it stands by the form too.
  const broken = d.disabled && !d.sending && Boolean(d.error);
  useEffect(() => { if (d.notice) setUndoing(null); }, [d.notice]);
  return <>
    <h1 className="b4-h1">{t.title}</h1><p>{t.intro}</p>
    <form className="b4-form b4-report-transfer" onSubmit={event => { setLast("record"); d.submit(event); }} data-testid="owner-transfer-form">
      <div className="b4-f"><label htmlFor={`${id}-owner`}>{t.owner}</label><select id={`${id}-owner`} className="b4-inp" value={d.choice} disabled={locked} required onChange={event => d.setChoice(event.target.value)}><option value="">{t.choose}</option>
        {d.lost ? <option value={d.choice}>{d.lost}</option> : null}{d.owners.map(owner => <option key={owner.key} value={owner.key}>{owner.label}</option>)}</select></div>
      <div className="b4-f"><label htmlFor={`${id}-date`}>{t.date}</label><input id={`${id}-date`} className="b4-inp" type="date" value={d.date} disabled={locked} required onChange={event => d.setDate(event.target.value)} /></div>
      <div className="b4-f"><label htmlFor={`${id}-amount`}>{t.amount}</label><input id={`${id}-amount`} className="b4-inp" inputMode="decimal" value={d.amount} disabled={locked} required aria-describedby={`${id}-hint`} onChange={event => d.setAmount(event.target.value)} /><p id={`${id}-hint`} className="b4-help">{t.amountHint}</p></div>
      <div className="b4-f"><label htmlFor={`${id}-reference`}>{t.reference}</label><input id={`${id}-reference`} className="b4-inp" maxLength={500} value={d.reference} disabled={locked} onChange={event => d.setReference(event.target.value)} /></div>
      {d.error && (last === "record" || broken) ? <p className="b4-err" role="alert">{d.error}</p> : null}
      <button type="submit" className="b4-btn pri wide" disabled={d.disabled} aria-busy={d.sending || undefined}>{d.sending && last === "record" ? t.loading : d.locked ? t.retryRecord : t.record}</button>
    </form>
    {d.notice ? <p role="status" className="b4-note">{d.notice}</p> : null}
    <section><h2 className="b4-h2">{t.history}</h2>{d.records.length ? <ul className="b4-list">{d.records.map(record => <Row key={record.id} record={record} locale={locale} disabled={d.disabled} undo={() => setUndoing(record.id)} />)}</ul> : <p>{t.none}</p>}</section>
    {chosen ? <Undo key={chosen.id} record={{ ...chosen, reverse: () => { setLast(chosen.id); chosen.reverse(); } }} error={last === chosen.id ? d.error : ""} disabled={d.disabled} sending={d.sending} close={() => setUndoing(null)} locale={locale} /> : null}
  </>;
}
function Row({ record, locale, disabled, undo }: { record: TransferRecordDrawing; locale: Locale; disabled: boolean; undo: () => void }) {
  const t = ownerTransferCopy(locale), colon = locale === "zh-TW" ? "：" : ": ";
  return <li data-testid="owner-transfer-record"><div><b>{record.owner}</b>{record.places ? <span className="b4-m">{record.places}</span> : null}
    <span className="b4-m">{record.reversal ? t.reverseDate : t.date}{colon}{whole(record.day)}</span>
    {record.reference ? <span className="b4-m">{t.referenceLabel}{colon}{record.reference}</span> : null}{record.reason ? <span className="b4-m">{t.reasonLabel}{colon}{record.reason}</span> : null}
    <span className="b4-m">{t.createdBy}{colon}{record.recorder}，{record.createdAt}</span>
    {record.reversal ? <span className="b4-st mute">{t.reversal}</span> : record.cancelled ? <span className="b4-st mute">{t.cancelled}</span> : null}
    {record.canReverse ? <button type="button" className="b4-lk" disabled={disabled} onClick={undo}>{record.retrying ? t.retryReversal : t.reverse}</button> : null}</div><b className="num">{record.amount}</b></li>;
}
function Undo({ record, error, disabled, sending, close, locale }: { record: TransferRecordDrawing; error: string; disabled: boolean; sending: boolean; close: () => void; locale: Locale }) {
  const t = ownerTransferCopy(locale), id = useId(), box = useRef<HTMLDialogElement>(null), locked = disabled || record.retrying, leave = () => { if (!sending) close(); };
  useLayoutEffect(() => { const dialog = box.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  return <dialog ref={box} className="b4-dlg" aria-labelledby={`${id}-title`} onCancel={event => { event.preventDefault(); leave(); }} onClose={() => panelClosed(box.current, sending, close)}><div className="b4-pn">
    <div className="hd"><h2 id={`${id}-title`} className="b4-h1">{t.reverse}</h2>
      <button type="button" className="b4-x" aria-label={makeT(locale)("i_close")} disabled={sending} onClick={leave}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
    <dl className="b4-facts"><div><dt>{t.owner}</dt><dd>{record.owner}</dd></div><div><dt>{t.date}</dt><dd>{whole(record.day)}</dd></div><div><dt>{t.amount}</dt><dd>{record.amount}</dd></div></dl>
    <p>{reportRepliesCopy(locale).transfersStaffNote}</p>
    <form className="b4-form" onSubmit={event => { event.preventDefault(); record.reverse(); }}>
      <div className="b4-f"><label htmlFor={`${id}-date`}>{t.reverseDate}</label><input id={`${id}-date`} className="b4-inp" type="date" required value={record.reverseDate} disabled={locked} onChange={event => record.setReverseDate(event.target.value)} /></div>
      <div className="b4-f"><label htmlFor={`${id}-reason`}>{t.reason}</label><textarea id={`${id}-reason`} className="b4-inp" rows={3} maxLength={500} required value={record.reverseReason} disabled={locked} onChange={event => record.setReverseReason(event.target.value)} /></div>
      {error ? <p className="b4-err" role="alert">{error}</p> : null}
      <div className="b4-acts"><button type="submit" className="b4-btn del wide" disabled={disabled} aria-busy={sending || undefined}>{sending ? t.loading : record.retrying ? t.retryReversal : t.reverse}</button>
        <button type="button" className="b4-lk" disabled={sending} onClick={leave}>{makeT(locale)("i_cancel")}</button></div>
    </form></div></dialog>;
}
