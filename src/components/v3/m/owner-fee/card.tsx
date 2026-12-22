"use client";

import React, { useId, useRef, useState } from "react";
import type { Locale } from "../../../../i18n";
import { ownerFeeCopy, ownerFeeMonth } from "../../../../i18n/lanes/brand-v3-owner-fee";
import type { OwnerFeeView } from "../../../../server/owner-fee";
import type { OwnerFeeResult } from "../../../../server/owner-fee-actions";
import type { OwnerFeeKind } from "../../../../server/owner-fee-rules";
import { CustodianStyles } from "../custodian/loading";

type Input = { ownerId: string; kind: string; percent: string; amount: string; month: string };
type Props = { locale: Locale; ownerId: string; view: OwnerFeeView; report?: string; save: (input: Input) => Promise<OwnerFeeResult>; onSaved?: () => void; justSaved?: boolean };
type Problem = Exclude<OwnerFeeResult, { ok: true }>["reason"];

/** MGT-197-AC1…AC4: the owner's one fee setting. Nothing is chosen for them. */
export function OwnerFeeCard({ locale, ownerId, view, report, save, onSaved, justSaved = false }: Props) {
  const c = ownerFeeCopy(locale), id = useId(), busyRef = useRef(false);
  const [kind, setKind] = useState<OwnerFeeKind | "">(view.setting?.kind ?? "");
  const [percent, setPercent] = useState(view.setting?.percent ?? ""), [amount, setAmount] = useState(view.setting?.amount ?? "");
  const [month, setMonth] = useState(view.months ? view.months.find(value => value === report) ?? view.months.at(-1)! : "");
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<Problem | null>(null), [saved, setSaved] = useState(justSaved);
  const edit = (change: () => void) => { change(); setProblem(null); setSaved(false); };
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setProblem(null); setSaved(false);
    try {
      const result = await save({ ownerId, kind, percent, amount, month });
      if (result.ok) { setSaved(true); onSaved?.(); } else setProblem(result.reason);
    } catch { setProblem("failed"); } finally { busyRef.current = false; setBusy(false); }
  }
  const error = problem === "choose" ? c.choose : problem === "percent" ? c.percentError : problem === "amount" ? c.amountError : problem ? c.failed : "";
  const field = (name: "percent" | "amount", label: string, value: string, set: (value: string) => void) => <div className="fg">
    <label className="f" htmlFor={`${id}-${name}`}>{label}</label>
    <input className="inp" id={`${id}-${name}`} name={name} inputMode="decimal" autoComplete="off" value={value} disabled={busy}
      aria-invalid={problem === name || undefined} aria-describedby={problem === name ? `${id}-error` : undefined}
      onChange={event => edit(() => set(event.target.value))} />
  </div>;
  // The note under the form says the same month already, unless another month is chosen there.
  const later = view.startsLater && !(view.canEdit && month === view.startsLater) && <p className="v3-custodian-note">{ownerFeeMonth(locale, c.appliesFrom, view.startsLater)}</p>;
  // A rule from before this page (not one of the three choices) shows by name.
  const current = !view.setting ? <p>{c.unset}</p>
    : view.setting.kind === null || !view.canEdit ? <p>{view.setting.kind === "percent" ? `${c.percent} ${view.setting.percent}%` : view.setting.kind === "fixed" ? `${c.fixed} ${view.currency.trim()} ${view.setting.amount}`
      : view.setting.kind === "none" ? c.none : view.setting.label}</p> : null;
  return <><CustodianStyles /><section id="management-fee" className="card v3-custodian" data-testid="owner-fee"><h2>{c.title}</h2>
    {current}{later}
    {!view.canEdit ? <p className="muted">{c.readOnly}</p> : <form className="v3-custodian" style={{ padding: 0 }} onSubmit={submit} noValidate>
      <fieldset className="v3-custodian-choices" aria-label={c.title} disabled={busy}>
        {(["percent", "fixed", "none"] as const).map(option => <React.Fragment key={option}>
          <label className="v3-custodian-choice" data-selected={kind === option}>
            <input type="radio" name={`${id}-kind`} value={option} checked={kind === option} onChange={() => edit(() => setKind(option))} />
            <span className="v3-custodian-choice-text"><b>{c[option]}</b><span className="v3-custodian-choice-desc">{c[`${option}Note`]}</span></span>
          </label>
          {kind === option && option === "percent" && field("percent", c.percentField, percent, setPercent)}
          {kind === option && option === "fixed" && field("amount", c.fixedField, amount, setAmount)}
        </React.Fragment>)}
      </fieldset>
      {view.months && <div className="fg"><label className="f" htmlFor={`${id}-month`}>{c.monthField}</label>
        <select className="inp" id={`${id}-month`} name="month" value={month} disabled={busy} onChange={event => edit(() => setMonth(event.target.value))}>
          {view.months.map(value => <option key={value} value={value}>{ownerFeeMonth(locale, c.monthOption, value)}</option>)}
        </select></div>}
      <p className="v3-custodian-note">{view.months ? ownerFeeMonth(locale, c.appliesFrom, month) : c.appliesAll}</p>
      {error && <p id={`${id}-error`} className="v3-custodian-error" role="alert">{error}</p>}
      {saved && <p role="status">{c.saved}</p>}
      <div className="v3-custodian-actions"><button type="submit" className="btn pri" disabled={busy} aria-busy={busy}>{c.save}</button></div>
    </form>}
  </section></>;
}
