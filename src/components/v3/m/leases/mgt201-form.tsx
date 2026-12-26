"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { makeT } from "../../../../i18n";
import { errorText } from "../../../../i18n/errors";
import { depositMonthsOf, mgt201 as copy, problemText, termsChanges, termsEffects, toldText } from "../../../../i18n/lanes/brand-v3-mgt201";
import { renewalV3Copy } from "../../../../i18n/lanes/brand-v3-renewal";
import { changedTerms, replacedBill, termsProblems, type ImportedLeaseForm, type ImportedTerms, type TermsProblem } from "../../../../lib/imported-lease-terms";
import { depositPolicyCap, depositPolicyState } from "../../../../server/deposit-rules";
import type { actionCorrectImportedLease } from "../../../../server/imported-lease-terms-action";
import { toMinor } from "../../../../server/money";
import { revealFormAlert } from "../../../submit-once";
import { VoidEditDialog } from "./mgt188-void-edit";

type Refusal = { text: string; href?: string; link?: string };
type Props = { leaseId: string; form: ImportedLeaseForm; moveOutOn: boolean; changedMeanwhile?: boolean; idempotencyKey: string; action: typeof actionCorrectImportedLease };
const major = (minor: number, currency: string) => currency === "TWD" ? String(Math.round(minor / 100)) : String(minor / 100);

export function blockedRefusal(blocked: NonNullable<ImportedLeaseForm["facts"]["blocked"]>): Refusal {
  return blocked.by === "renewal" ? { text: copy.renewal, href: `/m/leases/${encodeURIComponent(blocked.leaseId)}`, link: copy.viewRenewal } : { text: copy[blocked.by] };
}

