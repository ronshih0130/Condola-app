"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { makeT } from "../../../../i18n";
import { errorText } from "../../../../i18n/errors";
import { recordMoneyCopy as c } from "../../../../i18n/lanes/brand-v3-record-money";
import { ownStatusCopy } from "../../../../i18n/lanes/brand-v3-own-status";
import { ownerPaymentCopy } from "../../../../i18n/lanes/brand-v3-owner-payment";
import { payConfirmCopy } from "../../../../i18n/lanes/brand-v3-pay-confirm";
import { tenantOverviewCopy } from "../../../../i18n/lanes/brand-v3-tenant-overview";
import type { OwnerRecordMoneyChoice } from "../../../../server/b074-record-money";
import { OpsDrawer } from "../ops-drawer";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { leaseEndCopy } from "../../../../i18n/lanes/b124-lease-end";
import { lateMoneyText, type LateMoney } from "../../../../i18n/lanes/brand-v3-late-payment";
import { PaymentMonthNote } from "../money/payment-month-note";
import { mgt226Copy } from "../../../../i18n/lanes/brand-v3-mgt226";
import { paymentRequestCopy } from "../../../../i18n/lanes/reminders";
import { namedRefusal } from "../../../../lib/named-refusal";
import { ownerDepositPart } from "../../../../lib/owner-deposit-part";
import { MaybeRecorded, StillWaiting, WaitingReports } from "../../../waiting-reports";
import type { RecordingQuestion } from "../../../../server/recording-question";
import { recordingQuestionAction } from "../../../../server/recording-question-actions";
import type { WaitingReportRow } from "../../../../server/waiting-report-rows";
import { ManagerStatusTag } from "../status-tag";
import { openTopupCopy } from "../../../../i18n/lanes/brand-v3-open-topup";
import { topupMoney } from "../../../../lib/deposit-topup";
import type { OpenTopup } from "../../../../server/open-topups";

export type RecordMoneyChoice = {
  leaseId: string;
  tenant: string;
  spaceLabel: string;
  propertyName: string;
  currency: string;
  balanceMinor: number;
  paidMinor: number;
  ended?: true;
  reports?: readonly WaitingReportRow[];
};

export function money(minor: number, currency: string) {
  return (currency === "USD" ? "US$" : "NT$") + (minor / 100).toLocaleString("en-US", {
    minimumFractionDigits: currency === "USD" && minor % 100 !== 0 ? 2 : 0,
    maximumFractionDigits: 2,
  });
}

type Payload = { leaseId: string; amountMajor: number; paidOn: string; method: "cash" | "bank_transfer"; last5: string; reference: string; requestId: string; reportsShown?: string[]; recordedShown?: string;
  proxyOwnerConfirmed?: true; proxyOwnerContactId?: string; proxyPayeeBankAccountId?: string };
type Review = { lease: OwnerRecordMoneyChoice; payload: Payload; changed?: true };
const proxy = ownStatusCopy("zh-TW"), panel = payConfirmCopy("zh-TW");

/**
 * Refusals that prove a request id never recorded money: errors.amount and errors.last5 depend only on the payload (the
 * first try failed the same way). errors.amountTooHigh and the date refusals are raised after the B-010 replay lookup in
 * recordPayment, and roll the payment back. So are errors.paymentReportWaiting and errors.paymentMaybeRecorded (MGT-226-AC2, AC10),
 * and errors.firstBillCustodianMissing (MGT-169-AC6).
 */
const PROVES_NOT_RECORDED = new Set(["errors.amount", "errors.last5", "errors.amountTooHigh", "errors.date", "errors.paidFuture", "errors.paymentReportWaiting", "errors.paymentMaybeRecorded", "errors.firstBillCustodianMissing"]);

function errorLine(key: unknown) {
  // The sentence that the page with the payments shows for the same refusal.
  if (key === "errors.firstBillCustodianMissing") return errorText(makeT("zh-TW"), key);
  return typeof key === "string" && Object.prototype.hasOwnProperty.call(c.errors, key)
    ? c.errors[key as keyof typeof c.errors] : c.fallback;
}

