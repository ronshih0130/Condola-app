import React from "react";
import Link from "next/link";
import type { Locale } from "../../../../i18n";
import { brandV3NavigationCopy } from "../../../../i18n/lanes/brand-v3";
import { fill, mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { monthlyRentCopy } from "../../../../i18n/monthly-rent-preview";
import type { BillLease, BillTotals, BillsView } from "../../../../server/b169-bills";
import { moneyLabel } from "../../../../server/format";
import { moneyHref } from "../../../../server/money-page";
import { displaySampleName } from "../../../../server/sandbox-data";
import { ManagerStatusTag } from "../status-tag";

/**
 * R1-BILL, rent only for the J3 pilot (MGT-169-AC6/AC7; R35-BILL-RENT, R35-BILL-DONE, R35-BILL-PART). Columns 物件・租客,
 * 租金 and 合計 only: 電費 and 其他 are not columns at all (never an empty —). The lead keeps R1-BILL's form with 尚未 and
 * adds the rent-only line. Result states:
 *  - all generated: the lead with the total and the outline money-area button (toMoney) to this month; no solid button;
 *  - some not generated: the lead and 「請查看原因後再試一次。」; each such row has the danger tag 「未產生」 and the existing
 *    message for its cause; the total row 「{n} 份已產生」 counts generated bills only; the only solid button is 「再試一次」,
 *    which sends only the leases that can still be generated.
 * The solid button exists only while monthly_rent_posting is ON too (posting); otherwise the page is a preview.
 */
export function BillsPage({ view, locale, posting, action }: {
  view: BillsView; locale: Locale; posting: boolean; action: (formData: FormData) => void | Promise<void>;
}) {
  const c = mgt169Copy(locale), reasons = monthlyRentCopy(locale).reasons;
  const month = Number(view.month.slice(5));
  // No known amount (nothing counted, or a counted bill without its amount) is —, never NT$0 (T-NUM-ZERO).
  const amount = (totals: BillTotals) => totals.amounts.length
    ? totals.amounts.map(item => moneyLabel(item.amountMinor, item.currency, locale)).join("・") : "—";
  const money = (row: BillLease) => row.amountMinor === null ? "—" : moneyLabel(row.amountMinor, row.currency, locale);
  const generatedTotal = view.mode === "preview" ? view.ready : view.generated;
  const lead = view.mode === "preview" ? fill(c.previewLead, { month, n: view.ready.count, amount: amount(view.ready) })
    : view.mode === "done" ? fill(c.doneLead, { month, n: view.generated.count, amount: amount(view.generated) })
    : fill(c.partLead, { month, n: view.generated.count, k: view.missing });
  const form = (label: string) => posting && view.entries.length > 0 ? <form action={action} className="v3-r169-generate">
    <input type="hidden" name="month" value={view.month} />
    {view.entries.map(entry => <input key={entry} type="hidden" name="lease" value={entry} />)}
    <button type="submit" className="btn pri" data-testid="bills-generate">{label}</button>
  </form> : null;
  const primary = view.mode === "preview" ? form(fill(c.generate, { month }))
    : view.mode === "done" ? <Link className="btn o" href={moneyHref(view.month, "all")} data-testid="bills-to-money">{c.toMoney}</Link>
    : form(c.retry);
  // A failed row's message: the planner's existing reason, else the approved GS-02 save failure.
  const failure = (row: BillLease) => row.state === "unsupported" && row.reason ? reasons[row.reason] : c.saveFailed;
  return <div className="v3-money v3-r169-bills" data-testid="bills-v3" data-mode={view.mode} data-month={view.month}>
    <div className="v3-money-title"><span>{brandV3NavigationCopy(locale).money} › {c.billsTitle}</span></div>
    <header className="v3-money-lead v3-r169-lead">
      <div><h1 data-testid="bills-lead">{lead}</h1>
        {view.mode === "preview" ? <p data-testid="bills-rent-only">{c.rentOnly}</p> : view.mode === "part" ? <p data-testid="bills-part-hint">{c.partHint}</p> : null}</div>
      {primary}
    </header>
    <section className="card v3-money-card">
      <table className="v3-money-table v3-r169-table" data-testid="bills-table">
        <thead><tr>{[c.property, c.rent, c.total].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>
          {view.rows.map(row => {
            const missing = view.mode !== "preview" && row.state !== "generated";
            const blocked = view.mode === "preview" && row.state === "unsupported";
            return <tr key={row.leaseId} data-testid="bills-row" data-state={row.state}>
              <td><strong>{displaySampleName(row.place)}</strong>{row.tenant && <span className="v3-money-sub">{displaySampleName(row.tenant)}</span>}
                {missing && <span className="v3-r169-tag"><ManagerStatusTag status="未產生" data-testid="bills-not-generated">{c.notGenerated}</ManagerStatusTag></span>}
                {(missing || blocked) && <span className="v3-money-sub" data-testid="bills-reason">{failure(row)}</span>}</td>
              <td data-label={c.rent} className="v3-money-amount">{row.state === "unsupported" ? "—" : money(row)}</td>
              <td data-label={c.total} className="v3-money-amount">{missing || row.state === "unsupported" ? "—" : money(row)}</td>
            </tr>;
          })}
        </tbody>
        <tfoot><tr className="v3-r169-total" data-testid="bills-total">
          <td>{view.mode === "part" ? fill(c.generated, { n: view.generated.count }) : fill(c.leases, { n: generatedTotal.count })}</td>
          <td data-label={c.rent} className="v3-money-amount">{amount(generatedTotal)}</td>
          <td data-label={c.total} className="v3-money-amount">{amount(generatedTotal)}</td>
        </tr></tfoot>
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
export function BillsFailed({ locale, retryHref }: { locale: Locale; retryHref: string }) {
  const c = mgt169Copy(locale);
  return <div className="v3-money v3-r169-bills" data-testid="bills-failed">
    <div className="v3-money-title"><span>{brandV3NavigationCopy(locale).money} › {c.billsTitle}</span></div>
    <section className="card v3-money-notice" role="alert"><p>{c.readFailed}</p><Link className="btn o" href={retryHref}>{c.retry}</Link></section>
  </div>;
}
