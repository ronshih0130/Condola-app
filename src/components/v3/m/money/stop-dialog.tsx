"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { Locale } from "../../../../i18n";
import { leaseEndCopy } from "../../../../i18n/lanes/brand-v3-lease-end";
import { stopLeaseEndBillAction, stopReceiptAction } from "../../../../server/b124-actions";
import type { StopKind, StopReceipt, StopResult } from "../../../../server/b124-lease-end";
import { createStopSender } from "./stop-sender";

/** One collectible bill of the row: its id, its 「{月} 月租金・NT$…」 label, and whether money was received against it. */
export type StopDialogBill = { id: string; label: string; paid: boolean };
type Props = {
  locale: Locale; leaseId: string; month: string; line: string; bills: StopDialogBill[];
  submit?: (input: unknown) => Promise<StopResult>;
  receipt?: (requestId: string) => Promise<StopReceipt>;
};
export const STOP_DIALOG_REASON_MAX = 500;

/**
 * R11-STOP-COLLECT (MGT-157-AC8 amended, Ron Q13 = A): 「不再收這筆帳單？」, the bill line, and, when the row holds more
 * than one unpaid bill, a checkbox per bill, all ticked by default; the choice, the reason and 確定 apply to the ticked
 * bills only. 「帳單開錯了（作廢）」 / 「收不回來了（轉呆帳）」, 原因 (必填, placeholder 「寫下為什麼不再收」), the approved note,
 * that it can't be undone (MGT-157-AC8a, read with 「確定」),
 * 「確定」 (the only solid button) and 「取消」. R11-STOP-PARTPAID (AC11, Q12 = A): when a ticked bill has money against it,
 * 作廢 is shown disabled with 「這張帳單已經收過一部分，不能作廢，只能轉呆帳。」. A failed save keeps every value and shows
 * 「沒有存成功，請再試一次。」 with 「再試一次」 (GS-02). The request key follows stop-sender.ts: kept until a definite
 * outcome, and an unresolved attempt is reconciled by its receipt before success is shown; an ineligible receipt
 * shows the ineligible line instead.
 */
export function StopBillForm(props: {
  locale: Locale; line: string; bills: StopDialogBill[]; ticked: string[]; kind: StopKind | null; reason: string; saving: boolean; failed: boolean;
  /** The stored receipt says the bill could not be stopped (PR-059 a). */
  ineligible?: boolean;
  titleId: string; onTick?: (id: string, on: boolean) => void; onKind?: (kind: StopKind) => void; onReason?: (value: string) => void;
  onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void; onClose?: () => void; firstRef?: React.Ref<HTMLInputElement>;
}) {
  const c = leaseEndCopy(props.locale);
  const partPaid = props.bills.some(b => b.paid && props.ticked.includes(b.id));
  return <div className="v3-money-stop" role="dialog" aria-modal="true" aria-labelledby={props.titleId} data-testid="money-stop-dialog"
    onKeyDown={event => { if (event.key === "Escape") props.onClose?.(); }}>
    <h2 id={props.titleId}>{c.dialogTitle}</h2>
    <p className="v3-money-stop-line" data-testid="money-stop-line">{props.line}</p>
    <form onSubmit={props.onSubmit}>
      {props.bills.length > 1 ? <fieldset className="v3-money-stop-bills" data-testid="money-stop-bills">
        {props.bills.map((b, n) => <label key={b.id}><input ref={n === 0 ? props.firstRef : undefined} type="checkbox" name="bill" value={b.id}
          checked={props.ticked.includes(b.id)} onChange={event => props.onTick?.(b.id, event.target.checked)} data-testid="money-stop-bill" /> {b.label}</label>)}
      </fieldset> : <p className="v3-money-stop-line" data-testid="money-stop-single">{props.bills[0]?.label}</p>}
      <fieldset className="v3-money-stop-kinds">
        <label><input ref={props.bills.length > 1 ? undefined : props.firstRef} type="radio" name="kind" value="void" required disabled={partPaid}
          checked={props.kind === "void" && !partPaid} onChange={() => props.onKind?.("void")} data-testid="money-stop-void" /> {c.voidChoice}</label>
        <label><input type="radio" name="kind" value="written_off" required checked={props.kind === "written_off"}
          onChange={() => props.onKind?.("written_off")} data-testid="money-stop-write-off" /> {c.writeOffChoice}</label>
        {partPaid ? <p className="v3-money-stop-note" data-testid="money-stop-partpaid">{c.partPaid}</p> : null}
      </fieldset>
      <label className="v3-money-stop-reason"><span>{c.reason}<small>{c.required}</small></span>
        <textarea name="reason" required maxLength={STOP_DIALOG_REASON_MAX} value={props.reason} placeholder={c.reasonPlaceholder}
          onChange={event => props.onReason?.(event.target.value)} data-testid="money-stop-reason" /></label>
      <p className="v3-money-stop-note">{c.note}</p>
      <p className="v3-money-stop-note" id={`${props.titleId}-final`} data-testid="money-stop-final">{c.final}</p>
      <p className="v3-money-stop-fail" role="alert" data-testid="money-stop-failed">{props.ineligible ? c.ineligible : props.failed ? c.saveFailed : null}</p>
      <button type="submit" className="btn pri" disabled={props.saving || props.ticked.length === 0} aria-busy={props.saving} data-testid="money-stop-confirm" aria-describedby={`${props.titleId}-final`}>
        {props.failed ? c.retry : c.confirm}</button>
      <button type="button" className="btn txt" onClick={props.onClose} disabled={props.saving}>{c.cancel}</button>
    </form>
  </div>;
}

