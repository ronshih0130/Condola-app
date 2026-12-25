"use client";

import React, { useLayoutEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import { mgt202 as copy } from "@/i18n/lanes/brand-v3-mgt202";
import { latestDay, type MoveOutFacts } from "@/lib/move-out-date";
import { MoveOutForm, type MoveOutDrawing } from "../v3/m/leases/move-out-form";
import { panelClosed } from "./panel-closed";

const t = makeT("zh-TW");
/** Its sentences carry dates as 2027-03-14; 4.0 writes 2027/3/14. */
const slashes = (text: string) => text.replace(/(\d{4})-(\d{2})-(\d{2})/g, (_, y, m, d) => `${y}/${Number(m)}/${Number(d)}`);

/** Why the day can't change any more, above the terms (hub wave6 `x-day-locked`). */
export function MoveOutBlockedV4({ blocked }: { blocked: NonNullable<MoveOutFacts["blocked"]> }) {
  return <p className="b4-note" data-testid="mgt202-blocked">{blocked.by === "settlement" ? copy.settlement
    : <>{copy.renewal} <Link className="b4-lk" href={`/m/leases/${encodeURIComponent(blocked.leaseId)}`}>{copy.viewRenewal}</Link></>}</p>;
}

/** 登記搬離日 as a panel over the lease (hub wave6 `x-day*`). State, checks and sending are MoveOutForm's (MGT-202). */
export function MoveOutDayV4(props: Omit<React.ComponentProps<typeof MoveOutForm>, "draw">) {
  return <MoveOutForm {...props} draw={view => <Panel view={view} />} />;
}

function Panel({ view }: { view: MoveOutDrawing }) {
  const { page, facts, removing, correcting, busy, refusal, problem, lines } = view, router = useRouter();
  const box = useRef<HTMLDialogElement>(null), title = useRef<HTMLHeadingElement>(null), was = useRef(false);
  const leave = () => router.push(page, { scroll: false });
  useLayoutEffect(() => {
    const dialog = box.current;
    if (!dialog || dialog.matches(":modal")) return;
    // The server sends it open; as a modal it holds the keyboard and Esc.
    dialog.removeAttribute("open"); dialog.showModal();
    return () => dialog.close();
  }, []);
  useLayoutEffect(() => { if (removing !== was.current) { was.current = removing; title.current?.focus(); } }, [removing]);
  // The next lease is what is wrong with the day, so it is said under the day.
  const under = removing ? "" : problem || (refusal?.link ? refusal.text : ""), blocked = facts.blocked, next = !blocked && !problem ? refusal?.link : undefined;
  const stayed = correcting && !removing && !facts.ended;
  const [ask, after] = facts.planned !== null && facts.tenantNotice ? [copy.removeAsk, copy.removeAskNotice(facts.planned).slice(copy.removeAsk.length)] : [copy.removeAsk, facts.planned === null ? copy.removeAfter : ""];
  return <dialog ref={box} open className="b4-dlg" aria-labelledby="mgt202-title" onCancel={event => { event.preventDefault(); if (!busy) leave(); }} onClose={() => panelClosed(box.current, busy, leave)}>
    <form noValidate method="post" className="b4-pn b4-move-out" data-testid="mgt202-form" aria-busy={busy} onSubmit={view.submit}>
      <div className="hd"><h2 id="mgt202-title" className="b4-h1" ref={title} tabIndex={-1}>{removing ? ask : correcting ? `${copy.correct}${copy.label}` : copy.record}</h2>
        {removing ? null : <button className="b4-x" type="button" disabled={busy} onClick={leave} aria-label={t("i_close")}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button>}</div>
      {blocked || (refusal && !(refusal.link && !removing)) ? <div className="b4-note danger" role="alert" ref={view.alert}>{blocked ? blocked.by === "settlement" ? copy.settlement
          : <>{copy.renewal} <Link className="b4-lk" href={`/m/leases/${encodeURIComponent(blocked.leaseId)}`}>{copy.viewRenewal}</Link></>
        : slashes(refusal!.text)}</div> : null}
      {removing ? after ? <p>{slashes(after)}</p> : null : <>
        <p className="b4-m">{copy.intro}</p>
        {facts.planned !== null && !correcting ? <p data-testid="mgt202-notice">{slashes(copy.notice(facts.planned))}</p> : null}
        <div><label className="b4-f">{copy.label}<input ref={view.date} className="b4-inp" type="date" min={facts.startDate} max={latestDay(facts)} value={view.day} disabled={busy}
            aria-invalid={under ? true : undefined} aria-describedby={under ? "mgt202-day-error" : undefined} onChange={event => view.setDay(event.target.value)} /></label>
          {under ? <div className="b4-err" role="alert" id="mgt202-day-error" ref={problem ? undefined : view.alert}>{slashes(under)}</div> : null}</div></>}
      <div aria-live="polite" data-testid="mgt202-effects">{lines.length && (removing || !next) ? removing ? lines.map(line => <p key={line}>{slashes(line)}</p>) : <ul className="b4-list">{lines.map(line => <li key={line}><span>{slashes(line)}</span></li>)}</ul> : null}</div>
      <label className="b4-f">{correcting ? copy.reason : copy.note}<textarea className="b4-inp" rows={3} maxLength={2000} required={correcting} value={view.reason} disabled={busy} onChange={event => view.setReason(event.target.value)} /></label>
      <div className="b4-acts"><button className={removing ? "b4-btn del wide" : "b4-btn pri wide"} type="submit" disabled={busy || !view.ready}>{removing ? copy.remove : copy.save}</button>
        <button className="b4-lk" type="button" disabled={busy} onClick={() => removing ? view.remove(false) : leave()}>{t("i_cancel")}</button></div>
      {next || stayed ? <div className="b4-row b4-move-lks">{next ? <Link className="b4-lk" href={next.href}>{next.text}</Link> : null}
        {stayed ? <button className="b4-lk" type="button" disabled={busy} onClick={() => view.remove(true)}>{copy.stayed}</button> : null}</div> : null}
    </form>
  </dialog>;
}
