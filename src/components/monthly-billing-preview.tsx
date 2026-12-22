import { makeT } from '@/i18n';
import { formatLedgerMinor, statementHistoryTime } from '@/server/owner-net-ledger-presentation';
import { monthlyBillingCopy } from '@/i18n/monthly-billing-preview';
import { Cell, RfTable } from '@/components/rf';
import Link from '@/components/link';
import { formatConfiguredMinor, type CurrencyConfig } from '@/server/monthly-rent-operation-plan';
import type { MonthlyBillingPlan } from '@/server/monthly-billing-plan';
import type { MonthlyBillPreviewDTO } from '@/server/monthly-bill-types';

type RentProps = { plan: MonthlyBillingPlan | null; locale: string; v3?: boolean; timezone?: string };

export function MonthlyBillingPreview({fullBill, ...rent}:RentProps & {fullBill?:MonthlyBillPreviewDTO|null}) {
 return <>
  <RentBillingPreview {...rent} />
  {fullBill != null ? (
   <section data-testid="monthly-full-bill">
    <p>components: {fullBill.components.length}</p>
    <p>netMinor: {fullBill.netMinor}</p>
    <p>carryMinor: {fullBill.carryMinor}</p>
   </section>
  ) : null}
 </>;
}

function RentBillingPreview({plan,locale,v3,timezone}:RentProps) {
 const t=monthlyBillingCopy(locale);
 if (!plan) return <p>{t.unavailable}</p>;
 if (plan.kind==='incomplete') return <p role="status" data-testid="monthly-incomplete">{t.incomplete}</p>;
 const sep = locale === "zh-TW" ? "：" : ": ";
 const translate = makeT(locale === "zh-TW" ? "zh-TW" : "en");
 function amount(value: string | null, currency: string, config: CurrencyConfig | null) {
  if (value === null || !config) return t.moneyUnavailable;
  const decimal = formatConfiguredMinor(value, config);
  if (!v3) return decimal;
  // Preserve configured precision (including significant digits beyond displayDecimals).
  const [whole, fraction = ""] = decimal.split(".");
  const label = formatLedgerMinor(BigInt(whole + fraction), currency, fraction.length, locale);
  return <span className="v3-finance-value">{label}</span>;
 }
 return <section data-testid="monthly-preview" className={v3 ? "v3-rent-preview" : undefined}>
  <p>{t.period}{sep}{plan.period.start} – {plan.period.end}</p>
  <p>{t.asOf}{sep}{v3 ? statementHistoryTime(plan.asOf, timezone ?? "") : plan.asOf}</p>
  <p>{t.rentOnly}</p><p>{t.unknown}</p><p>{t.unresolvedCount}{sep}{plan.unresolvedCount}</p>
  {plan.rows.length===0 ? <p>{t.empty}</p> : <RfTable testId="monthly-rows">
   <thead><tr><th>{t.property}</th><th className={v3 ? "v3-currency" : undefined}>{t.currency}</th><th className={v3 ? "num" : undefined}>{t.amount}</th><th>{t.due}</th><th>{t.state}</th><th>{t.detail}</th></tr></thead>
   <tbody>{plan.rows.map(row => <tr key={row.leaseId}>
    <Cell label={t.property}>{row.propertyName} · {row.unitLabel}</Cell>
    <Cell label={t.currency} className={v3 ? "v3-currency" : undefined}>{row.currency}</Cell>
    <Cell label={t.amount} className={v3 ? "num" : undefined}>{amount(row.rentMinor,row.currency,row.currencyConfig)}</Cell>
    <Cell label={t.due}>{row.dueDate??t.reason.due_day_unavailable}</Cell>
    <Cell label={t.state}>
     {t[row.state]}{row.reason ? ` · ${t.reason[row.reason as keyof typeof t.reason] ?? t.unresolved}`:''}
     {row.evidenceRefs.map(ref=><small key={ref.lineId}> {t.invoice}{sep}{ref.invoiceNumber}</small>)}
     {row.components.length ? <ul aria-label={t.components}>{row.components.map(c=><li key={`${c.kind}-${c.id}`}>{c.kind==='utility'?t.utility:t.charge}{sep}{t.reason[c.reason as keyof typeof t.reason]??t.unresolved}</li>)}</ul>:null}
    </Cell>
    <Cell label={t.detail}><Link className="btn" data-testid="monthly-rent-detail-link" href={`/m/rent/monthly-preview/${row.leaseId}?month=${encodeURIComponent(plan.month)}`} aria-label={`${t.detailFor} ${row.propertyName} ${row.unitLabel}`}>{t.openDetail}</Link></Cell>
   </tr>)}</tbody>
  </RfTable>}
  <ul data-testid="monthly-subtotals">{plan.subtotals.map(s => <li key={s.currency}>
   {v3 ? <>{translate("i_report_total")}{sep}{amount(s.amountMinor,s.currency,s.currencyConfig)} · {translate("i_search_total", {total:s.count})}</>
    : <>{s.currency}{sep}{amount(s.amountMinor,s.currency,s.currencyConfig)} ({s.count})</>}
  </li>)}</ul>
 </section>;
}