/** 「{tenant}・{spaceLabel}・{propertyName}」, with replacer functions (a name may contain `$&`) and no leading 「・」
 * when a lease has no primary tenant name. A lease that is over says so at the end (MGT-157-AC14). */
export function optionLabel(choice: Pick<RecordMoneyChoice, "tenant" | "spaceLabel" | "propertyName" | "ended">) {
  const text = c.option.replace("{tenant}", () => choice.tenant).replace("{spaceLabel}", () => choice.spaceLabel).replace("{propertyName}", () => choice.propertyName);
  return (choice.tenant ? text : text.replace(/^・/, "")) + (choice.ended ? `・${leaseEndCopy("zh-TW").leaseEnded}` : "");
}

/** Not known whether the save is there, and the same request can be sent again: the words of 「登錄繳款」 for the same state. */
const unknownResult = paymentRequestCopy["zh-TW"].unknown;

// The payment may be recorded even if the answer stalls. Let the user retry with the same request ID.
const SAVE_TIMEOUT_MS = 20_000;

/** A definite refusal from the flows route: 400/401/403 with `{ ok: false, error }` and an error with a name of ours (namedRefusal). Anything
 * else (a 5xx, a proxy page, a body of another shape) says nothing about whether the save committed, so it is treated as uncertain. */
function definiteRefusal(status: number, result: unknown): result is { ok: false; error: string } {
  return [400, 401, 403].includes(status) && typeof result === "object" && result !== null
    && (result as { ok?: unknown }).ok === false && namedRefusal((result as { error?: unknown }).error);
}

export type RecordMoneyProps = {
  /** May become empty after a save refreshes the page (the last owing lease paid off); the done view stays. */
  choices: readonly (RecordMoneyChoice | OwnerRecordMoneyChoice)[];
  /** MGT-151-AC7: leases that still owe something after a sent 退租結算. That money is recorded there, never on a bill here. */
  topups?: readonly OpenTopup[];
  /** The open top-ups could not be read: the line that says so, and the way to try again. */
  unread?: { line: React.ReactNode; retryHref: string };
  today: string;
  initialLeaseId?: string | null;
  cancelHref: string;
  endpoint: string;
};

