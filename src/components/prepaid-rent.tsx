"use client";

import React, { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { makeT, type Locale } from "@/i18n";
import { errorText } from "@/i18n/errors";
import { j32Copy } from "@/i18n/lanes/brand-v3-j32";
import { lateMoneyText, type LateMoney } from "@/i18n/lanes/brand-v3-late-payment";
import { mgt226Copy } from "@/i18n/lanes/brand-v3-mgt226";
import { prepaidCopy, prepaidDate, prepaidMonth, prepaidText as fill } from "@/i18n/lanes/brand-v3-prepaid-rent";
import { recordMoneyCopy } from "@/i18n/lanes/brand-v3-record-money";
import { reportHref } from "@/lib/report-href";
import { displaySampleName } from "@/sample-name";
import { moneyLabel } from "@/server/format";
import type { PrepaidBlocked, PrepaidInput, PrepaidLease, PrepaidRead, PrepaidResult, PrepaidWhy } from "@/server/prepaid-rent";
import { checkPrepaidAction, samePrepaidAction, savePrepaidAction } from "@/server/prepaid-rent-actions";
import { electricityFrom } from "@/server/prepaid-rent-rules";
import type { RecordingQuestion } from "@/server/recording-question";
import { isNextRedirect } from "./submit-once";
import { excludedText, reasonText } from "./v3/m/money/full-bills";
import { PaymentMonthNote } from "./v3/m/money/payment-month-note";
import { OpsDrawer } from "./v3/m/ops-drawer";
import { SheetV4 } from "./v4/sheet";
import { MaybeRecorded } from "./waiting-reports";

/** The labels 「記錄收到的錢」 has in Chinese only. */
const labels = (locale: Locale) => locale === "zh-TW" ? recordMoneyCopy : { ...recordMoneyCopy, tenant: "Tenant", amount: "Amount (required)", date: "Date received (required)", method: "Method",
  cash: "Cash", transfer: "Bank transfer", last5: "Last five digits", reference: "Note (optional)" };
const refusal = (locale: Locale, key: string) => locale === "zh-TW" && Object.hasOwn(recordMoneyCopy.errors, key) ? recordMoneyCopy.errors[key as keyof typeof recordMoneyCopy.errors] : errorText(makeT(locale), key);

/** The reason 「帳單預覽」 gives for a month it can't bill, or for a part it wants checked first. */
function monthReason(locale: Locale, { reason, item }: PrepaidBlocked) {
  const text = item ? excludedText([item], j32Copy(locale), false) : reasonText({ reason } as Parameters<typeof reasonText>[0], locale) ?? "";
  return /[。.]$/.test(text) ? text : text + (locale === "en" ? "." : "。");
}
const cannot = (locale: Locale, no: PrepaidBlocked) =>
  fill(prepaidCopy(locale).month, { month: prepaidMonth(locale, no.month) }) + prepaidCopy(locale).space + monthReason(locale, no);

type Known = Extract<PrepaidWhy, { why: string }>;
/** AC7: why nothing can be made for this lease, in place of the form. */
function WhyNot({ no, leaseId, panel, locale, v4 }: { no: Known; leaseId: string; panel: boolean; locale: Locale; v4: boolean }) {
  const c = prepaidCopy(locale), link = v4 ? "b4-lk" : "v3-record-link";
  const say = no.why === "owner" ? c.owner : no.why === "moveOut" ? c.moveOut : no.why === "report" ? c.report : no.why === "noMonth" ? fill(c.noMonth, { date: prepaidDate(no.endDate) })
    : no.why === "credit" ? fill(c.credit, { amount: moneyLabel(no.amountMinor, no.currency, locale) }) : no.why === "between" ? fill(c.between, { month: prepaidMonth(locale, no.month) }) : no.why === "month" ? cannot(locale, no) : errorText(makeT(locale), "errors.notFound");
  return <div className={v4 ? "b4-form" : undefined} data-testid="prepaid-not" data-why={no.why}><p className={v4 ? "b4-say" : undefined}>{say}</p>
    {no.why === "report" ? <a className={link} href={reportHref(panel, no.paymentId)}>{c.viewReport}</a> : no.why === "noMonth" ? <a className={link} href={`/m/leases/${leaseId}`}>{c.viewLease}</a> : null}</div>;
}

type Payload = PrepaidInput;
type Review = { payload: Payload; bills: number; rests: { month: string | null; restMinor: string }[] };
type Done = { bills: number; amount: string; late: LateMoney | null } | "same";
type Field = "amount" | "date" | "last5";
/** Where a refusal stands: at its field, above the bills when they are what changed, otherwise beside the button. */
type Place = Field | "bills";
const FIELD: Record<string, Field> = { "errors.amount": "amount", "errors.date": "date", "errors.paidFuture": "date", "errors.last5": "last5" };
export type PrepaidRentProps = {
  locale: Locale; v4: boolean; leases: readonly PrepaidLease[]; read: PrepaidRead | null; leaseId: string; cancelHref: string;
  /** The page's own address without a lease; the chosen one is added. */ from: string;
  /** Reports open in the panel of the money page. */ panel: boolean;
};

/** Another lease is another form: nothing typed for one tenant is kept for the next. */
export const PrepaidRent = (props: PrepaidRentProps) => <Prepaid key={props.leaseId} {...props} />;

function Prepaid({ locale, v4, leases, read, leaseId, cancelHref, from, panel }: PrepaidRentProps) {
  const c = prepaidCopy(locale), l = labels(locale), router = useRouter(), id = useId(), form = read?.state === "ready" ? read : null;
  const [until, setUntil] = useState(""), [amount, setAmount] = useState(""), [paidOn, setPaidOn] = useState(form?.today ?? ""), [method, setMethod] = useState<"cash" | "bank_transfer">("bank_transfer");
  const [last5, setLast5] = useState(""), [reference, setReference] = useState(""), [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false), inFlight = useRef(false), alertRef = useRef<HTMLParagraphElement>(null);
  const [problem, setProblem] = useState<{ text: string; at?: Place } | null>(null), [no, setNo] = useState<PrepaidWhy | null>(null);
  const [review, setReview] = useState<Review | null>(null), [unsure, setUnsure] = useState(false), [done, setDone] = useState<Done | null>(null);
  useEffect(() => { if (problem) { alertRef.current?.scrollIntoView?.({ block: "center" }); alertRef.current?.focus({ preventScroll: true }); } }, [problem]);

  const at = form ? form.months.findIndex(month => month.month === until) : -1, chosen = at < 0 ? null : form!.months[at];
  const money = (minor: string) => moneyLabel(minor, form?.currency ?? "TWD", locale), monthOf = (month: string) => prepaidMonth(locale, month);
  const whole = form?.currency === "TWD" && Number(chosen?.dueMinor ?? 0) % 100 === 0; // Whole NT$, unless the bills themselves have cents.
  const needsLast5 = method === "bank_transfer" && form?.currency === "TWD";
  // MGT-226-AC10: another month, amount or date is another payment, so the question and its answer go.
  const typed = `${until}|${Number(amount)}|${paidOn}`;
  const [maybe, setMaybe] = useState<{ typed: string; question: RecordingQuestion; other: boolean } | null>(null);
  const recorded = maybe?.typed === typed ? maybe : null, asks = recorded !== null && !recorded.other;
  const payload = (): Payload => ({ leaseId, until, amountMajor: Number(amount), paidOn, method, last5: needsLast5 ? last5.trim() : "", reference, requestId, shown: chosen!.shown,
    ...(recorded?.other ? { recordedShown: recorded.question.shown } : {}) });

  /** One press at a time. No answer at all: null. */
  async function ask(act: (input: Payload) => Promise<PrepaidResult>, input: Payload): Promise<PrepaidResult | null> {
    if (inFlight.current) return null;
    inFlight.current = true; setBusy(true); setProblem(null);
    try { return await act(input); } catch (error) { if (isNextRedirect(error)) throw error; return { ok: false, error: "unknown" }; } finally { inFlight.current = false; setBusy(false); }
  }
  /** Nothing was written: say why, and keep what was typed. */
  function refused(result: Extract<PrepaidResult, { ok: false }>, input: Payload) {
    setReview(null); setUnsure(false); setRequestId(crypto.randomUUID());
    if (result.error === "no") return setNo(result.no);
    if (result.error === "question") return setMaybe({ typed: `${input.until}|${input.amountMajor}|${input.paidOn}`, question: result.question, other: false });
    if (result.error === "flow") return setProblem({ text: refusal(locale, result.key), at: FIELD[result.key] });
    if (result.error === "changed") { router.refresh(); return setProblem({ text: c.changed, at: "bills" }); }
    if (result.error === "high") return setProblem({ text: fill(c.high, { month: monthOf(input.until), total: money(chosen?.dueMinor ?? "0") }), at: "amount" });
    if (result.error === "low" || result.error === "whole") return setProblem({ text: c[result.error], at: "amount" });
    setProblem({ text: c.failed });
  }
  async function next(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chosen || asks || review) return;
    if (whole && !Number.isInteger(Number(amount))) return setProblem({ text: c.whole, at: "amount" });
    const input = payload(), result = await ask(checkPrepaidAction, input);
    if (!result) return;
    if (!result.ok) return refused(result, input);
    if (result.step === "check") setReview({ payload: input, bills: result.bills, rests: result.rests });
  }
  // Without an answer the press may have been saved. The same press again, with the same request, tells: it never records twice.
  async function save() {
    if (!review) return;
    const result = await ask(savePrepaidAction, review.payload);
    if (!result) return;
    if (!result.ok) {
      const still = result.error === "unknown" || (unsure && (result.error === "failed" || (result.error === "flow" && result.key === "errors.forbidden")));
      if (!still) return refused(result, review.payload);
      setUnsure(true); return setProblem({ text: c.unknown });
    }
    if (result.step !== "saved") return;
    setDone({ bills: result.bills, amount: money(String(Math.round(review.payload.amountMajor * 100))), late: result.reportMonth ? { day: review.payload.paidOn, month: result.reportMonth, start: result.reportStart } : null });
    setReview(null); setUnsure(false); router.refresh();
  }
  const same = async () => {
    const result = await samePrepaidAction({ ...payload(), recordedShown: recorded!.question.shown });
    return result.ok ? { ok: true as const } : { ok: false as const, reason: result.error === "changed" ? "changed" as const : "failed" as const };
  };

  const btn = v4 ? "b4-btn" : "btn", quiet = v4 ? "b4-lk" : "v3-record-link", note = v4 ? "b4-note" : undefined, say = v4 ? "b4-say" : undefined;
  const end = (label: string, button?: ReactNode) => v4 ? <div className="b4-record-end">{button}<a className={quiet} href={cancelHref}>{label}</a></div> : <>{button}<a className={quiet} href={cancelHref}>{label}</a></>;
  const box = (children: ReactNode) => <div className={v4 ? "b4-form" : "v3-record-money"} aria-live="polite">{children}</div>;
  if (done) return box(<>
    <p className={say} data-testid="prepaid-done">{done === "same" ? mgt226Copy(locale).notAgain : fill(c.done, { n: done.bills, amount: done.amount })}</p>
    {done !== "same" && done.late ? <p data-testid="payment-month-saved">{lateMoneyText(locale, "saved", done.late)}</p> : null}
    {end(c.back)}</>);

  const why = no ?? (read?.state === "no" ? read : null);
  // Rent that goes to the owner: the lease isn't in the list, so there is nothing to choose either.
  if (why?.why === "owner") return box(<><WhyNot no={why} leaseId={leaseId} panel={panel} locale={locale} v4={v4} />{end(c.back)}</>);
  const line = (field: Field) => problem?.at === field ? <span className={v4 ? "b4-err" : undefined} role="alert" id={`${id}-${field}`} ref={alertRef} tabIndex={-1}>{problem.text}</span> : null;
  const told = (field: Field) => problem?.at === field ? { "aria-invalid": true, "aria-describedby": `${id}-${field}` } as const : {};
  const field = (label: string, input: ReactNode, below?: ReactNode) => <div className={v4 ? "b4-record-field" : "v3-record-fields"}><label className={v4 ? "b4-f" : undefined}>{label}{input}</label>{below}</div>;
  // The last stop before bills that can't be taken back: whose they are and up to which month.
  const lease = leases.find(item => item.leaseId === leaseId), place = [lease?.propertyName, lease?.spaceLabel].map(name => displaySampleName(name ?? "")).filter(Boolean).join(" ");
  const who = lease?.tenant ? fill(c.who, { tenant: lease.tenant, place }) : place;
  const inp = v4 ? "b4-inp" : undefined, rows = chosen ? form!.months.slice(0, at + 1) : [];
  return <>
    <form className={v4 ? "b4-form" : "v3-record-money"} onSubmit={next} data-testid="prepaid-form">
      <fieldset className={v4 ? "b4-form" : "v3-record-fields"} disabled={busy || review !== null}>
        {field(l.tenant, <select className={inp} required value={leases.some(lease => lease.leaseId === leaseId) ? leaseId : ""} onChange={event => router.push(`${from}${from.includes("?") ? "&" : "?"}lease=${event.target.value}`, { scroll: false })}>
          <option value="" disabled>{makeT(locale)("i_choose")}</option>
          {leases.map(lease => <option key={lease.leaseId} value={lease.leaseId}>{[lease.tenant, displaySampleName(lease.spaceLabel), displaySampleName(lease.propertyName)].filter(Boolean).join("・")}</option>)}</select>)}
        {why ? <WhyNot no={why} leaseId={leaseId} panel={panel} locale={locale} v4={v4} /> : null}
        {form && !why ? <>
          {field(c.until, <select className={inp} required value={chosen ? until : ""} onChange={event => { setUntil(event.target.value); setProblem(null); }}>
            <option value="" disabled>{makeT(locale)("i_choose")}</option>
            {form.months.map(month => <option key={month.month} value={month.month}>{monthOf(month.month)}{locale === "zh-TW" ? " 月" : ""}</option>)}</select>,
          <>{form.latest ? <p className={v4 ? "b4-m" : undefined} data-testid="prepaid-latest">{fill(c.latest, { date: prepaidDate(form.endDate!), month: monthOf(form.latest) })}</p> : null}
            {form.blocked ? <p className={v4 ? "b4-m" : undefined} data-testid="prepaid-blocked">{cannot(locale, form.blocked)}</p> : null}</>)}
          {problem?.at === "bills" ? <p className={v4 ? "b4-note danger" : undefined} role="alert" ref={alertRef} tabIndex={-1} data-testid="prepaid-changed">{problem.text}</p> : null}
          {chosen ? <div className={v4 ? "b4-prepaid" : undefined} data-testid="prepaid-rows">
            {form.voided.length ? <p className={v4 ? "b4-m" : undefined} data-testid="prepaid-voided">{fill(c.voided, { month: form.voided.map(monthOf).join(c.join) })}</p> : null}
            <dl className={v4 ? "b4-facts" : "v3-prepaid-rows"}>
              {form.open.map((bill, i) => <div key={`open-${i}`} data-row="open"><dt>{fill(c.bill, { month: monthOf(bill.month) })}</dt><dd>{fill(c.left, { amount: money(bill.balanceMinor) })}</dd></div>)}
              {rows.map(month => <div key={month.month} data-row="new"><dt>{fill(c.bill, { month: monthOf(month.month) })} <span className={v4 ? "b4-m" : undefined}>{c.willMake}</span></dt><dd>{money(month.totalMinor)}</dd></div>)}
              <div data-row="total"><dt>{c.total}</dt><dd><b>{money(chosen.dueMinor)}</b></dd></div></dl></div> : null}
          {field(l.amount, <input className={inp} required type="number" inputMode={whole ? "numeric" : "decimal"} min="0.01" step="0.01" value={amount} {...told("amount")} onChange={event => setAmount(event.target.value)} />, line("amount"))}
          {field(l.date, <input className={inp} required type="date" max={form.today} value={paidOn} {...told("date")} onChange={event => setPaidOn(event.target.value)} />,
            <>{line("date")}<PaymentMonthNote locale={locale} of={{ leaseId }} day={paidOn} /></>)}
          {field(l.method, <select className={inp} value={method} onChange={event => setMethod(event.target.value === "cash" ? "cash" : "bank_transfer")}><option value="bank_transfer">{l.transfer}</option><option value="cash">{l.cash}</option></select>)}
          {needsLast5 ? field(l.last5, <input className={inp} required inputMode="numeric" maxLength={5} pattern="[0-9]{5}" value={last5} {...told("last5")} onChange={event => setLast5(event.target.value)} />, line("last5")) : null}
          {field(l.reference, <textarea className={inp} rows={1} value={reference} onChange={event => setReference(event.target.value)} />)}
          {asks ? <MaybeRecorded key={recorded.question.shown} locale={locale} question={recorded.question} ask={same} onSame={() => setDone("same")} onOther={() => setMaybe({ ...recorded, other: true })} /> : null}
        </> : null}
      </fieldset>
      {!review && !why && problem && !problem.at ? <p className={v4 ? "b4-note danger" : undefined} role="alert" ref={alertRef} tabIndex={-1}>{problem.text}</p> : null}
      {end(c.cancel, form && !why && !asks ? <button className={`${btn} pri`} type="submit" disabled={busy} aria-busy={busy || undefined}>{c.next}</button> : null)}
    </form>
    {review ? <Confirm title={c.confirm} close={c.cancel} v4={v4} busy={busy || unsure} cancel={() => { if (!inFlight.current && !unsure) { setReview(null); setProblem(null); } }}>
      <p className={say}>{fill(review.bills === 1 ? c.confirmOne : c.confirmText, { who, month: monthOf(review.payload.until), n: review.bills, amount: money(String(Math.round(review.payload.amountMajor * 100))), date: prepaidDate(review.payload.paidOn) })}</p>
      {review.rests.map((rest, i) => <p key={i} className={note} data-testid="prepaid-rest">{fill(c.rest, { month: monthOf(rest.month ?? review.payload.until), rest: money(rest.restMinor) })}</p>)}
      <p>{c.noVoid}</p>
      {form?.electricity ? <p data-testid="prepaid-electricity">{electricity(locale, electricityFrom(review.payload.until, form))}</p> : null}
      {problem ? <p className={v4 ? "b4-note danger" : "v3-ops-fail"} role="alert" ref={alertRef} tabIndex={-1}>{problem.text}</p> : null}
      <div className={v4 ? "b4-record-end" : "v3-ops-drawer-foot"}>
        <button type="button" className={`${btn} pri`} disabled={busy} aria-busy={busy || undefined} onKeyDown={event => { if (event.repeat) event.preventDefault(); }} onClick={save}>{unsure ? c.retry : c.save}</button>
        <button type="button" className={v4 ? btn : "btn txt"} disabled={busy || unsure} data-ops-close="" onClick={() => { setReview(null); setProblem(null); }}>{c.cancel}</button></div>
    </Confirm> : null}
  </>;
}
const electricity = (locale: Locale, from: string | null) => from ? fill(prepaidCopy(locale).electricity, { month: prepaidMonth(locale, from) }) : prepaidCopy(locale).electricityEnd;

/** AC10: a sheet on the phone, in both designs. */
function Confirm({ title, close, v4, busy, cancel, children }: { title: string; close: string; v4: boolean; busy: boolean; cancel: () => void; children: ReactNode }) {
  if (v4) return <SheetV4 title={title} close={close} back={{ cancel, busy }}>{children}</SheetV4>;
  return <><link rel="stylesheet" href="/brand/v3/ops-drawer.css" /><OpsDrawer titleId="prepaid-confirm-title" testId="prepaid-confirm">
    <div className="v3-ops-drawer-head"><h2 id="prepaid-confirm-title">{title}</h2></div>{children}</OpsDrawer></>;
}