export function StopBillButton({ locale, leaseId, month, line, bills, submit = stopLeaseEndBillAction, receipt = stopReceiptAction }: Props) {
  const c = leaseEndCopy(locale);
  const router = useRouter();
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [ticked, setTicked] = useState<string[]>(() => bills.map(b => b.id));
  const [kind, setKind] = useState<StopKind | null>(null);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ineligible, setIneligible] = useState(false);
  const sender = useRef<ReturnType<typeof createStopSender> | null>(null);
  if (!sender.current) sender.current = createStopSender(submit, receipt);
  const first = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const partPaid = bills.some(b => b.paid && ticked.includes(b.id));
  useEffect(() => {
    if (open) first.current?.focus();
    else if (wasOpen.current) opener.current?.focus();
    wasOpen.current = open;
  }, [open]);
  // 作廢 cannot apply once a ticked bill has money against it (R11-STOP-PARTPAID).
  useEffect(() => { if (partPaid && kind === "void") setKind(null); }, [partPaid, kind]);
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || sender.current!.busy || !kind || !reason.trim() || ticked.length === 0 || (kind === "void" && partPaid)) return;
    setSaving(true);
    const outcome = await sender.current!.send({ leaseId, month, kind, reason, invoiceIds: [...ticked].sort() });
    if (outcome === "busy") return;
    setSaving(false);
    if (outcome === "saved") { setFailed(false); setIneligible(false); setOpen(false); router.refresh(); return; }
    setIneligible(outcome === "ineligible");
    setFailed(true);
  }
  // Opening starts a new command after a definite outcome (Codex confirm SHOULD): a fresh selection (every bill the
  // page now lists as collectible, all ticked) and fresh choices; the sender already starts a fresh key. An unresolved
  // attempt keeps its selection, choices and key, so its retry is the same command.
  function openDialog() {
    if (!sender.current!.unresolved) {
      setTicked(bills.map(b => b.id)); setKind(null); setReason(""); setFailed(false); setIneligible(false);
    }
    setOpen(true);
  }
  return <>
    <button ref={opener} type="button" className="btn txt" data-focus-key={`${leaseId}:stop`} data-testid="money-stop" onClick={openDialog}>{c.stop}</button>
    {open ? <div className="v3-money-stop-layer">
      <div className="v3-money-stop-dim" aria-hidden="true" onClick={() => { if (!saving) setOpen(false); }} />
      <StopBillForm locale={locale} line={line} bills={bills} ticked={ticked} kind={kind} reason={reason} saving={saving} failed={failed} ineligible={ineligible}
        titleId={titleId} firstRef={first} onKind={setKind} onReason={setReason} onSubmit={save}
        onTick={(id, on) => setTicked(list => on ? [...new Set([...list, id])] : list.filter(x => x !== id))}
        onClose={() => { if (!saving) setOpen(false); }} />
    </div> : null}
  </>;
}
