/**
 * Spec-Change: MGT-157-AC9, AC13 (CoS 2026-12-24). A bill can be settled from the deposit, so the older readers that are pinned to an earlier
 * revision also read that part: it isn't owed any more and it isn't a payment. Each edit must match exactly once in the earlier text.
 */
function edit(source: string, edits: readonly (readonly [string, string])[]): string {
  return edits.reduce((text, [from, to]) => {
    if (text.split(from).length !== 2) throw new Error(`MGT-157-AC9 expected edit did not match exactly once: ${from.slice(0, 80)}`);
    return text.replace(from, () => to);
  }, source);
}

const QUERIES: readonly (readonly [string, string])[] = [
  ["      paid: string;\n      balance: string;\n      currency: string;\n      due_date: string;\n",
   "      paid: string;\n      settled: string;\n      balance: string;\n      currency: string;\n      due_date: string;\n"],
  ["total_minor::text AS total, paid_minor::text AS paid,\n",
   "total_minor::text AS total, paid_minor::text AS paid, deposit_settled_minor::text AS settled,\n"],
  ["rentUtilityDueMinor(invoiceLines, Number(invoice.paid));",
   "rentUtilityDueMinor(invoiceLines, Number(invoice.paid) + Number(invoice.settled));"],
  ["      received: string;\n      balance: string;\n      due_date: string | null;\n      reported: boolean;\n",
   "      received: string;\n      settled: string;\n      balance: string;\n      due_date: string | null;\n      reported: boolean;\n"],
  ["coalesce(inv.received, 0)::text AS received,\n",
   "coalesce(inv.received, 0)::text AS received, coalesce(inv.settled, 0)::text AS settled,\n"],
  ["           SELECT coalesce(sum(i.total_minor), 0) AS due,\n                  coalesce(sum(i.paid_minor), 0) AS received,\n",
   "           SELECT coalesce(sum(i.total_minor - i.deposit_settled_minor), 0) AS due,\n                  coalesce(sum(i.paid_minor), 0) AS received, coalesce(sum(i.deposit_settled_minor), 0) AS settled,\n"],
  ["many<{ id: string; paid: string; balance: string; status: string; currency: string }>(",
   "many<{ id: string; paid: string; settled: string; balance: string; status: string; currency: string }>("],
  ["SELECT id::text, paid_minor::text AS paid, balance_minor::text AS balance, status::text, currency\n",
   "SELECT id::text, paid_minor::text AS paid, deposit_settled_minor::text AS settled, balance_minor::text AS balance, status::text, currency\n"],
  ["tenantBillLines(invoiceLines, Number(invoice.paid));",
   "tenantBillLines(invoiceLines, Number(invoice.paid) + Number(invoice.settled));"],
  ["    const dueMinor = balance;\n",
   "    const dueMinor = balance;\n    // MGT-157-AC9: nothing is owed, but not because all of it was paid.\n    const depositSettled = dueMinor <= 0 && (await maybe<{ settled: boolean }>(client,\n      \"SELECT EXISTS (SELECT 1 FROM invoices WHERE lease_id = $1 AND deposit_settled_minor > 0) AS settled\", [leaseId]))?.settled === true;\n"],
  ["    return { lease, dueMinor, balance, paidMinor, currency: lease.currency,",
   "    return { lease, dueMinor, balance, paidMinor, depositSettled, currency: lease.currency,"],
];
const HISTORY: readonly (readonly [string, string])[] = [
  ["total:string;paid:string;balance:string;due_on:string;currency:string};",
   "total:string;paid:string;settled:string;balance:string;due_on:string;currency:string};"],
  ["paid_minor::text paid,balance_minor::text balance,due_date::text due_on,currency::text FROM public.invoices",
   "paid_minor::text paid,deposit_settled_minor::text settled,balance_minor::text balance,due_date::text due_on,currency::text FROM public.invoices"],
  ["paid:safeMinor(i.paid),balance:safeMinor(i.balance),dueOn:i.due_on}));",
   "paid:safeMinor(i.paid),settled:safeMinor(i.settled),balance:safeMinor(i.balance),dueOn:i.due_on}));"],
  ["   const rows=await c.query<LineRow>(`SELECT il.invoice_id::text,il.charge_type::text,il.amount_minor::text amount,il.description,i.period_start::text,il.line_no,i.invoice_number FROM public.invoice_lines il JOIN public.invoices i ON i.org_id=il.org_id AND i.id=il.invoice_id WHERE il.org_id=$1::uuid AND il.invoice_id=ANY($2::uuid[]) ORDER BY il.invoice_id,il.line_no`,[s.orgId,open.map(i=>i.id)]);\n",
   "   const rows=await c.query<LineRow>(`SELECT il.invoice_id::text,il.charge_type::text,il.amount_minor::text amount,il.description,i.period_start::text,il.line_no,i.invoice_number FROM public.invoice_lines il JOIN public.invoices i ON i.org_id=il.org_id AND i.id=il.invoice_id WHERE il.org_id=$1::uuid AND il.invoice_id=ANY($2::uuid[]) ORDER BY il.invoice_id,il.line_no`,[s.orgId,open.map(i=>i.id)]);\n   // MGT-157-AC13: what the deposit took for a bill that is still open reads as an offset on it, never as something paid.\n   for(const i of open)if(i.settled!=='0'){const own=rows.rows.filter(x=>x.invoice_id===i.id);if(own.length)rows.rows.push({...own[0],charge_type:'other',amount:`-${i.settled}`,description:'',line_no:Math.max(...own.map(x=>x.line_no))+1});}\n"],
];

export const withDepositSettledQueries = (source: string): string => edit(source, QUERIES);
export const withDepositSettledTenantHistory = (source: string): string => edit(source, HISTORY);
