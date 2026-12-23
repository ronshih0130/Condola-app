"use client";

import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/link";
import type { SnoozeCopy } from "@/i18n/lanes/brand-v3";
import type { SnoozeChoice } from "@/lib/b077-today-snooze";
import type { TodayLine } from "./today-rules";

/** As drawn: the first three of each group, then the rest on request. */
const SHOWN = 3;

function Row({ line, solid, panel, onOpen }: { line: TodayLine; solid: boolean; panel: boolean; onOpen: (line: TodayLine) => void }) {
  // The whole row opens the panel; without scripts, in a new tab or with nothing to show first it is a plain link to the same place.
  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (!panel || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return;
    event.preventDefault();
    onOpen(line);
  }
  return <li data-turn-kind={line.kind}>
    <Link className="b4-today-row" href={line.href} onClick={open} aria-haspopup={panel ? "dialog" : undefined}><b>{line.title}</b>
      {line.detail || line.late ? <><br /><span className="b4-m">{line.detail}{line.late ? <>{line.detail ? line.comma : null}<span className="b4-st danger">{line.late}</span></> : null}</span></> : null}</Link>
    {line.action ? <Link className={solid ? "b4-btn pri" : "b4-btn"} href={line.href} aria-label={`${line.action} ${line.title}`}>{line.action}</Link> : null}
  </li>;
}

/** 「稍後再說」 (B-077): the same endpoint and rules as the 3.0 row control, now inside the panel. */
function Snooze({ line, copy, onSaved }: { line: TodayLine; copy: SnoozeCopy; onSaved: () => void }) {
  const [pending, setPending] = useState<SnoozeChoice | null>(null), [failed, setFailed] = useState(false);
  const label: Record<SnoozeChoice, string> = { tomorrow: copy.tomorrow, monday: copy.monday, before_due: copy.beforeDue };
  async function choose(choice: SnoozeChoice) {
    if (pending) return;
    setPending(choice); setFailed(false);
    const ok = await fetch("/api/today-snooze", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "save", key: line.key, choice }) }).then(response => response.ok, () => false);
    setPending(null);
    if (ok) onSaved(); else setFailed(true);
  }
  return <section data-testid="b4-today-snooze"><h3 className="b4-h2">{copy.later}</h3>
    <p className="b4-m b4-t">{copy.explain}</p>
    <div className="b4-row" aria-busy={pending ? true : undefined}>{line.snooze!.map(choice => <button key={choice} type="button" className="b4-btn" disabled={!!pending} onClick={() => choose(choice)}>{pending === choice ? copy.saving : label[choice]}</button>)}</div>
    {failed ? <p className="b4-err" role="alert">{copy.saveFailed}</p> : null}
  </section>;
}

function Panel({ line, close, snooze, onClose }: { line: TodayLine; close: string; snooze: SnoozeCopy | null; onClose: () => void }) {
  const box = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null), router = useRouter();
  useLayoutEffect(() => {
    const dialog = box.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    heading.current?.focus();
    return () => dialog.close();
  }, []);
  return <dialog ref={box} className="b4-dlg" aria-labelledby="b4-today-title" data-testid="b4-today-panel"
    onClose={() => { if (!box.current?.open) onClose(); }} onClick={event => { if (event.target === box.current) box.current.close(); }}>
    <div className="b4-pn">
      <div className="hd"><h2 id="b4-today-title" className="b4-h1" ref={heading} tabIndex={-1}>{line.heading || line.title}</h2>
        <button type="button" className="b4-x" aria-label={close} onClick={() => box.current?.close()}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
      {line.late ? <p className="b4-say b4-st danger">{line.late}</p> : null}
      {line.facts ? <dl className="b4-facts">{line.facts.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl> : <p>{line.detail}</p>}
      {line.action ? <Link className="b4-btn pri wide" href={line.href}>{line.action}</Link> : null}
      {snooze && line.snooze?.length ? <Snooze line={line} copy={snooze} onSaved={() => { box.current?.close(); router.refresh(); }} /> : null}
    </div>
  </dialog>;
}

/** One of the four groups. `first`: it holds the page's one solid button, on its first row. */
export function TodayGroupV4({ id, title, rows, first, more, close, snooze, children }: {
  id: string; title: string; rows: TodayLine[]; first: boolean; more: string; close: string; snooze: SnoozeCopy | null; children?: ReactNode;
}) {
  const [all, setAll] = useState(false), [open, setOpen] = useState<TodayLine | null>(null), list = useRef<HTMLUListElement>(null);
  useEffect(() => { if (all) list.current?.children[SHOWN]?.querySelector<HTMLElement>("a")?.focus(); }, [all]);
  return <section data-testid={`b4-today-${id}`} aria-labelledby={`b4-today-${id}`}>
    <h2 className="b4-h2" id={`b4-today-${id}`}>{title}</h2>
    {rows.length ? <ul className="b4-list" ref={list}>{(all ? rows : rows.slice(0, SHOWN)).map((line, index) => <Row key={line.key} line={line} solid={first && !index} panel={!!line.facts || !!(snooze && line.snooze?.length)} onOpen={setOpen} />)}</ul> : null}
    {!all && rows.length > SHOWN ? <button type="button" className="b4-lk b4-more" onClick={() => setAll(true)}>{more}</button> : null}
    {children}
    {open ? <Panel key={open.key} line={open} close={close} snooze={snooze} onClose={() => setOpen(null)} /> : null}
  </section>;
}
