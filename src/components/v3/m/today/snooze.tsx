"use client";

import React, { createContext, useContext, useState } from "react";
import { useRouter } from "next/navigation";
import type { SnoozeCopy } from "../../../../i18n/lanes/brand-v3";
import type { SnoozeChoice } from "../../../../lib/b077-today-snooze";

/**
 * B-077 / MGT-142 今天「稍後再說」 client controls. The server renders every word (copy passed in), every label and every
 * choice; this file only posts { action, key, choice } to /api/today-snooze and refreshes the page.
 */
type OpenState = { open: boolean; setOpen: (open: boolean) => void };
const Open = createContext<OpenState | null>(null);
/** Mounted at one fixed place on 今天, so the 已收起 list stays open across router.refresh() and the drop to zero (AC4 G-EMPTY). */
export function SnoozeProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return <Open.Provider value={{ open, setOpen }}>{children}</Open.Provider>;
}

async function post(body: Record<string, string>): Promise<boolean> {
  try {
    const response = await fetch("/api/today-snooze", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** MGT-142-AC1/AC6/AC7, AC9 Q48: 「稍後再說」 → the choices and the explanation line; 「收起中…」 while saving. */
export function SnoozeControl({ rowKey, choices, copy }: { rowKey: string; choices: SnoozeChoice[]; copy: SnoozeCopy }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<SnoozeChoice | null>(null);
  const [failed, setFailed] = useState<SnoozeChoice | null>(null);
  const label: Record<SnoozeChoice, string> = { tomorrow: copy.tomorrow, monday: copy.monday, before_due: copy.beforeDue };
  async function choose(choice: SnoozeChoice) {
    if (pending) return;
    setPending(choice); setFailed(null);
    const ok = await post({ action: "save", key: rowKey, choice });
    setPending(null);
    if (!ok) { setFailed(choice); return; }
    setOpen(false);
    router.refresh();
  }
  return <div className="v3-today-snooze" data-snooze="" data-testid="today-snooze">
    <button type="button" className="v3-today-snooze-later" aria-expanded={open} disabled={!!pending}
      onClick={() => setOpen(!open)} data-testid="today-snooze-later">{copy.later}</button>
    {open && <div className="v3-today-snooze-choices" role="group" aria-busy={pending ? true : undefined} data-testid="today-snooze-choices">
      {choices.map(choice => <button key={choice} type="button" className="btn o" disabled={!!pending} data-choice={choice}
        onClick={() => choose(choice)}>{pending === choice ? copy.saving : label[choice]}</button>)}
      <p>{copy.explain}</p>
    </div>}
    {failed && <p role="alert" className="v3-today-snooze-failed" data-testid="today-snooze-failed">{copy.saveFailed}
      {" "}<button type="button" className="v3-today-snooze-retry" disabled={!!pending} onClick={() => choose(failed)}>{copy.retry}</button></p>}
  </div>;
}

export type SnoozedRow = { key: string; label: string; back: string };
/** MGT-142-AC4/AC7, AC9 Q47: 「已收起 {n} 件」 opening the list; 「沒有收起的事。」 once the last one is put back. */
export function SnoozedList({ rows, count, copy, failed = false }: { rows: SnoozedRow[]; count: string; copy: SnoozeCopy; failed?: boolean }) {
  const router = useRouter();
  const state = useContext(Open);
  const [local, setLocal] = useState(false);
  const open = state ? state.open : local, setOpen = state ? state.setOpen : setLocal;
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState(false);
  if (failed) return <p className="v3-today-snoozed" data-snooze="" data-testid="today-snoozed-failed">{copy.collapsedFailed}</p>;
  async function putBack(key: string) {
    if (pending) return;
    setPending(key); setError(false);
    const ok = await post({ action: "clear", key });
    setPending(null);
    if (!ok) { setError(true); return; }
    router.refresh();
  }
  if (!rows.length) return open ? <p className="v3-today-snoozed" data-snooze="" data-testid="today-snoozed-empty">{copy.empty}</p> : null;
  return <div className="v3-today-snoozed" data-snooze="" data-testid="today-snoozed">
    <button type="button" className="v3-today-snoozed-toggle" aria-expanded={open} onClick={() => setOpen(!open)}
      data-testid="today-snoozed-toggle">{count}</button>
    {open && <ul data-testid="today-snoozed-list">{rows.map(row => <li key={row.key} data-snoozed-key={row.key}>
      <span>{row.label}</span><span>{row.back}</span>
      <button type="button" className="v3-today-snooze-later" disabled={!!pending} onClick={() => putBack(row.key)}>{copy.putBack}</button>
    </li>)}</ul>}
    {error && <p role="alert" className="v3-today-snooze-failed">{copy.saveFailed}</p>}
  </div>;
}
