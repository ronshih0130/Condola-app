"use client";

import React, { createContext, useCallback, useContext, useEffect, useId, useState, type ReactNode } from "react";
import Link from "@/components/link";
import { makeT, type Locale } from "@/i18n";
import { brandV3CustodianCopy } from "@/i18n/lanes/brand-v3-custodian";
import { ownerFeeCopy, ownerFeeMonth } from "@/i18n/lanes/brand-v3-owner-fee";
import { displaySampleName } from "@/sample-name";
import type { OwnerCustodianView } from "@/server/b135b-custodian";
import type { OwnerFeeView } from "@/server/owner-fee";
import { feeChoices, ownerFeeWords, useOwnerFee, type OwnerFeeProps } from "../v3/m/owner-fee/card";
import { OwnerFeeSection } from "../v3/m/owner-fee/section";
import { useOwnerCustodian } from "../v3/m/custodian/owner-custodian";

export type Part = { stored: boolean; dirty: boolean };
/** Which part has the page's one solid button: 管理費 until it is stored, then 押金由誰保管; after that the part with a change that isn't
 * saved. Null: this person can't change that part, or it isn't on the page. */
export function solidPart(fee: Part | null, custody: Part | null, both: boolean): "fee" | "custody" | null {
  if (both && fee && !fee.stored) return "fee";
  if (both && custody && !custody.stored && custody.dirty) return "custody";
  return fee?.dirty ? "fee" : custody?.dirty ? "custody" : null;
}
const Turn = createContext<{ solid: "fee" | "custody" | null; tell: (part: "fee" | "custody", stored: boolean, dirty: boolean) => void }>({ solid: null, tell: () => {} });
function useTurn(part: "fee" | "custody", stored: boolean, dirty: boolean) {
  const { solid, tell } = useContext(Turn);
  useEffect(() => { tell(part, stored, dirty); }, [tell, part, stored, dirty]);
  return solid === part ? "b4-btn pri" : "b4-btn";
}

const Choice = ({ name, value, checked, onChange, title, note }: { name: string; value: string; checked: boolean; onChange: () => void; title: string; note: string }) =>
  <label className="b4-ck"><input type="radio" name={name} value={value} checked={checked} onChange={onChange} /><span><b>{title}</b><span className="b4-m b4-line">{note}</span></span></label>;

function FeeV4(props: OwnerFeeProps) {
  const { locale, view } = props, c = ownerFeeCopy(locale), id = useId(), v = useOwnerFee(props), words = ownerFeeWords(locale, view, v.month), [firstMonth] = useState(v.month);
  const changed = v.kind !== (view.setting?.kind ?? "") || v.month !== firstMonth
    || v.percent !== (view.setting?.percent ?? "") || v.amount !== (view.setting?.amount ?? "");
  const button = useTurn("fee", view.setting !== null || v.saved, !v.saved && (changed || Boolean(v.problem && v.problem !== "choose")));
  const field = (name: "percent" | "amount", label: string, value: string, set: (value: string) => void, wrong: string) => <div className="b4-billing-field">
    <label className="b4-f"><span>{label}</span><input className="b4-inp num" name={name} inputMode="decimal" autoComplete="off" value={value} disabled={v.busy}
      required={v.kind === "both"} aria-invalid={v.invalid(name) || undefined} aria-describedby={v.invalid(name) ? `${id}-${name}-error` : undefined} onChange={event => set(event.target.value)} /></label>
    {v.invalid(name) ? <p className="b4-err" id={`${id}-${name}-error`} role="alert">{wrong}</p> : null}</div>;
  return <section id="management-fee" className="b4-billing-part" aria-labelledby={`${id}-title`} data-testid="owner-fee"><h2 className="b4-h2" id={`${id}-title`}>{c.title}</h2>
    {words.current === null ? null : <p>{words.current}</p>}{words.later ? <p className="b4-m">{words.later}</p> : null}
    {!view.canEdit ? <p className="b4-m">{c.readOnly}</p> : <form ref={v.form} onSubmit={v.submit} noValidate>
      <fieldset aria-label={c.title} disabled={v.busy}>{feeChoices.map(option => <React.Fragment key={option}>
        <Choice name={`${id}-kind`} value={option} checked={v.kind === option} onChange={() => v.setKind(option)} title={c[option]} note={c[`${option}Note`]} />
        {v.kind === option && (option === "percent" || option === "both") && field("percent", c.percentField, v.percent, v.setPercent, c.percentError)}
        {v.kind === option && (option === "fixed" || option === "both") && field("amount", c.fixedField, v.amount, v.setAmount, option === "both" ? c.wholeError : c.amountError)}
      </React.Fragment>)}</fieldset>
      {view.months ? <label className="b4-f"><span>{c.monthField}</span><select className="b4-inp" name="month" value={v.month} disabled={v.busy} onChange={event => v.setMonth(event.target.value)}>
        {view.months.map(value => <option key={value} value={value}>{ownerFeeMonth(locale, c.monthOption, value)}</option>)}</select></label> : null}
      <p className="b4-m">{words.applies}</p>
      {v.problem && v.problem !== "percent" && v.problem !== "amount" ? <p className="b4-err" role="alert">{v.problem === "choose" ? c.choose : c.failed}</p> : null}
      {v.saved ? <p role="status">{c.saved}</p> : null}
      <button type="submit" className={button} disabled={v.busy} aria-busy={v.busy}>{c.save}</button>
    </form>}</section>;
}

