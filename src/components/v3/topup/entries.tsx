"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { Locale } from "../../../i18n";
import { brandV3TopupCopy } from "../../../i18n/lanes/brand-v3-topup";
import { refundedBeyond, TOPUP_NOTE_MAX, topupDay, topupMoney } from "../../../lib/deposit-topup";
import { voidDepositTopupAction } from "../../../server/mf3-deposit-topup-actions";
import type { TopupEntry, TopupView, VoidTopupInput, VoidTopupResult } from "../../../server/mf3-deposit-topup";
import { trapTab } from "./topup-sheet";

const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

type QuestionProps = {
  view: TopupView; entry: TopupEntry; locale: Locale; reason: string; problem: "missing" | "failed" | null; saving: boolean; titleId: string;
  onReason?: (value: string) => void; onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void; onClose?: () => void;
  firstRef?: React.Ref<HTMLInputElement>; sheetRef?: React.Ref<HTMLDivElement>; onKeyDown?: (event: React.KeyboardEvent<HTMLDivElement>) => void;
};
/** MGT-236-AC14: what happens to this entry, for the tenant and in the owner's report, before anything is stored. */
export function VoidQuestion({ view, entry, locale, reason, problem, saving, titleId, onReason, onSubmit, onClose, firstRef, sheetRef, onKeyDown }: QuestionProps) {
  const c = brandV3TopupCopy(locale), money = (minor: string) => topupMoney(minor, view.currency, view.minorUnit), beyond = refundedBeyond(view, entry.amountMinor);
  return <div ref={sheetRef} className="v3-topup-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="topup-void-sheet"
    onKeyDown={event => { if (event.key === "Escape") onClose?.(); else onKeyDown?.(event); }}>
    <span className="v3-topup-grab" aria-hidden="true" />
    <h2 id={titleId}>{c.voidAsk}</h2>
    <p className="num"><b>{fill(c.voidWhich, { date: topupDay(entry.receivedOn), amount: money(entry.amountMinor) })}</b></p>
    <p>{c.voidEffect}</p>
    {entry.counted ? <p data-testid="topup-void-counted">{c.voidCounted}</p> : null}
    {beyond !== "0" ? <p className="v3-topup-warn" data-testid="topup-void-refunded">{fill(c.voidRefunded, { amount: money(beyond) })}</p> : null}
    <form noValidate onSubmit={onSubmit}>
      <label className="v3-topup-field"><span>{c.voidReason}</span>
        <input ref={firstRef} name="reason" type="text" required maxLength={TOPUP_NOTE_MAX} value={reason} readOnly={saving} aria-invalid={problem === "missing"}
          aria-describedby={problem === "missing" ? `${titleId}-problem` : undefined} onChange={event => onReason?.(event.target.value)} data-testid="topup-void-reason" /></label>
      <p className="v3-topup-fail" role="alert" id={`${titleId}-problem`} data-testid="topup-void-problem">{problem === "missing" ? c.voidReasonMissing : problem === "failed" ? c.saveFailed : null}</p>
      <button type="submit" className="btn pri block" disabled={saving} aria-busy={saving} data-testid="topup-void-confirm">{c.voidIt}</button>
      <button type="button" className="btn txt block" disabled={saving} onClick={onClose}>{c.cancel}</button>
    </form>
  </div>;
}

/** What a page of another look draws: the same question, request id and save. */
export type VoidDrawing = Pick<QuestionProps, "reason" | "problem" | "saving"> & { entry: TopupEntry | null; done: boolean; start: (entry: TopupEntry, button: HTMLButtonElement) => void; close: () => void;
  setReason: (value: string) => void; save: (event: React.FormEvent<HTMLFormElement>) => void; first: React.Ref<HTMLInputElement>; message: React.Ref<HTMLDivElement> };

