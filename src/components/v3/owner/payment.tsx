"use client";

import React, { useEffect, useId, useRef, useState, useTransition, type ReactNode, type RefObject } from "react";
import Link from "@/components/link";
import { useRouter } from "next/navigation";
import { mgt169Copy } from "../../../i18n/lanes/brand-v3-mgt169";
import { mgt226Copy } from "../../../i18n/lanes/brand-v3-mgt226";
import { ownerConfirmPaymentAction, ownerRejectPaymentAction, ownerSamePaymentAction } from "../../../server/b062-owner-payment-actions";
import type { ownerPendingPayments } from "../../../server/b062-owner-payments";
import { moneyLabel } from "../../../server/format";
import { ownerPaymentCopy, ownerPaymentMonth, ownerPaymentPeriod, ownerPaymentPlace, ownerPaymentWords } from "../../../i18n/lanes/brand-v3-owner-payment";
import type { Locale } from "../../../i18n";

export type PaymentState = Awaited<ReturnType<typeof ownerPendingPayments>>;
export type PaymentRow = Extract<PaymentState, {state: "ready"}>["rows"][number];
export const paymentHref = (id: string) => "/o?payment=" + encodeURIComponent(id);
const amount = (row: PaymentRow, value = row.amountMinor, locale: Locale = "zh-TW") => moneyLabel(value, row.currency, locale);
export function paymentMonths(row: PaymentRow, locale: Locale = "zh-TW") {
  return ownerPaymentPeriod(row.preview?.plan.map(p => p.periodStart).filter((p): p is string => Boolean(p)) ?? [], locale);
}
export function PaymentRows({ rows, locale = "zh-TW" }: { rows: PaymentRow[]; locale?: Locale }) {
  const copy = ownerPaymentCopy(locale);
  return <ul className="owner-estimates">{rows.map(row => <li key={row.id}>
    <div><b>{ownerPaymentWords(locale, Boolean(row.moreThanRent)).row(ownerPaymentPlace(row), paymentMonths(row, locale), amount(row, row.amountMinor, locale))}</b><div className="owner-badges"><span>{copy.pending}</span></div></div>
    <Link className="owner-action" href={paymentHref(row.id)}>{copy.confirm}</Link>
  </li>)}</ul>;
}
/** What another drawing of this panel gets: the same payment, checks and actions. */
export type PaymentDrawing = {
  dialog: RefObject<HTMLDialogElement | null>; title: string; row: PaymentRow | undefined; plan: { invoiceId: string; periodStart: string | null; amountMinor: string; remainingMinor: string; status?: string }[];
  /** Asked first when the payment may already be recorded (MGT-226): the question, then what 「是同一筆」 means. */ question: { company: string } | null; same: boolean;
  reject: boolean; reason: string; message: string; saveFailed: boolean; busy: boolean; blocked: boolean;
  escape: () => void; cancel: () => void; toReject: () => void; toSame: () => void; toOther: () => void; back: () => void;
  setReason: (reason: string) => void; submit: () => void; submitSame: () => void; /** OWN-38-AC10: reads the payment again and keeps the panel. */ refresh: () => void;
};
export function PaymentDrawer({ row, onClose, onDone, locale = "zh-TW", draw }: {
  draw?: (view: PaymentDrawing) => ReactNode; locale?: Locale; row: PaymentRow | undefined; onClose: () => void; onDone: (id: string, rejected: boolean | "same") => void;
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
  const [reading, read] = useTransition();
  // MGT-226-AC8: first 「是同一筆」 or 「是另一筆」. `other` keeps which payments the answer was about, so another one asks again.
  const [other, setOther] = useState<string | null>(null);
  const [same, setSame] = useState(false);
  const question = row?.recorded && row.recorded.shown !== other ? row.recorded : null, words = mgt226Copy(locale);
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
        : await ownerConfirmPaymentAction({ paymentId: row.id, version: row.preview?.version, ...(other ? { recordedShown: other } : {}) });
      if (result.ok) onDone(row.id, reject);
      else {
        if (result.reason === "recorded") router.refresh(); // Brings the question.
        setBlocked(result.reason === "changed" || result.reason === "duplicate");
        setMessage(result.reason === "changed" ? copy.changed :
          result.reason === "duplicate" ? copy.duplicate :
          result.reason === "recorded" ? "" :
          result.reason === "required" ? copy.reasonEmpty : result.reason === "too_long" ? copy.reasonTooLong : copy.saveFailed);
      }
    } catch { setMessage(copy.saveFailed); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function saveSame() {
    if (!row || !question || blocked || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await ownerSamePaymentAction({ paymentId: row.id, recordedShown: question.shown });
      if (result.ok) onDone(row.id, "same");
      else { setBlocked(result.reason === "changed"); setMessage(result.reason === "changed" ? mgt169Copy(locale).conflict : copy.saveFailed); }
    } catch { setMessage(copy.saveFailed); }
    finally { inFlight.current = false; setBusy(false); }
  }
  // Without amounts while something was recorded (MGT-226-AC8): then the months above are all it says.
  const plan = (row?.preview?.plan ?? []).flatMap(({ amountMinor, remainingMinor, ...part }) => amountMinor && remainingMinor ? [{ ...part, amountMinor, remainingMinor }] : []);
  const escape = () => { if (!inFlight.current) onClose(); };
  if (draw) return draw({ dialog, title, row, plan, question: question && !reject ? question : null, same, reject, reason, message, saveFailed: message === copy.saveFailed, busy: busy || reading, blocked,
    escape, cancel: () => { onClose(); router.refresh(); }, toReject: () => { setReject(true); setMessage(""); }, toSame: () => setSame(true), toOther: () => { if (question) setOther(question.shown); },
    back: () => { setSame(false); setMessage(""); setBlocked(false); }, setReason, submit: () => void submit(), submitSame: () => void saveSame(),
    refresh: () => read(() => { setBlocked(false); setMessage(""); router.refresh(); }) });
  const cancel = <button className="owner-action owner-text" disabled={busy} onClick={() => { onClose(); router.refresh(); }}>{copy.cancel}</button>;
  const toReject = <button className="owner-action owner-text" disabled={busy || blocked} onClick={() => { setReject(true); setMessage(""); }}>{copy.reject}</button>;
  // OWN-38-AC11: which unit it is, and whose rent, before anything is confirmed or refused.
  const whose = row ? <><dt>{copy.property}</dt><dd>{ownerPaymentPlace(row)}</dd>{row.tenant ? <><dt>{copy.tenant}</dt><dd>{row.tenant}</dd></> : null}</> : null;
  return <dialog ref={dialog} className="owner-estimate-panel" aria-labelledby={title}
    onCancel={e => { e.preventDefault(); escape(); }}>
    <h2 id={title}>{reject ? copy.rejectTitle : question && same ? words.sameTitle : ownerPaymentWords(locale, Boolean(row?.moreThanRent)).title}</h2>
    {row && question && !reject ? <>
      {!same && <p data-testid="recorded-question">{words.question}</p>}
      <dl>{whose}<dt>{words.report}</dt><dd>{words.transferred(amount(row, row.amountMinor, locale), row.paidOn)}</dd></dl>
      {same ? <>
        <p data-testid="recorded-note">{words.sameNote(words.tenant(question.company))}</p>
        {message && <p role="alert">{message}</p>}
        <button className="owner-action owner-primary" disabled={busy || blocked} onClick={saveSame}>{words.confirmSame}</button>
        <button className="owner-action owner-text" disabled={busy} onClick={() => { setSame(false); setMessage(""); setBlocked(false); }}>{words.back}</button>
      </> : <>
        <div className="owner-pair"><button className="owner-action" onClick={() => setSame(true)}>{words.same}</button>
          <button className="owner-action" onClick={() => setOther(question.shown)}>{words.different}</button></div>
        {toReject}{cancel}
      </>}
    </> : row ? <>
      {!reject && <p>{ownerPaymentWords(locale, Boolean(row.moreThanRent)).lead(paymentMonths(row, locale), amount(row, row.amountMinor, locale))}</p>}
      <dl>{whose}<dt>{copy.amount}</dt><dd>{amount(row, row.amountMinor, locale)}</dd><dt>{copy.paidOn}</dt><dd>{row.paidOn}</dd><dt>{copy.last5}</dt><dd>{row.last5 ?? "—"}</dd></dl>
      {!reject && (plan.length > 1 || plan.some(p => p.status === "partially_paid")) && <section>
        <h3>{copy.allocation}</h3><dl>{plan.map(p => <React.Fragment key={p.invoiceId}>
          <dt>{ownerPaymentWords(locale, Boolean(row.moreThanRent?.includes(p.invoiceId))).monthRent(p.periodStart ? ownerPaymentMonth(Number(p.periodStart.slice(5, 7)), locale) : "—")}</dt>
          <dd>{amount(row, p.amountMinor, locale)}　{p.status === "paid" ? copy.paid : copy.partial}
            {p.status === "partially_paid" && <div>{copy.remaining(amount(row, p.remainingMinor, locale))}</div>}</dd>
        </React.Fragment>)}</dl></section>}
      {reject && <label>{copy.reason}{copy.required}<textarea required value={reason} disabled={busy || blocked}
        onChange={e => setReason(e.target.value)} /><small>{copy.reasonHint}</small></label>}
      {!reject && !row.preview && <p role="alert">{copy.changed}</p>}
      {message && <p role="alert">{message}</p>}
      <button className="owner-action owner-primary" disabled={busy || blocked || (!reject && !row.preview)}
        onClick={submit}>{message === copy.saveFailed ? copy.retry : reject ? copy.confirmReject : copy.confirm}</button>
      {!reject && toReject}
    </> : <p role="alert">{copy.changed}</p>}
    {!(question && !reject) && cancel}
  </dialog>;
}
