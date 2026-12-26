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

/**
 * Spec-Change: MGT-236-AC4, AC6 (CoS 2026-12-25). Of a bill that ever had a sent deduction, the lease page, the tenant's bill and the payment
 * history show what bill-placement.ts leaves open per charge. Any other bill keeps its text above: `settled` is 0 there, and nothing more is asked.
 */
const PLACED_QUERIES: readonly (readonly [string, string])[] = [
  ["      paid: string;\n      settled: string;\n",
   "      paid: string;\n      settled: string;\n      has_sent_deduction: boolean;\n"],
  ["      `SELECT id::text, status::text, total_minor::text AS total, paid_minor::text AS paid, deposit_settled_minor::text AS settled,\n",
   "      `SELECT id::text, status::text, total_minor::text AS total, paid_minor::text AS paid, deposit_settled_minor::text AS settled, has_sent_deduction,\n"],
  ["    const open = invoices.filter((invoice) => invoice.status === \"open\" || invoice.status === \"partially_paid\");\n",
   "    const open = invoices.filter((invoice) => invoice.status === \"open\" || invoice.status === \"partially_paid\");\n    const placed = open.some(i => i.has_sent_deduction)\n      ? await (await import(\"./bill-placement\")).loadOpenBills(client, session.orgId, open, lines) : null;\n"],
  ["    const dueMinor = open.reduce((sum, invoice) => {\n",
   "    const dueMinor = open.reduce((sum, invoice) => {\n      const remaining = placed?.get(invoice.id);\n      if (remaining) return sum + remaining.reduce((n, l) =>\n        n + (l.chargeType === \"rent\" || l.chargeType === \"utility\" ? l.amountMinor : 0), 0);\n"],
  ["      return sum + rentUtilityDueMinor(invoiceLines, Number(invoice.paid) + Number(invoice.settled));\n",
   "      return sum + rentUtilityDueMinor(invoiceLines, Number(invoice.paid));\n"],
  ["      invoices,\n",
   "      invoices: invoices.map(({ id, status, total, paid, settled, balance, currency, due_date }) =>\n        ({ id, status, total, paid, settled, balance, currency, due_date })),\n"],
  ["    const invoices = due ? await many<{ id: string; paid: string; settled: string; balance: string; status: string; currency: string }>(\n",
   "    const invoices = due ? await many<{ id: string; paid: string; settled: string; has_sent_deduction: boolean; balance: string; status: string; currency: string }>(\n"],
  ["      `SELECT id::text, paid_minor::text AS paid, deposit_settled_minor::text AS settled, balance_minor::text AS balance, status::text, currency\n",
   "      `SELECT id::text, paid_minor::text AS paid, deposit_settled_minor::text AS settled, has_sent_deduction, balance_minor::text AS balance, status::text, currency\n"],
  ["      ? await many<{ invoice_id: string; charge_type: string; amount: string; description: string; period_start: string | null }>(\n",
   "      ? await many<{ invoice_id: string; charge_type: string; amount: string; description: string; period_start: string | null; line_no: number }>(\n"],
  ["          `SELECT il.invoice_id::text, il.charge_type::text, il.amount_minor::text AS amount, il.description,\n",
   "          `SELECT il.invoice_id::text, il.charge_type::text, il.amount_minor::text AS amount, il.description, il.line_no,\n"],
  ["            WHERE il.invoice_id = ANY($1::uuid[])`,\n          [invoices.map((invoice) => invoice.id)],\n        )\n      : [];\n",
   "            WHERE il.invoice_id = ANY($1::uuid[])`,\n          [invoices.map((invoice) => invoice.id)],\n        )\n      : [];\n    const placed = invoices.some(i => i.has_sent_deduction)\n      ? await (await import(\"./bill-placement\")).loadOpenBills(client, session.orgId, invoices, lines) : null;\n"],
  ["    const billLines = invoices.flatMap((invoice) => {\n",
   "    const billLines = invoices.flatMap((invoice) => {\n      const remaining = placed?.get(invoice.id);\n      if (remaining) return remaining;\n"],
  ["      return tenantBillLines(invoiceLines, Number(invoice.paid) + Number(invoice.settled));\n",
   "      return tenantBillLines(invoiceLines, Number(invoice.paid));\n"],
];
const PLACED_HISTORY: readonly (readonly [string, string])[] = [
  ["type InvoiceRow={id:string;status:string;total:string;paid:string;settled:string;balance:string;due_on:string;currency:string};\n",
   "type InvoiceRow={id:string;status:string;total:string;paid:string;settled:string;has_sent_deduction:boolean;balance:string;due_on:string;currency:string};\n"],
  ["  const invoices=await c.query<InvoiceRow>(`SELECT id::text,status::text,total_minor::text total,paid_minor::text paid,deposit_settled_minor::text settled,balance_minor::text balance,due_date::text due_on,currency::text FROM public.invoices WHERE org_id=$1::uuid AND lease_id=$2::uuid ORDER BY due_date,id`,[s.orgId,leaseId]);\n",
   "  const invoices=await c.query<InvoiceRow>(`SELECT id::text,status::text,total_minor::text total,paid_minor::text paid,deposit_settled_minor::text settled,has_sent_deduction,balance_minor::text balance,due_date::text due_on,currency::text FROM public.invoices WHERE org_id=$1::uuid AND lease_id=$2::uuid ORDER BY due_date,id`,[s.orgId,leaseId]);\n"],
  ["  let lines:TenantBillLine[]=[],monthlyDue:MonthlyDuePeriod[]=[];\n",
   "  const lines:TenantBillLine[]=[];\n  let monthlyDue:MonthlyDuePeriod[]=[];\n"],
  ["   const rows=await c.query<LineRow>(`SELECT il.invoice_id::text,il.charge_type::text,il.amount_minor::text amount,il.description,i.period_start::text,il.line_no,i.invoice_number FROM public.invoice_lines il JOIN public.invoices i ON i.org_id=il.org_id AND i.id=il.invoice_id WHERE il.org_id=$1::uuid AND il.invoice_id=ANY($2::uuid[]) ORDER BY il.invoice_id,il.line_no`,[s.orgId,open.map(i=>i.id)]);\n",
   "   const rows=await c.query<LineRow>(`SELECT il.invoice_id::text,il.charge_type::text,il.amount_minor::text amount,il.description,i.period_start::text,il.line_no,i.invoice_number FROM public.invoice_lines il JOIN public.invoices i ON i.org_id=il.org_id AND i.id=il.invoice_id WHERE il.org_id=$1::uuid AND il.invoice_id=ANY($2::uuid[]) ORDER BY il.invoice_id,il.line_no`,[s.orgId,open.map(i=>i.id)]);\n   const placed = open.some(i => i.has_sent_deduction)\n     ? await (await import(\"./bill-placement\")).loadOpenBills(c, s.orgId, open, rows.rows, true) : null;\n"],
  ["   lines=open.flatMap(i=>tenantBillLines(rows.rows.filter(x=>x.invoice_id===i.id).map(x=>({charge_type:x.charge_type,amount_minor:safeMinor(x.amount),description:x.description,period_start:x.period_start})),safeMinor(i.paid)));\n",
   "   for (const invoice of open) {\n     const own = placed?.get(invoice.id) ?? tenantBillLines(rows.rows.filter(x => x.invoice_id === invoice.id).map(x => ({\n       charge_type: x.charge_type, amount_minor: safeMinor(x.amount), description: x.description, period_start: x.period_start,\n     })), safeMinor(invoice.paid));\n     if (sumMinor(own.map(x => x.amountMinor)) !== safeMinor(invoice.balance)) return unavailable;\n     lines.push(...own);\n   }\n"],
  ["   for (const invoice of open) { const own=tenantBillLines(rows.rows.filter(x=>x.invoice_id===invoice.id).map(x=>({charge_type:x.charge_type,amount_minor:safeMinor(x.amount),description:x.description,period_start:x.period_start})),safeMinor(invoice.paid)); if(sumMinor(own.map(x=>x.amountMinor))!==safeMinor(invoice.balance))return unavailable; }\n",
   ""],
];

export const withDepositSettledQueries = (source: string): string => edit(edit(source, QUERIES), PLACED_QUERIES);
export const withDepositSettledTenantHistory = (source: string): string => edit(edit(source, HISTORY), PLACED_HISTORY);
