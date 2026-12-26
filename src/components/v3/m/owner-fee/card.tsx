"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../../../i18n";
import { ownerFeeCopy, ownerFeeMonth, ownerFeeSetting } from "../../../../i18n/lanes/brand-v3-owner-fee";
import type { OwnerFeeView } from "../../../../server/owner-fee";
import type { OwnerFeeResult } from "../../../../server/owner-fee-actions";
import type { FeeField, OwnerFeeKind } from "../../../../server/owner-fee-rules";
import { CustodianStyles } from "../custodian/loading";

type Input = { ownerId: string; kind: string; percent: string; amount: string; month: string };
type Drafts = { percent: string; fixed: string; both: { percent: string; amount: string } };
export const feeChoices = ["percent", "fixed", "both", "none"] as const;
export type OwnerFeeProps = { locale: Locale; ownerId: string; view: OwnerFeeView; report?: string; save: (input: Input) => Promise<OwnerFeeResult>; onResult?: (input: Input, result: OwnerFeeResult, drafts: Drafts) => void; last?: LastSave };
type Problem = Exclude<OwnerFeeResult, { ok: true }>["reason"];
/** The previous save of this visit: `reason` null when it was stored. */
export type LastSave = { input: Input; reason: Problem | null; fields?: FeeField[]; drafts?: Drafts };

/** Back to the report that asked for the setting (MGT-197-AC5); this page again when something is stored or the months changed; else nothing. */
export const afterSave = (result: OwnerFeeResult, report?: string) => result.ok ? (report ? "report" : "refresh") : result.reason === "month" ? "refresh" : "stay";

/** The form behind the setting, for both looks: what is typed, the one save in flight and its answer. */
export function useOwnerFee({ ownerId, view, report, save, onResult, last }: Omit<OwnerFeeProps, "locale">) {
  const busyRef = useRef(false);
  // What wasn't stored stays in the form; after a save the form shows what is stored. The chosen month stays either way.
  const kept = last?.reason ? last.input : view.setting;
  const [kind, setKind] = useState<OwnerFeeKind | "">((kept?.kind ?? "") as OwnerFeeKind | "");
  const [drafts, setDrafts] = useState<Drafts>(() => last?.reason && last.drafts ? last.drafts : {
    percent: kept?.kind === "percent" ? kept.percent : "",
    fixed: kept?.kind === "fixed" ? kept.amount : "",
    both: kept?.kind === "both" ? { percent: kept.percent, amount: kept.amount } : { percent: "", amount: "" },
  });
  const percent = kind === "both" ? drafts.both.percent : kind === "percent" ? drafts.percent : "";
  const amount = kind === "both" ? drafts.both.amount : kind === "fixed" ? drafts.fixed : "";
  const [month, setMonth] = useState(view.months ? [last?.input.month, report].find(value => value && view.months!.includes(value)) ?? view.months.at(-1)! : "");
  const [busy, setBusy] = useState(false), [saved, setSaved] = useState(last?.reason === null);
  const [problems, setProblems] = useState<Problem[]>(last?.fields ?? (last?.reason ? [last.reason] : []));
  const form = useRef<HTMLFormElement>(null);
  const focus = useRef(true);
  useEffect(() => {
    if (!busy && focus.current && problems.length) {
      form.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus();
      focus.current = false;
    }
  }, [busy, problems]);
  const edit = (change: () => void, field?: FeeField) => {
    change();
    setProblems(old => field ? old.filter(p => (p === "percent" || p === "amount") && p !== field) : []);
    setSaved(false);
  };
  const changeField = (field: FeeField, value: string) => edit(() => {
    setDrafts(old => kind === "both" ? { ...old, both: { ...old.both, [field]: value } }
      : { ...old, [field === "percent" ? "percent" : "fixed"]: value });
  }, field);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setProblems([]); focus.current = true; setSaved(false);
    try {
      const input = { ownerId, kind, percent, amount, month }, result = await save(input);
      if (result.ok) setSaved(true); else setProblems("fields" in result && result.fields ? result.fields : [result.reason]);
      onResult?.(input, result, drafts);
    } catch { setProblems(["failed"]); } finally { busyRef.current = false; setBusy(false); }
  }
  return { kind, percent, amount, month, busy, problem: problems[0], invalid: (name: FeeField) => problems.includes(name), form, saved, submit,
    setKind: (value: OwnerFeeKind) => edit(() => setKind(value)), setPercent: (value: string) => changeField("percent", value),
    setAmount: (value: string) => changeField("amount", value), setMonth: (value: string) => edit(() => setMonth(value)) };
}