/** What the form knows and does, the same for the 3.0 and the 4.0 markup. */
export function useRecordMoney({ choices, topups = [], today, initialLeaseId, endpoint }: Omit<RecordMoneyProps, "cancelHref" | "unread">) {
  const router = useRouter();
  const settlementOnly = topups.filter(row => !choices.some(choice => choice.leaseId === row.leaseId));
  const known = [...choices, ...settlementOnly];
  const [leaseId, setLeaseId] = useState(() => known.find(choice => choice.leaseId === initialLeaseId)?.leaseId ?? known[0]?.leaseId ?? "");
  const [amount, setAmount] = useState("");
  const [paidOn, setPaidOn] = useState(today);
  const [method, setMethod] = useState<"cash" | "bank_transfer">("cash");
  const [last5, setLast5] = useState("");
  const [reference, setReference] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Payload | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [done, setDone] = useState<{ message: string; who: string; remainder: number; paid: number; currency: string; late: LateMoney | null } | "same" | null>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  // On a phone the line sits below the fold: bring it into view and announce it.
  useEffect(() => { if (error) { alertRef.current?.scrollIntoView?.({ block: "center" }); alertRef.current?.focus({ preventScroll: true }); } }, [error]);
  // A save refreshes the choices: a lease that was paid off disappears. Outside a pending attempt (whose payload is
  // frozen) the selection follows the refreshed list, so 「再記一筆」 never leaves 儲存 stuck on a vanished lease.
  useEffect(() => {
    if (!review && pending === null && !choices.some(choice => choice.leaseId === leaseId) && !topups.some(row => row.leaseId === leaseId)) setLeaseId(choices[0]?.leaseId ?? topups[0]?.leaseId ?? "");
  }, [choices, topups, leaseId, pending, review]);
  const lease = choices.find(choice => choice.leaseId === leaseId), topup = topups.find(row => row.leaseId === leaseId);
  // MGT-226: the reports of this lease that the person said are another payment. Null: the question still stands before the
  // fields. A report that arrives later is asked about in place of 儲存, so nothing typed is lost.
  const reports = lease?.reports ?? [];
  const [answered, setAnswered] = useState<{ leaseId: string; ids: string[] } | null>(null);
  const seen = answered?.leaseId === leaseId ? answered.ids : reports.length ? null : [];
  const unseen = pending === null && reports.some(report => !seen?.includes(report.id));
  const other = () => { setAnswered({ leaseId, ids: reports.map(report => report.id) }); setError(""); };
  // Once the fields are open on a lease without a report, they stay open when one arrives.
  useEffect(() => { if (answered?.leaseId !== leaseId && lease && !reports.length) setAnswered({ leaseId, ids: [] }); }, [answered, lease, leaseId, reports.length]);
  // MGT-226-AC10: money that already counts and may be what was typed. Another tenant, amount or date: the question and its answer go.
  const typed = `${leaseId}|${Number(amount)}|${paidOn}`;
  const [maybe, setMaybe] = useState<{ typed: string; question: RecordingQuestion; other: boolean } | null>(null);
  const recorded = maybe?.typed === typed ? maybe : null, asks = pending === null && recorded !== null && !recorded.other;
  const owner = lease && "ownerContactId" in lease ? lease : null;
  const needsLast5 = method === "bank_transfer" && lease?.currency === "TWD";

  function reset() {
    if (!known.some(choice => choice.leaseId === leaseId)) setLeaseId(known[0]?.leaseId ?? "");
    setAmount(""); setPaidOn(today); setMethod("cash"); setLast5(""); setReference("");
    setRequestId(crypto.randomUUID()); setError(""); setDone(null); setPending(null); setAnswered(null); setMaybe(null);
  }

  // One attempt = one payload + request id. After an UNCERTAIN failure (no readable answer: the save may have committed)
  // the attempt stays pending: the inputs freeze and 「再試一次」 replays exactly that payload and id, which the B-010
  // replay answers with the original payment if it landed. Only a definite answer for that same payload releases it.
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lease || unseen || asks || review || inFlight.current) return;
    const payload: Payload = pending ?? { leaseId, amountMajor: Number(amount), paidOn, method, last5: method === "cash" ? "" : last5.trim(), reference, requestId, ...(seen?.length ? { reportsShown: seen } : {}), ...(recorded?.other ? { recordedShown: recorded.question.shown } : {}) };
    if (owner && !pending) {
      if (!(payload.amountMajor > 0) || !paidOn) return setError(c.errors["errors.amount"]);
      if (Math.round(payload.amountMajor * 100) > owner.balanceMinor) return setError(c.errors["errors.amountTooHigh"]);
      if (paidOn > today) return setError(c.errors["errors.paidFuture"]);
      if (payload.last5 && !/^\d{5}$/.test(payload.last5)) return setError(c.errors["errors.last5"]);
      // MGT-244-AC2, AC7: the dialog keeps the exact choice and fields it showed, even across a refresh.
      setError("");
      setReview({ lease: owner, payload: { ...payload, proxyOwnerConfirmed: true, proxyOwnerContactId: owner.ownerContactId,
        proxyPayeeBankAccountId: owner.payeeBankAccountId } });
      return;
    }
    return save(payload, lease);
  }

  async function save(payload: Payload, chosen: RecordMoneyChoice | OwnerRecordMoneyChoice) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true); setError("");
    try {
      let result: unknown, status = 0;
      // Only the time ends the wait: a save goes on when the page is left.
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), SAVE_TIMEOUT_MS);
      try {
        const response = await fetch(endpoint, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: controller.signal,
        });
        status = response.status;
        result = await response.json();
      } catch {
        result = undefined;
      } finally {
        clearTimeout(timer);
      }
      const saved = status >= 200 && status < 300 && typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === true;
      if (!saved) {
        if (!definiteRefusal(status, result)) {
          // No readable answer: the save may have committed. Keep this exact attempt pending (frozen) for 「再試一次」.
          setPending(payload); setError(unknownResult);
          return;
        }
        // A first try that is refused rolled back (with payment_results_v2 ON nothing runs after the commit), so a
        // corrected try is a new request. A refused REPLAY of an uncertain attempt proves nothing landed only when the
        // refusal comes from the payload itself or after the replay lookup (PROVES_NOT_RECORDED); anything else (e.g. a
        // transient failure before the lookup) keeps the attempt pending and the inputs frozen (Codex astra review r2).
        const question = result.error !== "errors.paymentMaybeRecorded" ? null
          : await recordingQuestionAction({ leaseId: payload.leaseId, amountMajor: payload.amountMajor, paidOn: payload.paidOn }).catch(() => null);
        if (question) setMaybe({ typed: `${payload.leaseId}|${payload.amountMajor}|${payload.paidOn}`, question, other: false });
        const unproven = pending !== null && !PROVES_NOT_RECORDED.has(result.error);
        if (!question) setError(unproven && !(result.error in c.errors) ? unknownResult : errorLine(result.error));
        if (unproven) return;
        setPending(null); setRequestId(crypto.randomUUID());
        if (review && result.error === "errors.proxyCollectorChanged") {
          setReview({ ...review, changed: true }); setError(ownerPaymentCopy("zh-TW").changed);
          return;
        }
        setReview(null);
        if (result.error === "errors.paymentReportWaiting") router.refresh(); // Brings the report that arrived meanwhile.
        return;
      }
      setPending(null);
      setReview(null);
      const minor = Math.round(payload.amountMajor * 100);
      // MGT-200-AC1: the month is fixed by the save, and can be a later one than the note under the date said.
      const { reportMonth: month, reportStart: start } = (result as { result?: { reportMonth?: unknown; reportStart?: unknown } }).result ?? {};
      const message = payload.proxyOwnerConfirmed && "ownerName" in chosen ? proxy.proxyDone.replace("{屋主}", () => chosen.ownerName) : c.done;
      setDone({ message, who: optionLabel({ ...chosen, ended: undefined }), remainder: chosen.balanceMinor - minor, paid: chosen.paidMinor + minor, currency: chosen.currency,
        late: typeof month === "string" ? { day: payload.paidOn, month, start: typeof start === "string" ? start : null } : null });
      router.refresh();
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }
  /** Another tenant: a new request, and the answers given about the last one are gone. */
  function choose(id: string) {
    setLeaseId(id); setRequestId(crypto.randomUUID()); setLast5(""); setError(""); setAnswered(null);
  }

  const dialog = review && {
    ...review, title: review.lease.tenant ? `${proxy.proxyTitle}．${review.lease.tenant}` : proxy.proxyTitle,
    saving, retry: !!pending, busy: saving || !!pending, error, alertRef,
    cancel: () => { if (!inFlight.current && !pending) { setReview(null); setError(""); } },
    confirm: () => { if (!review.changed) return save(pending ?? review.payload, review.lease); },
  };
  const ownerLine = owner && c.direct.replace("{屋主}", () => owner.ownerName);
  return { owner, ownerLine, dialog, known, settlementOnly, topup, lease, leaseId, choose, amount, setAmount, paidOn, setPaidOn, method, setMethod, last5, setLast5, needsLast5, reference, setReference, reports, seen, unseen, other,
    recorded, asks, setMaybe, saving, pending, error, alertRef, done, setDone, reset, submit };
}

