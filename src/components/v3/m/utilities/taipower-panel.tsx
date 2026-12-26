import React from "react";
import Link from "../../../link";
import { fill, monthName, taipowerCopy } from "../../../../i18n/lanes/brand-v3-taipower";
import type { Locale } from "../../../../i18n";
import type { TaipowerEffect } from "../../../../server/taipower-bill";
import { PendingSubmit } from "../../../utility-confirm";

type Money = (minor: number, currency: string) => string;
type Props = { locale: Locale; effect: TaipowerEffect; money: Money; canPost: boolean; unitId: string; runId: string; record: (form: FormData) => Promise<void>;
  /** 「記入台電帳單」 was refused: what was typed stays, and the form is open. */ typed?: { amount: string; from: string; to: string };
  /** MGT-198-AC8e/AC8f: 更正 of the bill once it is registered, for whoever may change expenses. AC8n: only a sentence, when a report can't be corrected. */ correct?: { href: string; label: string } | { text: string } | null;
  /** Brand 4.0: 更正 is a link in the row of the bill, and the form of 「記入台電帳單」 asks for the days first. */ inRow?: boolean };

/** MGT-198-AC3/AC4b: what this registration does to the owner's report, before anybody confirms it. */
export function TaipowerPanel({ locale, effect, money, canPost, unitId, runId, record, typed, correct = null, inRow = false }: Props) {
  const c = taipowerCopy(locale);
  const amount = (minor: number) => money(minor, effect.currency);
  const bill = effect.billMinor;
  const own = bill === null ? null : bill - effect.tenantsMinor;
  const later = (own: string, counts: string) => counts > own ? fill(c.countsLater, { m: monthName(own, locale), m2: monthName(counts, locale) }) : fill(c.counts, { m: monthName(own, locale) });
  const link = inRow && correct && !("text" in correct) ? <Link className="b4-lk" href={correct.href} aria-label={`${correct.label} ${c.bill}`} data-testid="taipower-correct">{correct.label}</Link> : null;
  const paid = <label>{c.amount}<input className="inp" name="amount" inputMode="decimal" required autoComplete="off" defaultValue={typed?.amount} /></label>;
  return <section className="v3-taipower-panel" data-testid="taipower-panel">
    <h3>{c.title}</h3>
    <dl>
      <div><dt>{c.tenants}</dt><dd>{amount(effect.tenantsMinor)}</dd></div>
      {effect.payer === "owner" ? <div><dt>{c.bill}</dt><dd>{link}{c.notDeducted}</dd></div> : <>
        <div><dt>{c.deduct}</dt><dd>{link}{bill === null ? c.notEntered : amount(-bill)}</dd></div>
        {own !== null && <div><dt>{own < 0 ? c.gains : c.bears}</dt><dd><b>{amount(Math.abs(own))}</b></dd></div>}
      </>}
    </dl>
    {effect.payer === "owner" ? <p>{c.ownerPays}</p> : bill !== null ? <>
      {effect.countsIn && <p>{later(effect.billMonth, effect.countsIn)}</p>}
      {effect.countsIn && effect.countsIn > effect.billMonth && <p>{c.ownerPays}</p>}
      <p>{c.cap}</p>
    </> : effect.recorded ? <><p data-testid="taipower-recorded">{c.bill} {amount(effect.recorded.amountMinor)}（{fill(c.period, { from: effect.recorded.from, to: effect.recorded.to })}）</p>
      <p>{later(effect.recorded.to.slice(0, 7), effect.recorded.countsIn)}</p></> : <>
      <p>{c.noBill}</p>
      {canPost && <details className="v3-taipower-bill" open={typed ? true : undefined}>
        <summary className="btn">{c.enter}</summary>
        <form action={record} data-testid="taipower-bill-form">
          <input type="hidden" name="unitId" value={unitId} /><input type="hidden" name="runId" value={runId} />
          {inRow ? null : paid}
          <label>{c.from}<input className="inp" type="date" name="from" required defaultValue={typed?.from} /></label>
          <label>{c.to}<input className="inp" type="date" name="to" required defaultValue={typed?.to} /></label>
          {inRow ? paid : null}
          <PendingSubmit label={c.enter} pendingLabel={c.saving} testId="taipower-bill-save" className="btn pri" />
        </form>
      </details>}
    </>}
    {correct && !link && ("text" in correct ? <p data-testid="taipower-older">{correct.text}</p> : <p><Link className="btn" href={correct.href} data-testid="taipower-correct">{correct.label}</Link></p>)}
    {effect.earlierExpense && <p className="alert warn" data-testid="taipower-first"><span>
      {fill(c.first, { m: monthName(effect.earlierExpense.month, locale), text: effect.earlierExpense.description, amount: amount(effect.earlierExpense.amountMinor) })}{" "}
      <Link href={`/m/expenses/${effect.earlierExpense.id}`}>{c.view}</Link></span></p>}
  </section>;
}
