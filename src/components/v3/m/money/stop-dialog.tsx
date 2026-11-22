"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { Locale } from "../../../../i18n";
import { leaseEndCopy } from "../../../../i18n/lanes/b124-lease-end";
import { stopLeaseEndBillAction } from "../../../../server/b124-actions";
import type { StopKind, StopResult } from "../../../../server/b124-lease-end";

type Props = {
  locale: Locale; leaseId: string; month: string; line: string; canVoid: boolean;
  submit?: (input: unknown) => Promise<StopResult>;
};
const newRequest = () => globalThis.crypto.randomUUID();
export const STOP_DIALOG_REASON_MAX = 500;

/**
 * R11-STOP-COLLECT (MGT-157-AC8): 「不再收這筆帳單？」, the bill line, 「帳單開錯了（作廢）」 / 「收不回來了（轉呆帳）」,
 * 原因 (必填), the approved note, 「確定」 (the only solid button) and 「取消」. A failed save keeps every value and shows
 * 「沒有存成功，請再試一次。」 with 「再試一次」 (GS-02). A request key lives from opening to the next send; a failed send
 * mints a new one, which is safe because the writer answers `already` once the row is stopped. When nothing may be
 * voided (money was received: B-124 DEFAULT OQ-2) only the write-off choice is offered.
 */
export function StopBillForm(props: {
  locale: Locale; line: string; canVoid: boolean; kind: StopKind | null; reason: string; saving: boolean; failed: boolean;
  titleId: string; onKind?: (kind: StopKind) => void; onReason?: (value: string) => void;
  onSubmit?: (event: React.FormEvent<HTMLFormElement>) => void; onClose?: () => void; firstRef?: React.Ref<HTMLInputElement>;
}) {
  const c = leaseEndCopy(props.locale);
  return <div className="v3-money-stop" role="dialog" aria-modal="true" aria-labelledby={props.titleId} data-testid="money-stop-dialog"
    onKeyDown={event => { if (event.key === "Escape") props.onClose?.(); }}>
    <h2 id={props.titleId}>{c.dialogTitle}</h2>
    <p className="v3-money-stop-line" data-testid="money-stop-line">{props.line}</p>
    <form onSubmit={props.onSubmit}>
      <fieldset className="v3-money-stop-kinds">
        {props.canVoid ? <label><input ref={props.firstRef} type="radio" name="kind" value="void" required checked={props.kind === "void"}
          onChange={() => props.onKind?.("void")} data-testid="money-stop-void" /> {c.voidChoice}</label> : null}
        <label><input ref={props.canVoid ? undefined : props.firstRef} type="radio" name="kind" value="written_off" required
          checked={props.kind === "written_off"} onChange={() => props.onKind?.("written_off")} data-testid="money-stop-write-off" /> {c.writeOffChoice}</label>
      </fieldset>
      <label className="v3-money-stop-reason"><span>{c.reason}<small>{c.required}</small></span>
        <textarea name="reason" required maxLength={STOP_DIALOG_REASON_MAX} value={props.reason}
          onChange={event => props.onReason?.(event.target.value)} data-testid="money-stop-reason" /></label>
      <p className="v3-money-stop-note">{c.note}</p>
      <p className="v3-money-stop-fail" role="alert" data-testid="money-stop-failed">{props.failed ? c.saveFailed : null}</p>
      <button type="submit" className="btn pri" disabled={props.saving} aria-busy={props.saving} data-testid="money-stop-confirm">
        {props.failed ? c.retry : c.confirm}</button>
      <button type="button" className="btn txt" onClick={props.onClose} disabled={props.saving}>{c.cancel}</button>
    </form>
  </div>;
}

export function StopBillButton({ locale, leaseId, month, line, canVoid, submit = stopLeaseEndBillAction }: Props) {
  const c = leaseEndCopy(locale);
  const router = useRouter();
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<StopKind | null>(canVoid ? null : "written_off");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const key = useRef<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) first.current?.focus();
    else if (wasOpen.current) opener.current?.focus();
    wasOpen.current = open;
  }, [open]);
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !kind || !reason.trim()) return;
    if (!key.current) key.current = newRequest();
    setSaving(true);
    let result: StopResult;
    try { result = await submit({ leaseId, month, kind, reason, requestId: key.current }); }
    catch { result = { ok: false, reason: "retry" }; }
    setSaving(false);
    if (result.ok) { key.current = null; setOpen(false); router.refresh(); return; }
    key.current = null;
    setFailed(true);
  }
  return <>
    <button ref={opener} type="button" className="btn txt" data-testid="money-stop" onClick={() => setOpen(true)}>{c.stop}</button>
    {open ? <div className="v3-money-stop-layer">
      <div className="v3-money-stop-dim" aria-hidden="true" onClick={() => { if (!saving) setOpen(false); }} />
      <StopBillForm locale={locale} line={line} canVoid={canVoid} kind={kind} reason={reason} saving={saving} failed={failed}
        titleId={titleId} firstRef={first} onKind={setKind} onReason={setReason} onSubmit={save}
        onClose={() => { if (!saving) setOpen(false); }} />
    </div> : null}
  </>;
}
