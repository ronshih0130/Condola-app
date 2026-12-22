"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import Link from "@/components/link";
import { useRouter } from "next/navigation";
import { ownerConfirmPaymentAction, ownerRejectPaymentAction } from "../../../server/b062-owner-payment-actions";
import type { ownerPendingPayments } from "../../../server/b062-owner-payments";
import { moneyLabel } from "../../../server/format";
import { ownerPaymentCopy, ownerPaymentMonth } from "../../../i18n/lanes/brand-v3-owner-payment";
import type { Locale } from "../../../i18n";

export type PaymentState = Awaited<ReturnType<typeof ownerPendingPayments>>;
export type PaymentRow = Extract<PaymentState, {state: "ready"}>["rows"][number];
export const paymentHref = (id: string) => "/o?payment=" + encodeURIComponent(id);
const amount = (row: PaymentRow, value = row.amountMinor, locale: Locale = "zh-TW") => moneyLabel(value, row.currency, locale);
export function paymentMonths(row: PaymentRow, locale: Locale = "zh-TW") {
  const months = row.preview?.plan.map(p => p.periodStart).filter((p): p is string => Boolean(p)) ?? [];
  if (!months.length) return "—";
  const first = Number(months[0].slice(5, 7));
  const last = Number(months[months.length - 1].slice(5, 7));
  return first === last ? ownerPaymentMonth(first, locale) : ownerPaymentMonth(first, locale) + "–" + ownerPaymentMonth(last, locale);
}
export function PaymentRows({ rows, locale = "zh-TW" }: { rows: PaymentRow[]; locale?: Locale }) {
  const copy = ownerPaymentCopy(locale);
  return <ul className="owner-estimates">{rows.map(row => <li key={row.id}>
    <div><b>{copy.row(row.property, paymentMonths(row, locale), amount(row, row.amountMinor, locale))}</b><div className="owner-badges"><span>{copy.pending}</span></div></div>
    <Link className="owner-action" href={paymentHref(row.id)}>{copy.confirm}</Link>
  </li>)}</ul>;
}
export function PaymentDrawer({ row, onClose, onDone, locale = "zh-TW" }: {
  locale?: Locale; row: PaymentRow | undefined; onClose: () => void; onDone: (id: string, rejected: boolean) => void;
}) {
  const copy = ownerPaymentCopy(locale);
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
        setMessage(result.reason === "changed" ? copy.changed :
          result.reason === "duplicate" ? copy.duplicate :
          result.reason === "required" ? copy.reasonEmpty : result.reason === "too_long" ? copy.reasonTooLong : copy.saveFailed);
      }
    } catch { setMessage(copy.saveFailed); }
    finally { inFlight.current = false; setBusy(false); }
  }
  const plan = row?.preview?.plan ?? [];
  return <dialog ref={dialog} className="owner-estimate-panel" aria-labelledby={title}
    onCancel={e => { e.preventDefault(); if (!inFlight.current) onClose(); }}>
    <h2 id={title}>{reject ? copy.rejectTitle : copy.title}</h2>
    {row ? <>
      {!reject && <p>{copy.lead(paymentMonths(row, locale), amount(row, row.amountMinor, locale))}</p>}
      <dl><dt>{copy.amount}</dt><dd>{amount(row, row.amountMinor, locale)}</dd><dt>{copy.paidOn}</dt><dd>{row.paidOn}</dd><dt>{copy.last5}</dt><dd>{row.last5 ?? "—"}</dd></dl>
      {!reject && (plan.length > 1 || plan.some(p => p.status === "partially_paid")) && <section>
        <h3>{copy.allocation}</h3><dl>{plan.map(p => <React.Fragment key={p.invoiceId}>
          <dt>{copy.monthRent(p.periodStart ? ownerPaymentMonth(Number(p.periodStart.slice(5, 7)), locale) : "—")}</dt>
          <dd>{amount(row, p.amountMinor, locale)}　{p.status === "paid" ? copy.paid : copy.partial}
            {p.status === "partially_paid" && <div>{copy.remaining(amount(row, p.remainingMinor, locale))}</div>}</dd>
        </React.Fragment>)}</dl></section>}
      {reject && <label>{copy.reason}{copy.required}<textarea required value={reason} disabled={busy || blocked}
        onChange={e => setReason(e.target.value)} /><small>{copy.reasonHint}</small></label>}
      {!reject && !row.preview && <p role="alert">{copy.changed}</p>}
      {message && <p role="alert">{message}</p>}
      <button className="owner-action owner-primary" disabled={busy || blocked || (!reject && !row.preview)}
        onClick={submit}>{message === copy.saveFailed ? copy.retry : reject ? copy.confirmReject : copy.confirm}</button>
      {!reject && <button className="owner-action owner-text" disabled={busy || blocked} onClick={() => { setReject(true); setMessage(""); }}>{copy.reject}</button>}
    </> : <p role="alert">{copy.changed}</p>}
    <button className="owner-action owner-text" disabled={busy} onClick={() => { onClose(); router.refresh(); }}>{copy.cancel}</button>
  </dialog>;
}