function CustodyV4({ locale, ownerId, view }: { locale: Locale; ownerId: string; view: OwnerCustodianView }) {
  const c = brandV3CustodianCopy(locale), id = useId(), { saved, choice, changed, state, choose } = useOwnerCustodian({ ownerId, view });
  const button = useTurn("custody", saved !== null, changed && state.error !== "conflict"), again = state.error === "failed";
  return <section className="b4-billing-part" aria-labelledby={`${id}-title`} data-testid="owner-custodian"><h2 className="b4-h2" id={`${id}-title`}>{c.ownerTitle}</h2>
    {!view.canEdit ? <p>{saved ? c[saved] : c.missing}</p> : <>
      <fieldset aria-label={c.ownerTitle} disabled={state.busy || state.error === "conflict"}>{(["owner", "company"] as const).map(option =>
        <Choice key={option} name={`${id}-who`} value={option} checked={choice === option} onChange={() => choose(option)} title={c[option]} note={c[option === "owner" ? "ownerDescription" : "companyDescription"]} />)}</fieldset>
      {changed ? <p className="b4-m">{c.ownerNote}</p> : null}
      {state.error ? <p className="b4-err" role="alert">{c[state.error]}</p> : null}
      {/* The same button, so the keyboard stays on it: after a failure it sends the same request again. */}
      <button type="button" className={button} disabled={state.busy || (!again && (!changed || !choice || !!state.error))} aria-busy={state.busy} onClick={() => again ? state.retry() : void state.submit(choice)}>{again ? c.retry : c.saveOwner}</button>
    </>}</section>;
}

/** Brand 4.0, an owner's 帳務設定 (hub wave6 `b-*`): the fee and who holds the deposit, each with its own save. Rules, words, limits and rights are
 * 3.0's; the forms run on the same code. `custody` is null while that switch is off; "failed" is a part that couldn't be read. */
export function OwnerBillingV4({ locale, ownerId, fee, custody, report }: { locale: Locale; ownerId: string; fee: OwnerFeeView | "failed"; custody: OwnerCustodianView | "failed" | null; report?: string }) {
  const c = brandV3CustodianCopy(locale), id = useId(), page = `/m/owners/${ownerId}`, retry = `${page}/billing${report ? `?report=${report}` : ""}`;
  const [parts, setParts] = useState({ fee: { stored: fee !== "failed" && fee.setting !== null, dirty: false }, custody: { stored: custody !== null && custody !== "failed" && custody.custodian !== null, dirty: false } });
  const tell = useCallback((part: "fee" | "custody", stored: boolean, dirty: boolean) => setParts(now => now[part].stored === stored && now[part].dirty === dirty ? now : { ...now, [part]: { stored, dirty } }), []);
  const solid = solidPart(fee !== "failed" && fee.canEdit ? parts.fee : null, custody && custody !== "failed" && custody.canEdit ? parts.custody : null, custody !== null);
  const named = fee !== "failed" ? fee.name : custody && custody !== "failed" ? custody.name : null, name = named === null ? null : displaySampleName(named);
  const frame = (children: ReactNode) => <div className="b4"><div className="b4-region"><section className="b4-lease-page b4-owner b4-billing" data-testid="owner-billing-v4">
    <Link className="b4-back" href={page}><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>{name ?? makeT(locale)("i_owners_title")}</Link>
    {children}</section></div></div>;
  const failed = (title: string, part: string) => <section className="b4-billing-part" aria-labelledby={`${id}-${part}`} data-testid={`billing-failed-${part}`}><h2 className="b4-h2" id={`${id}-${part}`}>{title}</h2>
    <p role="alert">{c.loadError}</p><a className="b4-btn" href={retry}>{c.retry}</a></section>;
  if (name === null) return frame(<div className="b4-empty" data-testid="billing-failed"><p className="b4-say" role="alert">{c.loadError}</p><a className="b4-btn" href={retry}>{c.retry}</a></div>);
  return frame(<Turn.Provider value={{ solid, tell }}>
    <header><h1 className="b4-h1">{c.billingEntry}</h1><p className="b4-m">{name}</p></header>
    {fee === "failed" ? failed(ownerFeeCopy(locale).title, "fee") : <OwnerFeeSection locale={locale} ownerId={ownerId} view={fee} report={report} card={FeeV4} />}
    {custody === null ? null : custody === "failed" ? failed(c.ownerTitle, "custody")
      : <CustodyV4 key={JSON.stringify([ownerId, custody.custodian, custody.effectiveAt, custody.canEdit])} locale={locale} ownerId={ownerId} view={custody} />}
  </Turn.Provider>);
}
