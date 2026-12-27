"use client";

import React, { useContext, useEffect, useId, useRef, useState } from "react";
import Link from "@/components/link";
import { useRouter } from "next/navigation";
import type { Locale } from "../../../../i18n";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { mgt226Copy } from "../../../../i18n/lanes/brand-v3-mgt226";
import { rejectReportAction, samePaymentAction } from "../../../../server/b169-actions";
import { REJECT_REASON_MAX, reasonLength } from "../../../../server/b169-paths";
import type { RejectReportResult } from "../../../../server/b169-reject";
import type { SamePaymentResult } from "../../../../server/same-payment";
import { OpsDrawer } from "../ops-drawer";
import { RecordedRows, type RecordedTexts } from "./recorded-rows";
import { MoneyRejectSaved, type ReportSaved } from "./reject-feedback";

// Back/Forward can remount a stale drawer in this document after a successful save.
const rejectedInDocument = new Set<string>();

/**
 * MGT-169-AC1…AC4 inside the MGT-114 confirm panel (R35-REJ-ENTRY, R35-REJ-REASON, R35-REJ-ERR). Confirm mode is the
 * approved panel plus the text button 「不通過」 at the bottom left; 「確認已繳款」 stays the only solid button and still
 * posts to the unchanged actionConfirmPayment. 「不通過」 switches the same panel to 「不通過此筆回報」: the report rows
 * stay, a required 「原因」 with the hint 「租客會看到這段原因。」, the only solid 「確認不通過」, and 「取消」 back to
 * confirm mode without writing anything. An empty or too-long reason is refused before sending, with focus on the
 * field (components spec §4). A failed save keeps the reason and shows 「沒有存成功，請再試一次。」 with 「再試一次」; a
 * report the tenant just changed shows the approved Q39 line. Success closes the drawer before the month page refresh.
 *
 * MGT-226-AC4, AC5: with `recorded` the panel first asks whether this is the same payment. 「是另一筆」 leads to the panel
 * above, and the confirmation says which payments were seen. 「是同一筆」 shows what follows, and 「確認是同一筆」 saves it.
 */
