"use client";

import React, { useActionState, useEffect, useRef, useState } from "react";
import type { ExpenseCorrectStaffCopy } from "../../../../i18n/lanes/brand-v3-expense-correct-staff";
import type { CorrectState, SettleState } from "../../../../server/expense-correction-action";

type Choice = { value: "owner" | "manager"; label: string; effect?: string };
type Props = {
  copy: ExpenseCorrectStaffCopy; calculate: string; edit: string;
  /** 目前記錄為…; null for a bill that was never entered. */ now: string | null; initial: { amount: string; billTo: string };
  choices: Choice[]; expenseId: string; runId?: string; bill: boolean;
  action: (state: CorrectState, form: FormData) => Promise<CorrectState>;
  /** In the 4.0 look. The fields, steps and sentences are 3.0's. */ v4?: boolean;
};
const LOOK = { form: "card pad v3-expense-correct", panel: "v3-taipower-panel", facts: undefined as string | undefined, title: undefined as string | undefined, field: "fg", label: "f", input: "inp", hint: "small muted", quiet: "muted",
  wrong: "v3-taipower-missing", choices: "v3-taipower-choice", choice: undefined as string | undefined, go: "btn pri", other: "btn", end: "row", endStyle: { gap: 12, flexWrap: "wrap" } as React.CSSProperties | undefined };
const LOOK_V4: typeof LOOK = { form: "b4-form", panel: "b4-correct-panel", facts: "b4-facts", title: "b4-h2", field: "b4-record-field", label: "b4-f", input: "b4-inp", hint: "b4-help", quiet: "b4-m b4-line",
  wrong: "b4-err", choices: "b4-correct-choices", choice: "b4-ra", go: "b4-btn pri", other: "b4-btn", end: "b4-record-end", endStyle: undefined };

/** MGT-198-AC8f/AC8g: one form in two steps. Nothing is stored before 確認更正. */
export function CorrectForm({ copy: c, calculate, edit, now, initial, choices, expenseId, runId, bill, action, v4 }: Props) {
  const l = v4 ? LOOK_V4 : LOOK;
  const [state, send, pending] = useActionState(action, { typed: { ...initial, reason: "" }, attempt: 0 });
  const { typed, error, check } = state, alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) alert.current?.scrollIntoView({ block: "center" }); }, [error]);
  const beside = (at: "amount" | "reason" | "top" | "result") => error?.at === at ? <p ref={alert} id={`correct-${at}-error`} role="alert" className={l.wrong} data-testid={`correct-error-${at}`}>{error.text}</p> : null;
  const hidden = <><input type="hidden" name="expenseId" value={check?.expenseId ?? expenseId} /><input type="hidden" name="runId" value={runId ?? ""} /><input type="hidden" name="bill" value={bill ? "1" : ""} /></>;
  const payer = choices.find(choice => choice.value === typed.billTo);
  if (check) return <form action={send} className={l.form} aria-busy={pending} data-testid="correct-check">
    {hidden}
    <input type="hidden" name="amount" value={typed.amount} /><input type="hidden" name="billTo" value={typed.billTo} /><input type="hidden" name="reason" value={typed.reason} />
    <input type="hidden" name="token" value={check.token} /><input type="hidden" name="requestId" value={check.requestId} />
    <section className={l.panel}><dl className={l.facts}>
      {check.text.was && <div><dt>{c.was}</dt><dd>{check.text.was}</dd></div>}
      <div><dt>{c.amount}</dt><dd>{check.text.now}</dd></div>
      {typed.billTo !== initial.billTo && payer && <div><dt>{bill ? c.billPayer : c.bearer}</dt><dd>{payer.label}</dd></div>}
      <div><dt>{c.reason}</dt><dd>{typed.reason}</dd></div>
    </dl></section>
    <section className={l.panel} data-testid="correct-reports">
      <h3 className={l.title}>{c.panel}</h3>
      {check.text.counts && <p>{check.text.counts}</p>}
      {check.text.reports.map((report, index) => <div key={index} data-testid="correct-report">
        {report.owner && <h4>{report.owner}</h4>}
        <dl className={l.facts}>{report.rows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
        {report.notes.map(note => <p key={note}>{note}</p>)}
      </div>)}
    </section>
    <div className={l.end} style={l.endStyle}>
      <button className={l.go} name="intent" value="confirm" disabled={pending} data-testid="correct-confirm">{c.confirm}</button>
      <button className={l.other} name="intent" value="edit" disabled={pending} data-testid="correct-edit">{edit}</button>
    </div>
  </form>;
  const go = <button className={l.go} name="intent" value="calculate" disabled={pending} data-testid="correct-calculate">{calculate}</button>;
  return <form action={send} key={state.attempt} className={l.form} aria-busy={pending} data-testid="correct-form" noValidate>
    {hidden}
    {beside("top")}
    <div className={l.field}>
      <label className={l.label} htmlFor="correct-amount">{c.amount}</label>
      <input className={l.input} id="correct-amount" name="amount" inputMode="decimal" autoComplete="off" defaultValue={typed.amount} data-testid="correct-amount"
        aria-invalid={error?.at === "amount" || undefined} aria-describedby={[now ? "correct-now" : "", error?.at === "amount" ? "correct-amount-error" : ""].filter(Boolean).join(" ") || undefined} />
      {now && <p className={l.hint} id="correct-now">{now}</p>}
      {beside("amount")}
    </div>
    <fieldset className={l.choices} data-testid="correct-payer">
      <legend>{bill ? c.billPayer : c.bearer}</legend>
      {choices.map(choice => <label key={choice.value} className={l.choice}>
        <input type="radio" name="billTo" value={choice.value} defaultChecked={typed.billTo === choice.value} />
        <span><b>{choice.label}</b>{choice.effect && <span className={l.quiet}>{choice.effect}</span>}</span>
      </label>)}
    </fieldset>
    <div className={l.field}>
      <label className={l.label} htmlFor="correct-reason">{c.reason}</label>
      <textarea className={l.input} id="correct-reason" name="reason" rows={3} maxLength={500} defaultValue={typed.reason} data-testid="correct-reason"
        aria-invalid={error?.at === "reason" || undefined} aria-describedby={`correct-private${error?.at === "reason" ? " correct-reason-error" : ""}`} />
      <p className={l.hint} id="correct-private">{c.private}</p>
      {beside("reason")}
    </div>
    {v4 ? <div className={l.end}>{go}</div> : go}
    {beside("result")}
    {!runId && <p className={l.hint}>{c.otherField}</p>}
  </form>;
}