/** The dialog opens on its first button: an Enter key still held from the form must not confirm it unread.
 * MGT-244-AC4: the last part of the first bill is the deposit. Nothing about the rent payee decides custody. */
export function OwnerReview({ dialog, v4 = false }: { dialog: NonNullable<ReturnType<typeof useRecordMoney>["dialog"]>; v4?: boolean }) {
  const { lease, payload, saving, busy, error, alertRef, confirm, cancel, changed, retry } = dialog;
  const minor = Math.round(payload.amountMajor * 100);
  const deposit = ownerDepositPart(lease, minor);
  const rows = [
    [makeT("zh-TW")("i_owner"), lease.ownerName], [panel.amount, money(minor, lease.currency)],
    [c.receivedOn, payload.paidOn], [c.method, payload.method === "cash" ? c.cash : c.transfer],
  ];
  if (payload.method === "bank_transfer" && lease.currency === "TWD") rows.push([panel.last5, payload.last5 || tenantOverviewCopy.absent]);
  if (payload.reference) rows.push([panel.note, payload.reference]);
  return <>
    <p className={v4 ? "b4-note" : "v3-ops-note v3-proxy-note"}>{proxy.proxyNote}</p>
    <dl className={v4 ? "b4-facts" : "v3-ops-kv"}>{rows.map(([label, value]) => {
      const pair = <><dt>{label}</dt><dd>{value}</dd></>;
      return v4 ? <div key={label}>{pair}</div> : <React.Fragment key={label}>{pair}</React.Fragment>;
    })}</dl>
    {deposit ? <div className={v4 ? "b4-note" : "v3-ops-note"}>
      <p>{(deposit.byHand ? c.depositByHand : deposit.custodian === "owner" ? c.ownerDeposit : c.companyDeposit).replace("{amount}", money(deposit.amountMinor, lease.currency))}</p>
      {deposit.custodian === "company" && <p>{c.recoverDeposit}</p>}
    </div> : null}
    <p>{c.check}</p>
    {error && <p role="alert" className={v4 ? "b4-note danger" : "v3-ops-fail"} ref={alertRef} tabIndex={-1}>{error}</p>}
    <div className={v4 ? "b4-record-end" : "v3-ops-drawer-foot"}>
      <button type="button" className={v4 ? "b4-btn pri" : "btn pri"} disabled={saving || changed} onKeyDown={event => { if (event.repeat) event.preventDefault(); }} onClick={confirm}>{retry ? c.retry : panel.proxyConfirm}</button>
      <button type="button" className={v4 ? "b4-btn" : "btn txt"} disabled={busy} data-ops-close="" onClick={cancel}>{panel.cancel}</button>
    </div>
  </>;
}

