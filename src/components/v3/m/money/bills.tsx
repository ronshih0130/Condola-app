"use client";

import { HeldLeases } from "./held-leases";
import React, { useActionState, type ReactNode } from "react";
import Link from "@/components/link";
import { unstable_rethrow } from "next/navigation";
import type { Locale } from "../../../../i18n";
import { brandV3NavigationCopy } from "../../../../i18n/lanes/brand-v3";
import { fill, mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { monthlyRentCopy } from "../../../../i18n/monthly-rent-preview";
import type { BillLease, BillTotals, BillsView } from "../../../../server/b169-bills";
import { moneyLabel } from "../../../../server/format";
import { adjacentBillMonth, billsHref } from "../../../../server/b169-paths";
import { MonthSwitch } from "../../month-switch";
import { displaySampleName } from "@/sample-name";
import { ManagerStatusTag } from "../status-tag";
import { EmptyIllustration } from "../../../empty-illustration";

type BillsAction = (formData: FormData) => void | Promise<BillsView | null | void>;

/** An unacknowledged submission keeps the previous preview and the original retry digests (MGT-169-AC7). */
export function failedBillsView(previous: BillsView | null, formData: FormData): BillsView | null {
  if (!previous) return null;
  const retryable = new Set(previous.entries.map(entry => entry.split(":")[0]));
  const submitted = new Map<string, string>();
  for (const entry of formData.getAll("lease").slice(0, 2000)) {
    if (typeof entry !== "string" || !/^([0-9a-f-]{36}):([0-9a-f]{64})$/.test(entry)) continue;
    const leaseId = entry.split(":")[0];
    if (retryable.has(leaseId) && !submitted.has(leaseId)) submitted.set(leaseId, entry);
  }
  if (submitted.size === 0) return previous;
  return { ...previous, mode: "part",
    entries: previous.entries.map(entry => submitted.get(entry.split(":")[0]) ?? entry),
    failures: [...new Set([...previous.failures, ...submitted.keys()])],
    conflicts: previous.conflicts.filter(leaseId => !submitted.has(leaseId)),
  };
}

export async function submitBillsView(previous: BillsView | null, formData: FormData, action: BillsAction): Promise<BillsView | null> {
  try {
    const result = await action(formData);
    return result === undefined ? previous : result;
  } catch (error) {
    unstable_rethrow(error);
    return failedBillsView(previous, formData);
  }
}

/**
 * R1-BILL, rent only for the J3 pilot (MGT-169-AC6/AC7; R35-BILL-RENT, R35-BILL-DONE, R35-BILL-PART). Columns 物件・租客,
 * 租金 and 合計 only: 電費 and 其他 are not columns at all (never an empty —). The lead keeps R1-BILL's form with 尚未 and
 * adds the rent-only line. Result states:
 *  - all generated: the lead with the total and the outline money-area button (toMoney) to this month; no solid button;
 *  - some not generated: the part lead and generated-only total; Design hub #332 reserves the danger tag, failure
 *    reason, part hint and retry button for failed attempts in this visit. Other ready rows show preview amounts;
 *    either button sends only the leases that can still be generated.
 * The solid button exists only while monthly_rent_posting is ON too (posting); otherwise the page is a preview.
 */
/** The bill preview's way between this month and the next. Earlier months have no arrow: 「產生」 bills every lease of the page, also for months that were paid before Condola (MGT-225). */
export function BillsMonth({ month, current, locale }: { month: string; current?: string; locale: Locale }) {
  if (!current) return null;
  const arrow = (offset: number, sign: string) => { const to = adjacentBillMonth(month, offset); return <Link href={billsHref(to)} aria-label={to}>{sign}</Link>; };
  return <MonthSwitch month={month} locale={locale} previous={month > current && arrow(-1, "‹")} next={month <= current && arrow(1, "›")} />;
}

/** MGT-169-AC9: while the bills are made, how many, in the place of the small line under the lead. */
export function BillsMaking({ n, pending, locale, children }: { n: number; pending: boolean; locale: Locale; children: ReactNode }) {
  const c = mgt169Copy(locale);
  return <>{pending ? null : children}<p className="v3-r169-making" role="status" data-testid="bills-making">{pending ? n === 1 ? c.makingOne : fill(c.making, { n }) : ""}</p></>;
}

export function BillsPage({ view: initialView, locale, posting, action, addLease = false, current, importDeposits }: {
  importDeposits?: boolean;
  view: BillsView; locale: Locale; posting: boolean; action: BillsAction;
  /** R1-BILL empty frame: 「補上租約」 for admins only (Ron 2026-11-30). */
  addLease?: boolean;
  /** This month, for the arrows (BillsMonth). */ current?: string;
}) {
  const [view, submit, pending] = useActionState(
    (previous: BillsView | null, formData: FormData) => submitBillsView(previous, formData, action), initialView);
  if (!view) return <BillsFailed locale={locale} retryHref={billsHref(initialView.month)} reload />;
  const c = mgt169Copy(locale), reasons = monthlyRentCopy(locale).reasons;
  const hasFailures = view.failures.length > 0;
  const month = Number(view.month.slice(5));
  const title = <div className="v3-money-title"><span>{brandV3NavigationCopy(locale).money} › {c.billsTitle}</span><BillsMonth month={view.month} current={current} locale={locale} /></div>;
  // R1-BILL empty frame (no active lease): illustration, the sentence and 「補上租約」 for admins; never NT$0 or 0 份租約.
  if (view.mode === "empty") return <div className="v3-money v3-r169-bills" data-testid="bills-v3" data-mode="empty" data-month={view.month}>
    {title}
    <HeldLeases held={view.held} count={view.heldCount} locale={locale} importDeposits={importDeposits} />
    <section className="card v3-r169-empty" data-testid="bills-empty">
      <EmptyIllustration name="doc" />
      <h1>{fill(c.emptyTitle, { month })}</h1>
      <p>{c.emptyReason}</p>
      {addLease && <Link className="btn pri" href="/m/leases/new" data-testid="bills-add-lease">{c.addLease}</Link>}
    </section>
  </div>;
  // No known amount (a counted bill without its amount) is —, never NT$0 (T-NUM-ZERO).
  const amount = (totals: BillTotals) => totals.amounts.length
    ? totals.amounts.map(item => moneyLabel(item.amountMinor, item.currency, locale)).join("・") : "—";
  const money = (row: BillLease) => row.amountMinor === null ? "—" : moneyLabel(row.amountMinor, row.currency, locale);
  const counted = view.mode === "preview" ? view.ready : view.generated;
  const lead = view.mode === "nothing" ? fill(c.emptyTitle, { month })
    : view.mode === "preview" ? fill(c.previewLead, { month, n: view.ready.count, amount: amount(view.ready) })
    : view.mode === "done" ? fill(c.doneLead, { month, n: view.generated.count, amount: amount(view.generated) })
    : fill(c.partLead, { month, n: view.generated.count, k: view.missing });
  const form = (label: string) => posting && view.entries.length > 0 ? <form action={submit} className="v3-r169-generate">
    <input type="hidden" name="month" value={view.month} />
    {view.entries.map(entry => <input key={entry} type="hidden" name="lease" value={entry} />)}
    <button type="submit" className="btn pri" disabled={pending} aria-busy={pending || undefined} data-testid="bills-generate">{pending ? c.working : label}</button>
  </form> : null;
  const primary = view.mode === "preview" ? form(fill(c.generate, { month }))
    : view.mode === "done" ? <Link className="btn o" href={`/m/payments?month=${encodeURIComponent(view.month)}&tab=all`} data-testid="bills-to-money">{c.toMoney}</Link>
    : view.mode === "part" ? form(hasFailures ? c.retry : fill(c.generate, { month })) : null;
  // Ron 2026-11-30: a lease that could be generated and was not says why: 「狀態已變更，請重新整理。」 after
  // rejected_conflict, else 「沒有存成功，請再試一次。」 (rejected_disabled, an unexpected error, or no answer).
  const failure = (row: BillLease) => view.conflicts.includes(row.leaseId) ? c.conflict : c.saveFailed;
  return <div className="v3-money v3-r169-bills" data-testid="bills-v3" data-mode={view.mode} data-month={view.month}>
    {title}
    <header className="v3-money-lead v3-r169-lead">
      <div><h1 data-testid="bills-lead">{lead}</h1>
        <BillsMaking n={view.entries.length} pending={pending} locale={locale}>{view.mode === "preview" ? <p data-testid="bills-rent-only">{c.rentOnly}</p> : hasFailures ? <p data-testid="bills-part-hint">{c.partHint}</p> : null}</BillsMaking></div>
      {primary}
    </header>
    <HeldLeases held={view.held} count={view.heldCount} locale={locale} importDeposits={importDeposits} />
    <section className="card v3-money-card">
      <table className="v3-money-table v3-r169-table" data-testid="bills-table">
        <thead><tr>{[c.property, c.rent, c.total].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>
          {view.rows.map(row => {
            // A lease the pilot cannot bill: its B-008 reason and 「—」, never counted, never 「未產生」.
            const refused = row.state === "unsupported";
            const failed = view.failures.includes(row.leaseId);
            return <tr key={row.leaseId} data-testid="bills-row" data-state={row.state}>
              <td><strong>{displaySampleName(row.place)}</strong>{row.tenant && <span className="v3-money-sub">{displaySampleName(row.tenant)}</span>}
                {failed && <span className="v3-r169-tag"><ManagerStatusTag status="未產生" data-testid="bills-not-generated">{c.notGenerated}</ManagerStatusTag></span>}
                {failed && <span className="v3-money-sub" data-testid="bills-reason">{failure(row)}</span>}
                {refused && row.reason && <span className="v3-money-sub" data-testid="bills-reason">{reasons[row.reason]}</span>}</td>
              <td data-label={c.rent} className="v3-money-amount">{refused ? "—" : money(row)}</td>
              <td data-label={c.total} className="v3-money-amount">{refused || failed ? "—" : money(row)}</td>
            </tr>;
          })}
        </tbody>
        {view.mode === "nothing" ? null : <tfoot><tr className="v3-r169-total" data-testid="bills-total">
          <td>{view.mode === "part" ? fill(c.generated, { n: view.generated.count }) : fill(c.leases, { n: counted.count })}</td>
          <td data-label={c.rent} className="v3-money-amount">{amount(counted)}</td>
          <td data-label={c.total} className="v3-money-amount">{amount(counted)}</td>
        </tr></tfoot>}
      </table>
    </section>
  </div>;
}

/** MGT-169-AC8 / components spec §7: the skeleton in the loaded positions; no number, date or count while loading. */
export function BillsLoading({ label }: { label: string }) {
  return <div className="v3-money v3-r169-bills" aria-busy="true" aria-label={label}>
    {[0, 1, 2, 3].map(n => <div className="v3-r169-skeleton" key={n} aria-hidden="true" />)}
  </div>;
}

/** MGT-169-AC8: a read failure is 「目前無法載入，請再試一次。」 with 「再試一次」 (the same address). */
export function BillsFailed({ locale, retryHref, reload = false }: { locale: Locale; retryHref: string; reload?: boolean }) {
  const c = mgt169Copy(locale);
  return <div className="v3-money v3-r169-bills" data-testid="bills-failed">
    <div className="v3-money-title"><span>{brandV3NavigationCopy(locale).money} › {c.billsTitle}</span></div>
    <section className="card v3-money-notice" role="alert"><p>{c.readFailed}</p>{reload ? <a className="btn o" href={retryHref}>{c.retry}</a> : <Link className="btn o" href={retryHref}>{c.retry}</Link>}</section>
  </div>;
}
