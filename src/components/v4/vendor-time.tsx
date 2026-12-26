"use client";

import React, { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { vendorVisitCopy as copy } from "../../i18n/lanes/brand-v3-vendor-visit";
import { brandV4VendorCopy } from "../../i18n/lanes/brand-v4-vendor";
import { visitDisplay, visitSelection } from "../../lib/b095-visit-time";
import { CallTenant } from "../v3/vendor/vendor-done";
import { panelClosed } from "./panel-closed";
import { PhoneAgreementDialog } from "../v3/vendor/vendor-visit-phone";
import { VendorVisitTimeForm, type VisitTimeDrawing } from "../v3/vendor/vendor-visit-time";

type Props = Omit<React.ComponentProps<typeof VendorVisitTimeForm>, "draw" | "recordedBy"> & {
  /** Whose times these are, as the heading says it. */ title: string; noPhone: boolean };
const dayText = (day: { day: string; weekday: number }) => `${Number(day.day.slice(5, 7))}/${Number(day.day.slice(8, 10))}（${copy.weekday[day.weekday]}）`;

/** Brand 4.0 約時間 (hub wave5 `v-time`, `v-other`, `v-phone`, `v-nophone`): one row a day, one press picks day and time; any other time
 * stands in a panel. The form, its checks and what is sent are VendorVisitTimeForm's. */
export function VendorTimeV4({ title, noPhone, ...props }: Props) {
  return <><h1 className="b4-h1">{title}</h1>
    <VendorVisitTimeForm {...props} draw={view => <TimeTable view={view} {...props} noPhone={noPhone} />} /></>;
}

/** 記下電話約好的時間 (`v-phone`): PhoneAgreementDialog's own form, in the same panel as 其他時間. */
function PhonePanel({ title, cancel, busy, close, children }: { title: string; cancel: () => void; busy: boolean; close: string; children: ReactNode }) {
  const box = useRef<HTMLDialogElement>(null), id = useId();
  useLayoutEffect(() => { const dialog = box.current; if (dialog && !dialog.open) dialog.showModal(); return () => dialog?.close(); }, []);
  return <dialog ref={box} className="b4-dlg b4-vendor-phone" aria-labelledby={id} data-testid="b095-phone-dialog" onCancel={event => { event.preventDefault(); cancel(); }} onClose={() => panelClosed(box.current, busy, cancel)}><div className="b4-pn">
    <div className="hd"><h2 id={id} className="b4-h1">{title}</h2>
      <button type="button" className="b4-x" aria-label={close} disabled={busy} onClick={cancel}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
    {children}</div></dialog>;
}
const phonePanel = (locale: NonNullable<Props["locale"]>): NonNullable<React.ComponentProps<typeof PhoneAgreementDialog>["frame"]> => function PhoneFrame(form, panel) { return <PhonePanel {...panel} close={brandV4VendorCopy(locale).close}>{form}</PhonePanel>; };

function TimeTable({ view, token, visit, nowIso, phone, noPhone, locale = "zh-TW" }: Omit<Props, "title"> & { view: VisitTimeDrawing }) {
  const box = useRef<HTMLDialogElement>(null), opener = useRef<HTMLButtonElement>(null), id = useId(), c = brandV4VendorCopy(locale);
  const picked = Boolean(view.day && view.time);
  const shut = () => { if (view.busy || view.locked) return; box.current?.close(); view.clear(); opener.current?.focus(); };
  const alert = picked && !view.locked && (!view.available || view.failed) ? copy.invalid : view.failed && view.locked ? copy.unavailable : null;
  const said = alert ? <p className="b4-err" role="alert" data-testid={view.locked ? "b095-visit-save-failed" : undefined}>{alert}</p> : null;
  const good = view.available && view.inside && view.autoAgree ? <p>{copy.inside}</p> : null;
  const send = <button className="b4-btn pri wide" type="submit" disabled={!view.valid || view.blocked && !view.locked || view.busy} aria-busy={view.busy}>{view.failed && view.locked ? copy.retry : copy.submit}</button>;
  const form = (children: ReactNode) => <form className="b4-form" onSubmit={event => { event.preventDefault(); view.submit(); }}>{children}</form>;
  const rows = view.days.filter(day => day.times.length);
  return <div className="b4-vendor-time" data-testid="b095-visit-picker">
    {form(<>
      <div>{rows.length ? <ul className="b4-times">{rows.map(day => <li key={day.day}><span>{dayText(day)}</span><div>{day.times.map(time => <button key={time} type="button" disabled={view.blocked}
        aria-label={`${dayText(day)} ${time}`} aria-pressed={!view.other && view.day === day.day && view.time === time} onClick={() => view.pick(day.day, time)}>{time}</button>)}</div></li>)}</ul> : null}
        <button ref={opener} type="button" className="b4-lk" aria-haspopup="dialog" disabled={view.blocked} onClick={() => { view.pickOther("", ""); box.current?.showModal(); }}>{copy.other}</button></div>
      {view.other ? null : <>{good}{said}</>}
      <div className="b4-acts">{view.other ? <button className="b4-btn pri wide" type="submit" disabled>{copy.submit}</button> : send}</div>
    </>)}
    {phone ? <CallTenant locale={locale} phone={phone} /> : noPhone ? <p>{c.noPhone}</p> : null}
    <PhoneAgreementDialog scope={{ type: "vendor", token, reopenId: visit.reopenId }} timezone={visit.timezone} slots={visit.slots} nowIso={nowIso}
      prefill={picked ? { day: view.day, time: view.time } : null} disabled={view.busy || view.locked} onOpenChange={view.setPhoneOpened} frame={phonePanel(locale)} />
    <dialog ref={box} className="b4-dlg" aria-labelledby={id} onCancel={event => { event.preventDefault(); shut(); }} onClose={() => panelClosed(box.current, view.busy || view.locked, view.other ? view.clear : undefined)}>
      <div className="b4-pn"><div className="hd"><h2 id={id} className="b4-h1">{copy.other}</h2>
        <button type="button" className="b4-x" aria-label={c.close} disabled={view.busy || view.locked} onClick={shut}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
        {view.other ? form(<>
          <fieldset className="b4-pick" disabled={view.blocked}><legend>{copy.day}</legend><div>{view.days.map(day => <label key={day.day}><input type="radio" name={`${id}-day`} checked={view.day === day.day}
            onChange={() => view.pickOther(day.day, view.time)} /><span>{dayText(day)}</span></label>)}</div></fieldset>
          <label className="b4-f">{copy.time}<input className="b4-inp" type="time" value={view.time} disabled={view.blocked} onChange={event => view.pickOther(view.day, event.target.value)} /></label>
          {view.available && !view.inside ? <><p className="b4-note warn">{copy.outside}</p>
            <label className="b4-f">{copy.reason}<textarea className="b4-inp" rows={3} value={view.reason} disabled={view.blocked} onChange={event => view.setReason(event.target.value)} /><span className="b4-help">{copy.reasonHelp}</span></label></> : null}
          {good}{said}
          <div className="b4-acts">{send}<button type="button" className="b4-lk" disabled={view.busy || view.locked} onClick={shut}>{copy.cancel}</button></div>
        </>) : null}
      </div>
    </dialog>
  </div>;
}

/** The vendor has sent a time and waits: only what was agreed by phone can still be written down. */
export function VendorPhoneTimeV4({ token, visit, nowIso, phone, locale = "zh-TW" }: Omit<Props, "title" | "noPhone" | "autoAgree">) {
  const when = visitDisplay(visit.start, visit.timezone);
  return <><h1 className="b4-h1">{copy.title}</h1>{when ? <p className="b4-say" role="status" data-testid="vendor-time-sent">{copy.waiting.replace("{when}", when)}</p> : null}<div className="b4-vendor-time">{phone ? <CallTenant locale={locale} phone={phone} /> : null}
    <PhoneAgreementDialog scope={{ type: "vendor", token, reopenId: visit.reopenId }} timezone={visit.timezone} slots={visit.slots} nowIso={nowIso} prefill={visitSelection(visit.start, visit.timezone)} frame={phonePanel(locale)} /></div></>;
}