export function RecordMoneyForm({ cancelHref, unread, ...props }: RecordMoneyProps) {
  const { choices } = props, partial = moneyPageCopy("zh-TW"), owed = openTopupCopy("zh-TW");
  const { owner, ownerLine, dialog, known, settlementOnly, topup, lease, leaseId, choose, amount, setAmount, paidOn, setPaidOn, method, setMethod, last5, setLast5, needsLast5, reference, setReference, reports, seen, unseen, other,
    recorded, asks, setMaybe, saving, pending, error, alertRef, done, setDone, reset, submit } = useRecordMoney(props);

  return <>
    <link rel="stylesheet" href="/brand/v3/record-money.css" />
    {done === "same" ? <section className="v3-record-money" aria-live="polite">
      <p data-testid="not-recorded-again">{mgt226Copy("zh-TW").notAgain}</p>
      <button className="btn pri" type="button" onClick={reset}>{c.again}</button>
      <a className="v3-record-link" href={cancelHref}>{c.back}</a>
    </section> : done ? <section className="v3-record-money" aria-live="polite">
      {/* The save is confirmed on both done states; a remainder adds 部分已繳 under it (CoS 12/05). */}
      <p>{done.message}</p>
      {done.late ? <p data-testid="payment-month-saved">{lateMoneyText("zh-TW", "saved", done.late)}</p> : null}
      {done.remainder > 0 ? <>
        <div><ManagerStatusTag status={partial.partial}>{partial.partial}</ManagerStatusTag></div>
        <p>{partial.partialAmounts.replace("{paid}", money(done.paid, done.currency)).replace("{balance}", money(done.remainder, done.currency))}</p>
      </> : null}
      <button className="btn pri" type="button" onClick={reset}>{c.again}</button>
      <a className="v3-record-link" href={cancelHref}>{c.back}</a>
    </section> : !known.length ? unread ? <div className="v3-record-money" data-testid="record-money-unread"><p role="alert">{c.unavailable}</p><a className="v3-record-link" href={unread.retryHref}>{c.retry}</a></div>
      : <p data-testid="record-money-empty">{c.empty}</p> : <form className="v3-record-money" onSubmit={submit}>
      <fieldset className="v3-record-fields" disabled={saving || pending !== null}>
        <label>{c.tenant}
          <select required value={leaseId} onChange={event => choose(event.target.value)}>
            {choices.map(choice => <option key={choice.leaseId} value={choice.leaseId}>{optionLabel(choice)}</option>)}
            {settlementOnly.length ? <optgroup label={owed.list}>{settlementOnly.map(row => <option key={row.leaseId} value={row.leaseId}>{optionLabel(row)}</option>)}</optgroup> : null}
          </select>
        </label>
        {ownerLine && <p>{ownerLine}</p>}
        {unread?.line}
        {topup ? <div data-testid="record-money-topup"><p>{(lease ? owed.withBills : owed.noBill).replace("{amount}", topupMoney(topup.amountMinor, topup.currency, topup.minorUnit))}</p>
          <a className="v3-record-link" href={`/m/leases/${topup.leaseId}?tab=settlement`}>{owed.go}</a></div> : null}
        {!lease && topup ? null : seen === null ? <WaitingReports locale="zh-TW" reports={reports} onOther={other} /> : <>
        {lease && <p className="v3-record-balance">{c.balance.replace("{money}", money(lease.balanceMinor, lease.currency))}</p>}
        <label>{c.amount}<input required type="number" inputMode="decimal" min="0.01" step="0.01" value={amount} onChange={event => setAmount(event.target.value)} /></label>
        <label>{c.date}<input required type="date" value={paidOn} onChange={event => setPaidOn(event.target.value)} /></label>
        {lease ? <PaymentMonthNote locale="zh-TW" of={{ leaseId: lease.leaseId }} day={paidOn} /> : null}
        <fieldset className="v3-record-method"><legend>{c.method}</legend>
          <label><input type="radio" name="method" checked={method === "cash"} onChange={() => setMethod("cash")} />{c.cash}</label>
          <label><input type="radio" name="method" checked={method === "bank_transfer"} onChange={() => setMethod("bank_transfer")} />{c.transfer}</label>
        </fieldset>
        {needsLast5 && <label>{c.last5}<input required={!owner} inputMode="numeric" maxLength={5} pattern="[0-9]{5}" value={last5} onChange={event => setLast5(event.target.value)} /></label>}
        <label>{c.reference}<textarea value={reference} onChange={event => setReference(event.target.value)} /></label>
        {unseen ? <WaitingReports locale="zh-TW" reports={reports.filter(report => !seen.includes(report.id))} onOther={other} />
          : asks && recorded ? <MaybeRecorded key={recorded.question.shown} locale="zh-TW" question={recorded.question} onSame={() => setDone("same")} onOther={() => setMaybe({ ...recorded, other: true })} />
          : <>{reports.length > 0 && <StillWaiting locale="zh-TW" />}<button className="btn pri" type="submit" disabled={saving || !lease}>{owner ? c.next : c.submit}</button></>}
        </>}
      </fieldset>
      {!dialog && error && !unseen && !asks && <><p role="alert" ref={alertRef} tabIndex={-1}>{error}</p><button className="v3-record-link" type="submit" disabled={saving || !lease}>{c.retry}</button></>}
      <a className="v3-record-link" href={cancelHref}>{c.cancel}</a>
    </form>}
    {dialog && <><link rel="stylesheet" href="/brand/v3/ops-drawer.css" />
      <OpsDrawer titleId="record-owner-title" testId="record-owner">
        <div className="v3-ops-drawer-head"><h2 id="record-owner-title">{dialog.title}</h2></div>
        <OwnerReview dialog={dialog} />
      </OpsDrawer></>}
  </>;
}
