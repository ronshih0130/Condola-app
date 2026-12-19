"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ownerConfirmPaymentAction, ownerRejectPaymentAction } from "../../../server/b062-owner-payment-actions";
import type { ownerPendingPayments } from "../../../server/b062-owner-payments";
import { moneyLabel } from "../../../server/format";
import { mgt169Copy } from "../../../i18n/lanes/brand-v3-mgt169";

export type PaymentState = Awaited<ReturnType<typeof ownerPendingPayments>>;
export type PaymentRow = Extract<PaymentState, {state: "ready"}>["rows"][number];
const copy = mgt169Copy("zh-TW");
export const paymentHref = (id: string) => "/o?payment=" + encodeURIComponent(id);
const amount = (row: PaymentRow, value = row.amountMinor) => moneyLabel(value, row.currency, "zh-TW");
export function paymentMonths(row: PaymentRow) {
  const months = row.preview?.plan.map(p => p.periodStart).filter((p): p is string => Boolean(p)) ?? [];
  if (!months.length) return "—";
  const first = Number(months[0].slice(5, 7));
  const last = Number(months[months.length - 1].slice(5, 7));
  return first === last ? String(first) : first + "–" + last;
}
export function PaymentRows({ rows }: { rows: PaymentRow[] }) {
  return <ul className="owner-estimates">{rows.map(row => <li key={row.id}>
    <div><b>{row.property} {paymentMonths(row)} 月租金 {amount(row)}</b><div className="owner-badges"><span>待確認繳款</span></div></div>
    <Link className="owner-action" href={paymentHref(row.id)}>確認已收到</Link>
  </li>)}</ul>;
}
export function PaymentDrawer({ row, onClose, onDone }: {
  row: PaymentRow | undefined; onClose: () => void; onDone: (id: string, rejected: boolean) => void;
}) {
  const router = useRouter();
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [reject, setReject] = useState(false);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement as HTMLElement | null;
    element?.showModal();
    return () => { element?.close(); previous?.focus(); };
  }, []);
  async function submit() {
    if (!row || blocked || inFlight.current || (!reject && !row.preview)) return;
    inFlight.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = reject
        ? await ownerRejectPaymentAction({ paymentId: row.id, reason, rejectionVersion: row.rejectionVersion })
        : await ownerConfirmPaymentAction({ paymentId: row.id, version: row.preview?.version });
      if (result.ok) onDone(row.id, reject);
      else {
        setBlocked(result.reason === "changed" || result.reason === "duplicate");
        setMessage(result.reason === "changed" ? "此筆已有變動，請重新整理後查看。" :
          result.reason === "duplicate" ? "此筆已確認，無法重複操作。" :
          result.reason === "required" ? copy.reasonEmpty : result.reason === "too_long" ? copy.reasonTooLong : copy.saveFailed);
      }
    } catch { setMessage(copy.saveFailed); }
    finally { inFlight.current = false; setBusy(false); }
  }
  const plan = row?.preview?.plan ?? [];
  return <dialog ref={dialog} className="owner-estimate-panel" aria-labelledby={title}
    onCancel={e => { e.preventDefault(); if (!inFlight.current) onClose(); }}>
    <h2 id={title}>{reject ? copy.rejectTitle : "確認已收到這筆租金"}</h2>
    {row ? <>
      {!reject && <p>{paymentMonths(row)} 月租金 {amount(row)}，收到了就按一下。</p>}
      <dl><dt>金額</dt><dd>{amount(row)}</dd><dt>繳款日期</dt><dd>{row.paidOn}</dd><dt>帳號末五碼</dt><dd>{row.last5 ?? "—"}</dd></dl>
      {!reject && (plan.length > 1 || plan.some(p => p.status === "partially_paid")) && <section>
        <h3>這筆會沖抵</h3><dl>{plan.map(p => <React.Fragment key={p.invoiceId}>
          <dt>{p.periodStart ? Number(p.periodStart.slice(5, 7)) : "—"} 月租金</dt>
          <dd>{amount(row, p.amountMinor)}　{p.status === "paid" ? "已繳" : "部分已繳"}
            {p.status === "partially_paid" && <div>還差 {amount(row, p.remainingMinor)}</div>}</dd>
        </React.Fragment>)}</dl></section>}
      {reject && <label>{copy.reason}{copy.required}<textarea required value={reason} disabled={busy || blocked}
        onChange={e => setReason(e.target.value)} /><small>{copy.reasonHint}</small></label>}
      {!reject && !row.preview && <p role="alert">此筆已有變動，請重新整理後查看。</p>}
      {message && <p role="alert">{message}</p>}
      <button className="owner-action owner-primary" disabled={busy || blocked || (!reject && !row.preview)}
        onClick={submit}>{message === copy.saveFailed ? copy.retry : reject ? copy.confirmReject : "確認已收到"}</button>
      {!reject && <button className="owner-action owner-text" disabled={busy || blocked} onClick={() => { setReject(true); setMessage(""); }}>{copy.reject}</button>}
    </> : <p role="alert">此筆已有變動，請重新整理後查看。</p>}
    <button className="owner-action owner-text" disabled={busy} onClick={() => { onClose(); router.refresh(); }}>{copy.cancel}</button>
  </dialog>;
}