/** 收到的補款 for staff. A voided entry stays, crossed out, with who voided it, when and why. */
export function TopupEntries({ view, locale, submit = voidDepositTopupAction, draw, onSaved }: { view: TopupView; locale: Locale; submit?: (input: VoidTopupInput) => Promise<VoidTopupResult>;
  draw?: (drawing: VoidDrawing) => React.ReactNode; onSaved?: () => void }) {
  const c = brandV3TopupCopy(locale), router = useRouter(), titleId = useId();
  const [open, setOpen] = useState<{ entry: TopupEntry; requestId: string } | null>(null), [reason, setReason] = useState(""), [problem, setProblem] = useState<QuestionProps["problem"]>(null);
  const [saving, setSaving] = useState(false), [done, setDone] = useState(false);
  const busy = useRef(false), first = useRef<HTMLInputElement>(null), sheet = useRef<HTMLDivElement>(null), opener = useRef<HTMLButtonElement | null>(null), message = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) first.current?.focus(); }, [open]);
  function start(entry: TopupEntry, button: HTMLButtonElement) {
    opener.current = button; setDone(false); setReason(""); setProblem(null); setOpen({ entry, requestId: globalThis.crypto.randomUUID() });
  }
  function close() { if (busy.current) return; setOpen(null); opener.current?.focus(); }
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || !open) return;
    if (!reason.trim()) { setProblem("missing"); first.current?.focus(); return; }
    busy.current = true; setSaving(true); setProblem(null);
    // The same request id until this question closes: a retry after a lost reply voids nothing twice.
    const result = await submit({ leaseId: view.leaseId, settlementId: view.settlementId, topupId: open.entry.id, requestId: open.requestId, reason: reason.trim() }).catch(() => null);
    busy.current = false; setSaving(false);
    // conflict: somebody voided it in the meantime. The page read again shows by whom and why.
    if (!result || !result.ok && result.reason !== "conflict") { setProblem("failed"); return; }
    setOpen(null); setDone(result.ok); message.current?.focus(); router.refresh(); onSaved?.();
  }
  if (draw) return draw({ entry: open?.entry ?? null, reason, problem, saving, done, start, close, setReason: value => { setReason(value); setProblem(null); }, save: event => void save(event), first, message });
  return <>
    <ul className="v3-topup-entries" data-testid="topup-entries">{view.entries.map(entry => {
      const amount = topupMoney(entry.amountMinor, view.currency, view.minorUnit), mark = typeof entry.voided === "object" ? entry.voided : null;
      return <li key={entry.id} data-testid="topup-entry">
        <time className="num" dateTime={entry.receivedOn}>{topupDay(entry.receivedOn)}</time>
        {entry.voided ? <span><s className="num">{amount}</s> {c.voided}</span> : <span className="num">{amount}</span>}
        {mark ? <p className="v3-topup-voided">{fill(c.voidedWhy, { reason: mark.reason, name: mark.by, date: topupDay(mark.on) })}</p> : null}
        {!entry.voided && view.canVoid ? <button type="button" className="btn txt v3-topup-void" aria-label={`${c.voidIt} ${fill(c.voidWhich, { date: topupDay(entry.receivedOn), amount })}`}
          data-testid="topup-void" onClick={event => start(entry, event.currentTarget)}>{c.voidIt}</button> : null}
      </li>; })}</ul>
    {!view.canVoid && view.entries.some(entry => !entry.voided) ? <p className="v3-topup-voided" data-testid="topup-void-others">{c.voidByOthers}</p> : null}
    {open ? <div className="v3-topup-layer">
      <div className="v3-topup-dim" aria-hidden="true" onClick={close} />
      <VoidQuestion view={view} entry={open.entry} locale={locale} reason={reason} problem={problem} saving={saving} titleId={titleId} firstRef={first} sheetRef={sheet}
        onReason={value => { setReason(value); setProblem(null); }} onSubmit={event => void save(event)} onClose={close} onKeyDown={event => trapTab(event, sheet.current)} />
    </div> : null}
    <div ref={message} tabIndex={-1} className="toast v3-topup-toast" role="status" data-testid="topup-void-done">{done ? c.voidDone : null}</div>
  </>;
}