/** MGT-198-AC8i: the question, a date and a note, once. */
export function SettleCorrection({ copy: c, cancel, button, ask, amount, ids, expenseId, fields, today, action, onDone }: {
  copy: ExpenseCorrectStaffCopy; cancel: string; button: string; ask: string; amount: string; ids?: string[]; expenseId?: string; /** MGT-236-AC12: what the action needs instead of an expense. */ fields?: Record<string, string>; today: string;
  action: (state: SettleState, form: FormData) => Promise<SettleState>; onDone?: () => void;
}) {
  const [state, send, pending] = useActionState(async (previous: SettleState, form: FormData) => {
    const next = await action(previous, form);
    if (next?.done) onDone?.();
    return next;
  }, { attempt: 0, note: "", date: today });
  const dialog = useRef<HTMLDialogElement>(null), [requestId, setRequestId] = useState("");
  return <>
    <button type="button" className="btn pri" aria-haspopup="dialog" data-testid="settle-open" onClick={() => { setRequestId(crypto.randomUUID()); dialog.current?.showModal(); }}>{button}</button>
    <dialog ref={dialog} className="v3-esign-dialog" aria-label={ask} data-testid="settle-dialog" onCancel={event => { if (pending) event.preventDefault(); }}>
      <form action={send} key={state.attempt} aria-busy={pending} noValidate>
        <h2>{ask}</h2>
        <p>{c.only}</p>
        {fields ? Object.entries(fields).map(([name, value]) => <input type="hidden" key={name} name={name} value={value} />)
          : <><input type="hidden" name="expenseId" value={expenseId} /><input type="hidden" name="ids" value={ids?.join(",")} /></>}<input type="hidden" name="amount" value={amount} /><input type="hidden" name="requestId" value={requestId} />
        {state.error?.at === "top" && <p role="alert" className="v3-taipower-missing">{state.error.text}</p>}
        <div className="fg"><label className="f" htmlFor="settle-date">{c.date}</label><input className="inp" id="settle-date" type="date" name="date" defaultValue={state.date} max={today} required /></div>
        <div className="fg"><label className="f" htmlFor="settle-note">{c.note}</label>
          <input className="inp" id="settle-note" name="note" maxLength={500} placeholder={c.noteExample} defaultValue={state.note} data-testid="settle-note" aria-invalid={state.error?.at === "note" || undefined} />
          {state.error?.at === "note" && <p role="alert" className="v3-taipower-missing">{state.error.text}</p>}</div>
        <div className="v3-esign-actions">
          <button type="button" className="btn txt" disabled={pending} onClick={() => dialog.current?.close()}>{cancel}</button>
          <button type="submit" className="btn pri" disabled={pending || !requestId} data-testid="settle-save">{button}</button>
        </div>
      </form>
    </dialog>
  </>;
}
