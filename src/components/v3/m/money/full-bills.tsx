"use client";

import { HeldLeases } from "./held-leases";
import React, { useActionState } from "react";
import Link from "@/components/link";
import { unstable_rethrow } from "next/navigation";
import type { Locale } from "../../../../i18n";
import { brandV3NavigationCopy } from "../../../../i18n/lanes/brand-v3";
import { fill, mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { j32Copy, type J32Copy } from "../../../../i18n/lanes/brand-v3-j32";
import { moveOutBillWords, nextLeaseText, recordMoveOutLabel, waitingElectricityText } from "../../../../i18n/lanes/brand-v3-mgt202";
import { monthlyRentCopy } from "../../../../i18n/monthly-rent-preview";
import { moneyLabel } from "../../../../server/format";
import { applyFullBillResult, fullBillCell, fullBillTotals, fullBillRequest, type FullBillActionResult, type FullBillRequest, type ExcludedItem, type FullBillPart, type FullBillRow, type FullBillView, type PartKind } from "../../../../server/j32-full-bill-view";
import { ManagerStatusTag } from "../status-tag";
import { displaySampleName } from "@/sample-name";
import { EmptyIllustration } from "../../../empty-illustration";
import { FullBillRowGroup } from "./full-bill-row";
import { BillsMaking, BillsMonth } from "./bills";

/** 「12/16」 from 2030-12-16 (the frames' M/D). */
export const md = (iso: string | null) => iso ? `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}` : "";
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? Number(v) : null;
const minor = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : typeof v === "string" && /^(?:0|[1-9]\d*)$/.test(v) ? v : null;

/** MGT-241-AC4: the price per kWh with its decimals, NT$5.5. An amount is shown in whole dollars, a price never is. */
const unitPrice = (v: unknown, currency: string, money: (minor: string) => string) => {
  if (currency !== "TWD") return minor(v) && money(minor(v)!);
  const price = minor(v) === null ? typeof v === "string" && /^\d+\.\d+$/.test(v) ? Number(v) : null : Number(v);
  return price === null ? null : `${money(String(Math.floor(price / 100) * 100))}${String(Math.round((price % 100) * 100) / 10_000).slice(1)}`;
};

export function reasonText({ reason, reissued }: Pick<FullBillRow, "reason" | "reissued">, locale: Locale): string | null {
  if (!reason) return null;
  if (reason === "voided_month" && reissued === true) return j32Copy(locale).reissued;
  if (reason === "electricity_changed") return j32Copy(locale).electricityChanged;
  const own = j32Copy(locale).reasons as Record<string, string>;
  const rent = monthlyRentCopy(locale).reasons as Record<string, string>;
  return Object.hasOwn(own, reason) ? own[reason] : Object.hasOwn(rent, reason) ? rent[reason] : rent.invalid_source;
}

/** MGT-169 item 9: refused because the next lease of the same home has started. */
export const nextLeaseHome = (row: Pick<FullBillRow, "reason">) => row.reason === "next_lease_room" ? "room" : row.reason === "next_lease_unit" ? "unit" : null;
/** The days of a refused lease's electricity that is on no bill. Months that join up are one span. */
function waitingElectricity(row: Pick<FullBillRow, "parts">, locale: Locale, act: boolean): string {
  const spans: { start: string; end: string }[] = [], waiting = row.parts.filter(x => x.kind === "electricity" && x.state === "pending_confirmation");
  for (const p of waiting.sort((a, b) => (a.periodStart ?? "") < (b.periodStart ?? "") ? -1 : 1)) {
    if (!p.periodStart || !p.periodEnd) continue;
    const last = spans.at(-1);
    if (last && Date.parse(p.periodStart) <= Date.parse(last.end) + 86_400_000) { if (p.periodEnd > last.end) last.end = p.periodEnd; }
    else spans.push({ start: p.periodStart, end: p.periodEnd });
  }
  return spans.length ? waitingElectricityText(locale, spans.map(x => `${md(x.start)}–${md(x.end)}`).join(locale === "zh-TW" ? "、" : ", "), act && waiting.every(p => p.reasonCode === "electricity_after_lease_end")) : "";
}
/** Why a lease gets no bill, for 3.0 and 4.0. moveOut: move_out_notice is on; act: this person may record the day. */
export function refusalText(row: FullBillRow, locale: Locale, moveOut?: { act: boolean } | null): string | null {
  const home = nextLeaseHome(row);
  if (home) {
    const act = moveOut?.act === true && !!row.endDate, why = row.endDate ? nextLeaseText(locale, home, md(row.endDate), act) : reasonText(row, locale);
    return [why, waitingElectricity(row, locale, act)].filter(Boolean).join(locale === "zh-TW" ? "" : " ");
  }
  return row.reason === "move_out_unconfirmed" && moveOut ? moveOutBillWords(locale).unconfirmed : reasonText(row, locale);
}

export function excludedText(items: ExcludedItem[], c: J32Copy, mayCorrect: boolean): string {
  return items.map(item => item.type === "electricity_next" ? c.electricityNext
    : item.type === "electricity_pending" ? c.electricityChanged
    : item.type === "deposit_pending" ? c.depositPending
    : item.type === "electricity_days" ? fill(item.why === "billed" ? c.daysBilled : item.why === "deducted" ? c.daysDeducted : mayCorrect ? c.daysCorrect : c.daysCorrectAsk,
      { start: md(item.start), end: md(item.end) })
    : item.type === "other_pending" && item.label ? fill(c.otherPending, { label: item.label }) : c.otherPendingUnnamed).join(c.itemSep);
}

type Line = { label: string; detail?: string; amount: string };
/** The breakdown panel: period and days, the ÷ 30 formula, kWh × rate or 分攤, the deposit, then 合計 and the notes. */
export function breakdownLines(row: FullBillRow, locale: Locale): { lines: Line[]; notes: string[] } {
  const c = j32Copy(locale), m = mgt169Copy(locale);
  const money = (amount: string) => moneyLabel(amount, row.currency, locale);
  const lines: Line[] = [];
  let prorated = false, deposit = false;
  const label = (p: FullBillPart): string => p.kind === "rent" ? m.rent : p.kind === "electricity" ? c.electricity : p.kind === "deposit" ? c.deposit
    : typeof p.calculation?.label === "string" && p.calculation.label.trim() ? p.calculation.label.trim() : c.other;
  for (const p of row.parts) {
    const value = p.amountMinor !== null ? money(p.amountMinor) : p.state === "deferred" ? c.next : p.state === "pending_confirmation" ? c.pending : p.state === "deducted_from_deposit" ? c.reasons.deducted_from_deposit : "—";
    if (p.kind === "rent" && (p.state === "ready" || p.state === "already_issued") && p.periodStart && p.periodEnd) {
      const days = num(p.calculation?.days), monthly = minor(p.calculation?.monthlyMinor);
      if (p.calculation?.basis === "prorated" && days !== null && monthly !== null) {
        prorated = true;
        lines.push({ label: fill(c.rentPart, { start: md(p.periodStart), end: md(p.periodEnd), n: days }),
          detail: fill(c.rentFormula, { monthly: money(monthly), n: days }), amount: value });
      } else lines.push({ label: fill(c.rentFull, { start: md(p.periodStart), end: md(p.periodEnd) }), amount: value });
    } else if (p.kind === "electricity" && (p.state === "ready" || p.state === "already_issued") && p.periodStart && p.periodEnd) {
      const kwh = num(p.calculation?.kwh), unit = unitPrice(p.calculation?.unitPriceMinor, row.currency, money);
      const detail = kwh !== null && unit !== null ? fill(c.electricityFormula, { amount: value, kwh, unit })
        : p.calculation?.method === "even" || p.calculation?.shared === true ? c.shared : undefined;
      lines.push({ label: fill(c.electricityPeriod, { start: md(p.periodStart), end: md(p.periodEnd) }), detail, amount: value });
    } else if (p.kind === "electricity" && p.reasonCode === "moved_in_this_month" && row.moveInDate) {
      lines.push({ label: c.electricity, detail: fill(c.noReading, { date: md(row.moveInDate) }), amount: value });
    } else if (p.kind === "deposit" && (p.state === "ready" || (p.state === "already_issued" && p.calculation !== null))) {
      deposit = true;
      const months = num(p.calculation?.months);
      lines.push({ label: months !== null ? fill(c.depositMonths, { n: months }) : c.deposit, amount: value });
    } else if (p.state !== "not_applicable") lines.push({ label: label(p), amount: value });
  }
  if (row.totalMinor !== null && row.parts.some(p => p.state === "ready" || p.state === "already_issued")) lines.push({ label: m.total, amount: money(row.totalMinor) });
  return { lines, notes: [...(deposit ? [c.depositNote] : []), ...(prorated ? [c.roundNote] : [])] };
}

/**
 * R1-BILL complete (MGT-169-AC6 amended; R36-BILL-FULL, R36-BILL-FULL-390), MGT-169-AC7 generation results. Columns 租金, 電費, 押金 (only
 * when a row has a deposit), 其他 and 合計; 下期列入 and 待確認 are never NT$0 and never in 合計. A lease the planner refuses is
 * a row with its reason and 「—」, outside every count and total.
 */
export function fullBillFailureMessage(code: string | undefined, locale: Locale): string {
  const m = mgt169Copy(locale);
  // Design (S2c copy): a flag turned off after the preview is a changed state too; the refresh shows the real page.
  if (code === "rejected_conflict" || code === "rejected_disabled") return m.conflict;
  const own = j32Copy(locale).reasons as Record<string, string>;
  const rent = monthlyRentCopy(locale).reasons as Record<string, string>;
  return code && Object.hasOwn(own, code) ? own[code] : code && Object.hasOwn(rent, code) ? rent[code] : m.saveFailed;
}

export async function submitFullBillView(view: FullBillView, action: (request: FullBillRequest) => Promise<FullBillActionResult>): Promise<FullBillView | null> {
  const request = fullBillRequest(view);
  let result: FullBillActionResult;
  try {
    result = await action(request);
  } catch (error) {
    unstable_rethrow(error);
    // An unacknowledged submission can be retried with exactly the original digests.
    result = { outcomes: request.rows.map(({ leaseId }) => ({ leaseId, status: "failed", code: "error" })),
      totals: { generated: 0, failed: request.rows.length } };
  }
  return applyFullBillResult(view, result);
}

function fullBillsColumns(view: FullBillView, locale: Locale) {
  const kinds: PartKind[] = view.showDeposit ? ["rent", "electricity", "deposit", "other"] : ["rent", "electricity", "other"];
  return { kinds, money: (amount: string | null, currency: string | null) => amount !== null && currency ? moneyLabel(amount, currency, locale) : "—" };
}

/** The lead, the columns and the sums of the page, for the 3.0 and the 4.0 drawing. */
export function fullBillsSummary(view: FullBillView, locale: Locale) {
  const c = j32Copy(locale), m = mgt169Copy(locale), month = Number(view.month.slice(5));
  const { kinds, money } = fullBillsColumns(view, locale);
  const head: Record<PartKind, string> = { rent: m.rent, electricity: c.electricity, deposit: c.deposit, other: c.other };
  const total = money(view.counted.totalMinor, view.counted.currency);
  // While some bills are made, what is made and what isn't stand apart, with their sum below.
  const waiting = new Set(view.entries.map(entry => entry.leaseId)), left = view.rows.filter(row => waiting.has(row.leaseId));
  const totalRows = view.mode !== "part" ? [{ key: "all", label: fill(m.leases, { n: view.counted.count }), sum: view.counted }]
    : [{ key: "made", label: fill(m.generated, { n: view.counted.count }), sum: view.counted },
      ...view.counted.count && left.length ? [{ key: "left", label: fill(c.notMade, { n: left.length }), sum: fullBillTotals(left) },
        { key: "all", label: fill(c.madeAndLeft, { n: view.counted.count + left.length }), sum: fullBillTotals(view.rows.filter(row => waiting.has(row.leaseId) || row.state === "generated")) }] : []];
  const lead = view.mode === "nothing" ? fill(m.emptyTitle, { month })
    : view.mode === "preview" ? fill(m.previewLead, { month, n: view.counted.count, amount: total })
    : view.mode === "done" ? fill(m.doneLead, { month, n: view.counted.count, amount: total })
    : fill(m.partLead, { month, n: view.counted.count, k: view.entries.length });
  return { kinds, head, money, lead, totalRows };
}

export const fullBillsWithoutElectricity = (view: FullBillView) => view.excluded.some(e => e.items.some(i => i.type === "electricity_next" || i.type === "electricity_pending"));
export const fullBillsPendingDeposits = (view: FullBillView) => new Set(view.held?.filter(h => h.pending).map(h => h.leaseId));

/** One lease's columns and total as the page shows them; 「—」 for a lease that is refused, failed or has nothing to bill. */
export function fullBillRowAmounts(row: FullBillRow, view: FullBillView, locale: Locale, pendingDeposits: ReadonlySet<string>) {
  const c = j32Copy(locale), { kinds, money } = fullBillsColumns(view, locale);
  const refused = row.state === "unsupported", failed = Object.hasOwn(view.failures, row.leaseId);
  const noReady = row.state === "ready" && !row.parts.some(p => p.state === "ready");
  const cells = kinds.map(kind => {
    const cell = kind === "deposit" && pendingDeposits.has(row.leaseId) ? { display: "pending" as const, amountMinor: null }
      : refused ? { display: "none" as const, amountMinor: null } : fullBillCell(row, kind);
    return { kind, display: cell.display, text: cell.display === "amount" ? money(cell.amountMinor, row.currency)
      : cell.display === "next" ? c.next : cell.display === "pending" ? c.pending : cell.display === "deducted" ? c.reasons.deducted_from_deposit : "—" };
  });
  return { refused, failed, cells, total: refused || failed || noReady ? "—" : money(row.totalMinor, row.currency) };
}

export function FullBillsPage({ view: initialView, locale, addLease = false, mayCorrect = false, moveOut = null, action, current, importDeposits }: {
  importDeposits?: boolean;
  view: FullBillView; locale: Locale; addLease?: boolean; /** MGT-208-AC9: this viewer may correct an electricity registration. */ mayCorrect?: boolean; /** This month, for the arrows (BillsMonth). */ current?: string; /** MGT-202-AC1: null while a move-out date can't be recorded on the lease page; act: this viewer may record it. */ moveOut?: { act: boolean } | null;
  action?: (input: FullBillRequest) => Promise<FullBillActionResult>;
}) {
  const [view, submit, pending] = useActionState(async (previous: FullBillView | null) => {
    if (!previous || !action) return previous;
    return submitFullBillView(previous, action);
  }, initialView);
  const c = j32Copy(locale), m = mgt169Copy(locale);
  const words = moveOut && moveOutBillWords(locale);
  const month = Number(initialView.month.slice(5));
  const title = <div className="v3-money-title"><span>{brandV3NavigationCopy(locale).money} › {m.billsTitle}</span>{view && <BillsMonth month={view.month} current={current} locale={locale} />}</div>;
  if (!view) return <div className="v3-money v3-r169-bills" data-testid="bills-failed">
    {title}<section className="card v3-money-notice" role="alert"><p>{m.readFailed}</p>
      <button type="button" className="btn o" onClick={() => window.location.reload()}>{m.retry}</button></section>
  </div>;
  if (view.mode === "empty") return <div className="v3-money v3-r169-bills v3-j32-bills" data-testid="bills-v3" data-full="true" data-mode="empty" data-month={view.month}>
    {title}
    <HeldLeases held={view.held} count={view.heldCount} locale={locale} importDeposits={importDeposits} />
    <section className="card v3-r169-empty" data-testid="bills-empty">
      <EmptyIllustration name="doc" />
      <h1>{fill(m.emptyTitle, { month })}</h1>
      <p>{m.emptyReason}</p>
      {addLease && <Link className="btn pri" href="/m/leases/new" data-testid="bills-add-lease">{m.addLease}</Link>}
    </section>
  </div>;
  const pendingDeposits = fullBillsPendingDeposits(view);
  const hasFailures = Object.keys(view.failures).length > 0;
  const { kinds, head, money, lead, totalRows } = fullBillsSummary(view, locale);
  const name = (r: { place: string; tenant: string | null }) => `${displaySampleName(r.place)}${r.tenant ? ` ${displaySampleName(r.tenant)}` : ""}`;
  const electricityMissing = fullBillsWithoutElectricity(view);
  return <div className="v3-money v3-r169-bills v3-j32-bills" data-testid="bills-v3" data-full="true" data-mode={view.mode} data-month={view.month}>
    {title}
    <header className="v3-money-lead v3-r169-lead">
      <div><h1 data-testid="bills-lead">{lead}</h1>
        <BillsMaking n={view.entries.length} pending={pending} locale={locale}>{view.mode === "preview" ? <p data-testid="bills-hint">{c.hint}</p> : hasFailures ? <p data-testid="bills-part-hint">{m.partHint}</p> : null}</BillsMaking></div>
      {view.mode === "done" ? <Link className="btn o" href={`/m/payments?month=${encodeURIComponent(view.month)}&tab=all`} data-testid="bills-to-money">{m.toMoney}</Link>
        : action && view.entries.length > 0 ? <form action={submit} className="v3-r169-generate">
          <button type="submit" className="btn pri" disabled={pending} aria-busy={pending || undefined} data-testid="bills-generate">{pending ? m.working : hasFailures ? m.retry : fill(m.generate, { month })}</button>
        </form> : null}
    </header>
    <HeldLeases held={view.held} count={view.heldCount} locale={locale} importDeposits={importDeposits} />
    {view.excluded.length > 0 ? <section className="card v3-j32-excluded" data-testid="bills-excluded">
      <p><strong>{fill(c.excludedLead, { n: view.excluded.length })}</strong></p>
      <ul>{view.excluded.map(e => <li key={e.leaseId} data-testid="bills-excluded-line">{fill(c.excludedLine, { lease: name(e), items: excludedText(e.items, c, mayCorrect) })}{mayCorrect && e.items.map(item => item.type === "electricity_days" && item.why === "correct" && item.runId
        ? <Link key={item.runId} className="v3-j32-move-out" href={`/m/rent/utilities?run=${encodeURIComponent(item.runId)}`} data-testid="bills-correct-electricity">{c.correctElectricity}</Link> : null)}</li>)}</ul>
      <div className="v3-j32-actions">
        {electricityMissing ? <Link className="btn o" href="/m/rent/utilities" data-testid="bills-to-utilities">{c.toUtilities}</Link> : null}
        <Link className="btn txt" href={view.excluded.length === 1 ? `/m/leases/${view.excluded[0].leaseId}` : "/m/leases"} data-testid="bills-to-lease">{c.toLease}</Link>
      </div>
    </section> : null}
    <section className="card v3-money-card">
      <table className="v3-money-table v3-r169-table v3-j32-table" data-testid="bills-table">
        <thead><tr>{[m.property, ...kinds.map(k => head[k]), m.total].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        {view.rows.map(row => {
          const { refused, failed, cells, total } = fullBillRowAmounts(row, view, locale, pendingDeposits);
          const notes = [
            row.firstBill && row.moveInDate ? fill(c.firstBill, { date: md(row.moveInDate) }) : null,
            row.moveOutDate ? fill(c.moveOut, { date: md(row.moveOutDate) }) : null,
          ].filter((n): n is string => !!n);
          const phone = refused ? null : cells.filter(x => x.display !== "none").map(x => `${head[x.kind]} ${x.text}`).join("・");
          const detail = refused ? null : breakdownLines(row, locale);
          const place = <>
            <strong>{displaySampleName(row.place)}</strong>{row.tenant && <span className="v3-money-sub">{displaySampleName(row.tenant)}</span>}
            {notes.map(n => <span key={n} className="v3-money-sub v3-j32-note" data-testid="bills-note">{n}</span>)}
            {row.pastEndDate && row.endDate && !nextLeaseHome(row) ? <span className="v3-money-sub v3-j32-note" data-testid="bills-past-end">{fill(words?.pastEnd ?? c.pastEnd, { date: md(row.endDate) })}</span> : null}
            {failed ? <span className="v3-r169-tag"><ManagerStatusTag status="未產生" data-testid="bills-not-generated">{m.notGenerated}</ManagerStatusTag></span> : null}
            {row.state === "ready" && row.lateDue ? <span className="v3-money-sub v3-j32-note" data-testid="bills-late-due">{fill(c.lateDue, { date: md(row.lateDue) })}</span> : null}
            {failed ? <span className="v3-money-sub" data-testid="bills-reason">{fullBillFailureMessage(view.failures[row.leaseId], locale)}</span> : null}
            {refused ? <span className="v3-money-sub" data-testid="bills-reason">{refusalText(row, locale, moveOut)}</span> : null}
            {moveOut?.act && ((row.pastEndDate && row.endDate) || (refused && row.reason === "move_out_unconfirmed"))
              ? <Link className="v3-j32-move-out" href={`/m/leases/${encodeURIComponent(row.leaseId)}?edit=moveout#lease-terms`} data-testid="bills-record-move-out">{recordMoveOutLabel(locale)}</Link> : null}
            {row.reason!=="deducted_from_deposit"&&row.parts.some(p=>p.state==="deducted_from_deposit")?<span className="v3-money-sub">{c.reasons.deducted_from_deposit}</span>:null}
            {phone ? <span className="v3-money-sub v3-j32-line" data-testid="bills-parts-line">{phone}</span> : null}
            {row.parts.map((p, i) => p.reasonCode === "electricity_as_registered" && p.amountMinor !== null ? <span key={i} className="v3-money-sub v3-j32-note" data-testid="bills-as-registered">{fill(c.daysAsRegistered,
              { start: md(p.periodStart), end: md(p.periodEnd), amount: money(p.amountMinor, row.currency) })}</span> : null)}
          </>;
          const tds = <>
            {cells.map(x => <td key={x.kind} data-label={head[x.kind]} data-kind={x.kind} data-cell={x.display}
              className="v3-money-amount v3-j32-col">{x.text}</td>)}
            <td data-label={m.total} className="v3-money-amount" data-testid="bills-row-total">{total}</td>
          </>;
          const breakdown = detail ? <>
            <p className="v3-j32-breakdown-title"><strong>{name(row)}</strong></p>
            <dl>{detail.lines.map((l, i) => <div key={i} className="v3-j32-breakdown-line">
              <dt>{l.label}{l.detail ? <span className="v3-money-sub">{l.detail}</span> : null}</dt><dd>{l.amount}</dd></div>)}</dl>
            {detail.notes.map(n => <p key={n} className="v3-money-sub">{n}</p>)}
          </> : null;
          return <FullBillRowGroup key={row.leaseId} leaseId={row.leaseId} state={row.state} place={place} cells={tds} breakdown={breakdown}
            colSpan={kinds.length + 2} collapse={c.collapse} />;
        })}
        {view.mode === "nothing" ? null : <tfoot>{totalRows.map(({ key, label, sum }) => <tr key={key} className="v3-r169-total" data-testid="bills-total" data-sum={key}>
          <td>{label}</td>
          {kinds.map(k => <td key={k} data-label={head[k]} data-kind={k} className="v3-money-amount v3-j32-col">{money(sum.byKind[k], sum.currency)}</td>)}
          <td data-label={m.total} className="v3-money-amount">{money(sum.totalMinor, sum.currency)}</td>
        </tr>)}</tfoot>}
      </table>
    </section>
  </div>;
}