/** What the page says about the setting, for both looks. */
export function ownerFeeWords(locale: Locale, view: OwnerFeeView, month: string) {
  const c = ownerFeeCopy(locale), until = view.lastMonth?.[month], named = (value: string) => ownerFeeMonth(locale, c.monthOption, value);
  const through = !until ? "" : c.only.replace("{period}", until === month ? named(month) : c.period.replace("{start}", named(month)).replace("{end}", named(until)));
  return {
    // Other modes keep their stored name.
    current: !view.setting ? c.unset
      : view.setting.kind === null || !view.canEdit ? view.setting.kind === "percent" ? `${c.percent} ${view.setting.percent}%` : view.setting.kind === "fixed" ? `${c.fixed} ${view.currency.trim()} ${view.setting.amount}`
        : view.setting.kind === "both" ? ownerFeeSetting(locale, view.setting.percent, `${view.currency.trim()} ${view.setting.amount}`)
        : view.setting.kind === "none" ? c.none : view.setting.label : null,
    // The note under the form says the same month already, unless another month is chosen there.
    later: view.startsLater && !(view.canEdit && month === view.startsLater) ? ownerFeeMonth(locale, c.appliesFrom, view.startsLater) : null,
    applies: view.months ? ownerFeeMonth(locale, c.appliesFrom, month) + through : c.appliesAll,
  };
}

/** MGT-197-AC1…AC4: the owner's one fee setting. Nothing is chosen for them. */
export function OwnerFeeCard({ locale, ownerId, view, report, save, onResult, last }: OwnerFeeProps) {
  const c = ownerFeeCopy(locale), id = useId();
  const { kind, percent, amount, month, busy, problem, invalid, form, saved, submit, setKind, setPercent, setAmount, setMonth } = useOwnerFee({ ownerId, view, report, save, onResult, last });
  const error = problem === "choose" ? c.choose : problem === "month" || problem === "failed" ? c.failed : "";
  const field = (name: "percent" | "amount", label: string, value: string, set: (value: string) => void) => <div className="fg">
    <label className="f" htmlFor={`${id}-${name}`}>{label}</label>
    <input className="inp" id={`${id}-${name}`} name={name} inputMode="decimal" autoComplete="off" value={value} disabled={busy}
      required={kind === "both"} aria-invalid={invalid(name) || undefined} aria-describedby={invalid(name) ? `${id}-${name}-error` : undefined}
      onChange={event => set(event.target.value)} />
    {invalid(name) && <p id={`${id}-${name}-error`} className="v3-custodian-error" role="alert">
      {name === "percent" ? c.percentError : kind === "both" ? c.wholeError : c.amountError}</p>}
  </div>;
  const { current, later, applies } = ownerFeeWords(locale, view, month);
  return <><CustodianStyles /><section id="management-fee" className="card v3-custodian" data-testid="owner-fee"><h2>{c.title}</h2>
    {current !== null && <p>{current}</p>}{later && <p className="v3-custodian-note">{later}</p>}
    {!view.canEdit ? <p className="muted">{c.readOnly}</p> : <form ref={form} className="v3-custodian" style={{ padding: 0 }} onSubmit={submit} noValidate>
      <fieldset className="v3-custodian-choices" aria-label={c.title} disabled={busy}>
        {feeChoices.map(option => <React.Fragment key={option}>
          <label className="v3-custodian-choice" data-selected={kind === option}>
            <input type="radio" name={`${id}-kind`} value={option} checked={kind === option} onChange={() => setKind(option)} />
            <span className="v3-custodian-choice-text"><b>{c[option]}</b><span className="v3-custodian-choice-desc">{c[`${option}Note`]}</span></span>
          </label>
          {kind === option && (option === "percent" || option === "both") && field("percent", c.percentField, percent, setPercent)}
          {kind === option && (option === "fixed" || option === "both") && field("amount", c.fixedField, amount, setAmount)}
        </React.Fragment>)}
      </fieldset>
      {view.months && <div className="fg"><label className="f" htmlFor={`${id}-month`}>{c.monthField}</label>
        <select className="inp" id={`${id}-month`} name="month" value={month} disabled={busy} onChange={event => setMonth(event.target.value)}>
          {view.months.map(value => <option key={value} value={value}>{ownerFeeMonth(locale, c.monthOption, value)}</option>)}
        </select></div>}
      <p className="v3-custodian-note">{applies}</p>
      {error && <p id={`${id}-error`} className="v3-custodian-error" role="alert">{error}</p>}
      {saved && <p role="status">{c.saved}</p>}
      <div className="v3-custodian-actions"><button type="submit" className="btn pri" disabled={busy} aria-busy={busy}>{c.save}</button></div>
    </form>}
  </section></>;
}