export function PayConfirmChoice({ locale, title, details, paymentId, returnTo, closeHref, doneHref, raceLine, confirmLabel, cancelLabel,
  confirmAction, confirmPlan, confirmNote, proxy = false, proxyOwnerContactId, depositShown, submit = rejectReportAction, recorded, submitSame = samePaymentAction }: {
  locale: Locale; title: string; details: React.ReactNode; paymentId: string; returnTo: string; closeHref: string;
  /** Absent: no 「不通過」 here. */
  doneHref?: string;
  /** 「租客已修改此筆回報，請重新整理後查看。」 (i_pay_changed_by_tenant), passed in so the dictionary stays on the server. */
  raceLine: string; confirmLabel: string; cancelLabel: string;
  /** MGT-195-AC1: which bills `details` shows, or that it shows none (confirmPlanValue). */
  confirmPlan: string;
  /** What confirming brings with it. It isn't true for 「不通過」, so it stands in confirm mode only. */
  confirmNote?: React.ReactNode;
  proxy?: boolean;
  proxyOwnerContactId?: string;
  /** What `confirmNote` said about the deposit (depositShownValue). */
  depositShown?: string;
  confirmAction: (formData: FormData) => void | Promise<void>;
  submit?: (input: unknown) => Promise<RejectReportResult>;
  recorded?: { texts: RecordedTexts; alerts?: React.ReactNode; doneHref: string };
  submitSame?: (input: unknown) => Promise<SamePaymentResult>;
}) {
  const c = mgt169Copy(locale), same = mgt226Copy(locale), router = useRouter();
  const notifySaved = useContext(MoneyRejectSaved);
  const fieldId = useId(), hintId = useId();
  const [mode, setMode] = useState<"ask" | "same" | "confirm" | "reject">(recorded ? "ask" : "confirm");
  /** Where 「不通過」 was opened, and where 「取消」 there leads back. */
  const [from, setFrom] = useState<"ask" | "confirm">("confirm");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<"failed" | "changed" | null>(null);
  const [saving, setSaving] = useState(false);
  const [completedId, setCompletedId] = useState<string | null>(null);
  const done = completedId === paymentId || rejectedInDocument.has(paymentId);
  const field = useRef<HTMLTextAreaElement>(null), opener = useRef<HTMLButtonElement>(null), heading = useRef<HTMLHeadingElement>(null), switched = useRef<"heading" | "opener" | null>(null);
  useEffect(() => {
    if (switched.current) (mode === "reject" ? field.current : switched.current === "opener" ? opener.current : heading.current)?.focus();
  }, [mode]);
  const to = (next: typeof mode) => { switched.current = mode === "reject" ? "opener" : "heading"; setFailure(null); setMode(next); };
  const toReject = () => { setFrom(mode === "ask" ? "ask" : "confirm"); to("reject"); };
  const back = () => { if (saving) return; setError(null); to(mode === "same" ? "ask" : from); };
  const refuse = (message: string) => { setError(message); field.current?.focus(); };

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || rejectedInDocument.has(paymentId)) return;
    const text = reason.trim();
    if (!text) return refuse(c.reasonEmpty);
    if (reasonLength(text) > REJECT_REASON_MAX) return refuse(c.reasonTooLong);
    setError(null); setSaving(true);
    let result: RejectReportResult;
    try { result = await submit({ paymentId, reason }); } catch { result = { ok: false, reason: "failed" }; }
    setSaving(false);
    if (result.ok) return closed(doneHref ?? closeHref, "rejected");
    if (result.reason === "required") return refuse(c.reasonEmpty);
    if (result.reason === "too_long") return refuse(c.reasonTooLong);
    setFailure(result.reason === "changed" ? "changed" : "failed");
  }

  function closed(href: string, kind: ReportSaved) {
    rejectedInDocument.add(paymentId);
    setCompletedId(paymentId);
    notifySaved(closeHref, () => router.replace(href, { scroll: false }), kind);
  }
  async function saveSame() {
    if (saving || !recorded || rejectedInDocument.has(paymentId)) return;
    setFailure(null); setSaving(true);
    let result: SamePaymentResult;
    try { result = await submitSame({ paymentId, recordedShown: recorded.texts.shown }); } catch { result = { ok: false, reason: "failed" }; }
    setSaving(false);
    if (result.ok) return closed(recorded.doneHref, "same");
    setFailure(result.reason);
  }

  if (done) return null;
  const rejectButton = doneHref === undefined ? null
    : <button ref={opener} type="button" className="btn txt v3-r169-reject" data-testid="reject-report" onClick={toReject}>{c.reject}</button>;
  const cancel = <Link className="btn txt" href={closeHref} scroll={false} data-ops-close="">{cancelLabel}</Link>;

  const contents = recorded && mode === "ask" ? <>
    <div className="v3-ops-drawer-head"><h2 id="ops-drawer-title" ref={heading} tabIndex={-1}>{title}</h2></div>
    {recorded.alerts}
    <p data-testid="recorded-question">{recorded.texts.ask}</p>
    <RecordedRows texts={recorded.texts} locale={locale} />
    <div className="v3-ops-pair">
      <button type="button" className="btn" data-testid="recorded-same" onClick={() => to("same")}>{same.same}</button>
      <button type="button" className="btn" data-testid="recorded-other" onClick={() => to("confirm")}>{same.different}</button>
    </div>
    <div className="v3-ops-drawer-foot v3-r169-foot">{rejectButton}<span className="v3-r169-end">{cancel}</span></div>
  </> : recorded && mode === "same" ? <>
    <div className="v3-ops-drawer-head"><h2 id="ops-drawer-title" ref={heading} tabIndex={-1}>{same.sameTitle}</h2></div>
    <p className="v3-ops-fail" role="alert" data-testid="same-failed">{failure === "changed" ? c.conflict : failure === "failed" ? c.saveFailed : null}</p>
    <RecordedRows texts={recorded.texts} locale={locale} />
    <p data-testid="recorded-note">{recorded.texts.note}</p>
    <div className="v3-ops-drawer-foot v3-r169-foot"><span className="v3-r169-end">
      <button type="button" className="btn txt" data-ops-close="" data-testid="same-back" onClick={back} disabled={saving}>{same.back}</button>
      <button type="button" className="btn pri" data-testid="confirm-same" onClick={saveSame} disabled={saving || failure === "changed"} aria-busy={saving || undefined}>{same.confirmSame}</button>
    </span></div>
  </> : mode === "confirm" ? <>
    <div className="v3-ops-drawer-head"><h2 id="ops-drawer-title" ref={heading} tabIndex={-1}>{title}</h2></div>
    {details}
    {confirmNote}
    <form action={confirmAction} className="v3-ops-drawer-foot v3-r169-foot">
      <input type="hidden" name="paymentId" value={paymentId} />
      <input type="hidden" name="confirmPanel" value="1" />
      <input type="hidden" name="returnTo" value={returnTo} />
      <input type="hidden" name="confirmPlan" value={confirmPlan} />
      {recorded && <input type="hidden" name="recordedShown" value={recorded.texts.shown} />}
      {proxy && <><input type="hidden" name="proxyOwnerConfirmed" value="true" />
        <input type="hidden" name="proxyOwnerContactId" value={proxyOwnerContactId} />
        <input type="hidden" name="depositShown" value={depositShown} /></>}
      {rejectButton}
      <span className="v3-r169-end">
        {cancel}
        <button type="submit" className="btn pri" data-testid="confirm-payment">{confirmLabel}</button>
      </span>
    </form>
  </> : <>
    <div className="v3-ops-drawer-head"><h2 id="ops-drawer-title">{c.rejectTitle}</h2></div>
    {details}
    <form className="v3-ops-form v3-r169-form" onSubmit={save} noValidate data-testid="reject-form">
      <p className="v3-ops-fail" role="alert" data-testid="reject-failed">{failure === "changed" ? raceLine : failure === "failed" ? c.saveFailed : null}</p>
      <div className="v3-ops-field">
        <label htmlFor={fieldId}>{c.reason}<span className="v3-r169-required">{c.required}</span></label>
        <textarea ref={field} id={fieldId} name="reason" rows={4} value={reason} onChange={event => setReason(event.target.value)}
          aria-invalid={error ? "true" : undefined} aria-describedby={hintId} aria-required="true" data-testid="reject-reason" />
        <small id={hintId} className={error ? "v3-ops-err" : undefined} data-testid="reject-hint">
          {error ? <><svg className="v3-r169-alert" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <circle cx="8" cy="8" r="6.2" /><path d="M8 4.6v4M8 11.1v.2" strokeWidth="1.8" /></svg>{error}</> : c.reasonHint}</small>
      </div>
      <div className="v3-ops-drawer-foot v3-r169-foot">
        <span className="v3-r169-end">
          <button type="button" className="btn txt" data-ops-close="" data-testid="reject-cancel" onClick={back} disabled={saving}>{c.cancel}</button>
          <button type="submit" className="btn pri" data-testid="confirm-reject" disabled={saving} aria-busy={saving || undefined}>{failure === "failed" ? c.retry : c.confirmReject}</button>
        </span>
      </div>
    </form>
  </>;
  return <OpsDrawer titleId="ops-drawer-title" testId="ops-pay-confirm">{contents}</OpsDrawer>;
}