/** MGT-201: the correction of an imported or paper lease, inside 租約條件. The server checks everything again. */
export function ImportedLeaseTermsForm({ leaseId, form, moveOutOn, changedMeanwhile = false, idempotencyKey, action }: Props) {
  const t = makeT("zh-TW"), { facts } = form;
  const [policy, setPolicy] = useState(form.policy);
  const [rent, setRent] = useState(major(facts.rentMinor, facts.currency));
  const [deposit, setDeposit] = useState(major(facts.depositMinor, facts.currency));
  const [startDate, setStartDate] = useState(facts.startDate);
  const [endDate, setEndDate] = useState(facts.endDate ?? "");
  const [dueDay, setDueDay] = useState(String(facts.dueDay));
  const [depositReason, setDepositReason] = useState("");
  const [problems, setProblems] = useState<TermsProblem[]>([]);
  const [refusal, setRefusal] = useState<Refusal | null>(changedMeanwhile ? { text: copy.stale } : null);
  const [confirming, setConfirming] = useState(false);
  const save = useRef<HTMLButtonElement>(null), alert = useRef<HTMLDivElement>(null), fields = useRef<HTMLFormElement>(null);
  useEffect(() => { if (refusal && alert.current) revealFormAlert(alert.current); }, [refusal]);
  useEffect(() => { if (problems.length) fields.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus(); }, [problems]);

  // An empty amount is no amount, never 0.
  const minor = (value: string) => value.trim() === "" ? NaN : toMinor(Number(value));
  const next: ImportedTerms = { rentMinor: minor(rent), depositMinor: minor(deposit), startDate, endDate: endDate || null, dueDay: dueDay.trim() === "" ? NaN : Number(dueDay) };
  const live = termsProblems(facts, next), changed = changedTerms(facts, next).length > 0;
  const months = depositMonthsOf(next, facts.currency);
  const basis = next.rentMinor !== facts.rentMinor || next.depositMinor !== facts.depositMinor || next.startDate !== facts.startDate;
  const limit = months ? depositPolicyState(policy, months.ratio) : "none", cap = (months && depositPolicyCap(policy, months.ratio)) ?? 0;
  const askReason = basis && limit === "reason";
  const effects = live.length ? [] : termsEffects(form, next);
  const startLocked = facts.billed ? copy.locked : facts.paperLease ? copy.paperLocked : null;
  const problem = (field: TermsProblem["field"]) => problems.find(item => item.field === field);
  const said = (field: TermsProblem["field"]) => {
    const found = problem(field);
    return found && <p className="alert bad" role="alert" id={`mgt201-${field}-error`}>{problemText(found, facts, moveOutOn, t("i_amount"), t("i_date_invalid"))}</p>;
  };
  const invalid = (field: TermsProblem["field"]) => problem(field) ? { "aria-invalid": true, "aria-describedby": `mgt201-${field}-error` } as const : {};
  const edit = (set: (value: string) => void, field: TermsProblem["field"]) => (event: React.ChangeEvent<HTMLInputElement>) => {
    set(event.target.value);
    setProblems(current => current.filter(item => item.field !== field));
  };
  const amount = { type: "number", min: 0, step: facts.currency === "TWD" ? 1 : 0.01, inputMode: "decimal", className: "inp" } as const;

  function open(event: React.FormEvent) {
    event.preventDefault();
    setRefusal(null);
    setProblems(live);
    if (!live.length && changed && !(askReason && !depositReason.trim()) && limit !== "block") setConfirming(true);
  }
  async function confirm(reason: string): Promise<string> {
    const result = await action({ ...next, leaseId, version: facts.version, reason, depositReason: askReason ? depositReason : "", idempotencyKey, bill: replacedBill(facts, next) });
    const page = "/m/leases/" + encodeURIComponent(leaseId);
    if (result.state === "saved") { window.location.replace(page + "?saved=terms"); return ""; }
    if (result.state === "stale") {
      // A new address each time: the same one with its #anchor would only scroll.
      window.location.replace(`${page}?edit=terms&changed=${Date.now()}#lease-terms`);
      return "";
    }
    if (result.state === "failed") return result.error ? errorText(t, result.error) : renewalV3Copy("zh-TW").saveFailed;
    // Everything typed stays; the dialog gives way to the sentence on the form.
    setConfirming(false);
    if (result.state === "fields") setProblems(result.problems);
    else if (result.state === "deposit") { setPolicy(result.policy); setRefusal({ text: t("lease_deposit_cap") }); }
    else if (result.state === "overlap") setRefusal({ text: copy.overlap(result.startDate, result.endDate), href: `/m/leases/${encodeURIComponent(result.leaseId)}`, link: copy.viewLease });
    else setRefusal(blockedRefusal(result.state === "renewal" ? { by: "renewal", leaseId: result.leaseId } : { by: result.state }));
    return "";
  }

  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags -- the dialog shares the signing dialog's styles */}
    <link rel="stylesheet" href="/brand/v3/esign.css" />
    <form ref={fields} noValidate method="post" className="card pad" style={{ marginTop: 16 }} data-testid="mgt201-form" onSubmit={open}>
      {refusal && <div className="alert bad" role="alert" ref={alert} style={{ marginBottom: 12 }}><span>{refusal.text}</span>
        {refusal.href && <> <Link href={refusal.href}>{refusal.link}</Link></>}</div>}
      <p>{copy.intro}</p>
      {form.paper && <p>{copy.paper}</p>}
      <div className="grid2">
        <div className="fg"><label className="f" htmlFor="mgt201-rent">{copy.rent}</label>
          <input {...amount} {...invalid("rent")} id="mgt201-rent" value={rent} onChange={edit(setRent, "rent")} />{said("rent")}</div>
        <div className="fg"><label className="f" htmlFor="mgt201-deposit">{copy.deposit}{months && next.depositMinor > 0 && <> <span className="hint">{copy.months(months.shown)}</span></>}</label>
          <input {...amount} {...invalid("deposit")} id="mgt201-deposit" value={deposit} onChange={edit(setDeposit, "deposit")} />{said("deposit")}</div>
        <div className="fg"><label className="f" htmlFor="mgt201-start">{copy.startDate}</label>
          <input {...invalid("startDate")} className="inp" type="date" id="mgt201-start" value={startDate} disabled={!!startLocked} onChange={edit(setStartDate, "startDate")}
            {...(startLocked && { "aria-describedby": "mgt201-start-locked" })} />
          {startLocked ? <p className="hint" id="mgt201-start-locked">{startLocked}</p> : said("startDate")}</div>
        <div className="fg"><label className="f" htmlFor="mgt201-end">{copy.endDate}</label>
          <input {...invalid("endDate")} className="inp" type="date" id="mgt201-end" value={endDate} onChange={edit(setEndDate, "endDate")} />{said("endDate")}</div>
        <div className="fg"><label className="f" htmlFor="mgt201-due">{copy.dueDay}</label>
          <input {...invalid("dueDay")} className="inp" type="number" min={1} max={28} step={1} inputMode="numeric" id="mgt201-due" value={dueDay} onChange={edit(setDueDay, "dueDay")} />{said("dueDay")}</div>
      </div>
      {basis && (limit === "warn" || limit === "block") && <p className="alert warn">{t(limit === "warn" ? "deposit_policy_warn" : "deposit_policy_block", { cap })}</p>}
      {askReason && <div className="alert warn" style={{ display: "block" }}>
        <div>{t("lease_deposit_over", { months: months!.shown, cap })}</div>
        <label className="f" htmlFor="mgt201-deposit-reason" style={{ marginTop: 8 }}>{t("deposit_policy_reason")}</label>
        <textarea className="inp" id="mgt201-deposit-reason" maxLength={2000} placeholder={t("lease_ph_deposit_reason")} value={depositReason} onChange={event => setDepositReason(event.target.value)} />
      </div>}
      {effects.length > 0 && <div aria-live="polite" data-testid="mgt201-effects">{effects.map(line => <p key={line}>{line}</p>)}</div>}
      <button ref={save} className="btn pri" type="submit" aria-haspopup="dialog" style={{ marginTop: 12, minHeight: 44 }}
        disabled={!changed || (basis && limit === "block") || (askReason && !depositReason.trim())}>{t("i_save")}</button>
    </form>
    {confirming && <VoidEditDialog invited={false} changes={termsChanges(facts, next)}
      text={{ title: copy.title, after: [...(facts.paperLease && form.paper ? [copy.paper] : []), ...effects, toldText(form, next)], reason: copy.reason, confirm: copy.confirm }}
      onClose={() => { setConfirming(false); save.current?.focus(); }} onConfirm={confirm} />}
  </>;
}

/** Nothing can be corrected now: the reason stands where the form would. */
export function ImportedLeaseTermsBlocked({ blocked }: { blocked: NonNullable<ImportedLeaseForm["facts"]["blocked"]> }) {
  const refusal = blockedRefusal(blocked);
  return <p className="v3-lease-note" data-testid="mgt201-blocked">{refusal.text}{refusal.href && <> <Link href={refusal.href}>{refusal.link}</Link></>}</p>;
}
