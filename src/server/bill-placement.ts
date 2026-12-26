import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { tenantBillLines, type ChargeLine } from "./money";
import { paidPerLineBig, PAYMENT_ORDER_BIG } from "./owner-net-ledger-rules";

type Kind = "rent" | "utility" | "other" | "none";
type Share = { kind: Kind; amount: string }[];
type Receipt = { id: string; amount: string; share: Share } | { id: string; reverse: true };
export type BillHistory = { receipts: Receipt[]; current: Share };
type Line = { charge_type: string; amount_minor: string | number; description?: string | null };
const zero = BigInt(0);
const min = (a: bigint, b: bigint) => a < b ? a : b;

/** MGT-236-AC4/AC6. Input lines in line_no order, events in report turn up to
 * the first send, then in time order. All output arrays index the input lines.
 * Only cash persists across receipts. Reserve each version's actual kinds
 * against the remaining lines, including when a reversal has opened a gap. */
export function placeBill(lines: readonly Line[], { receipts, current }: BillHistory) {
  const charges = lines.map(l => ({ charge_type: l.charge_type, amount_minor: BigInt(l.amount_minor), description: l.description ?? null }));
  const capacity = paidPerLineBig(charges, zero).map(l => l.asked);
  const remaining = [...capacity];
  const order = lines.map<{ i: number; rank: number; kind: Kind }>(({ charge_type: type }, i) => ({
    i, rank: PAYMENT_ORDER_BIG.indexOf(type), kind: type === "rent" || type === "utility" ? type : type === "deposit" ? "none" : "other",
  })).sort((a, b) => a.rank - b.rank);
  const byAllocation = new Map<string, bigint[]>();

  function reserve(share: Share) {
    const left = { rent: zero, utility: zero, other: zero, none: zero };
    for (const part of share) left[part.kind] += BigInt(part.amount);
    const held = lines.map(() => zero);
    for (const { i, kind } of order) {
      if (remaining[i] <= zero) continue;
      held[i] = min(left[kind], remaining[i]);
      left[kind] -= held[i];
    }
    return held;
  }

  for (const event of receipts) {
    if ("reverse" in event) {
      const paid = byAllocation.get(event.id);
      if (!paid) throw new Error("Missing reversed allocation");
      paid.forEach((n, i) => { remaining[i] += n; });
      byAllocation.delete(event.id);
      continue;
    }
    const held = reserve(event.share), paid = lines.map(() => zero);
    let cash = BigInt(event.amount);
    for (const { i } of order) {
      if (cash === zero) break;
      if (remaining[i] <= zero) continue;
      paid[i] = min(cash, remaining[i] - held[i]);
      remaining[i] -= paid[i];
      cash -= paid[i];
    }
    byAllocation.set(event.id, paid);
  }
  const held = reserve(current);
  return { byAllocation, held, paid: capacity.map((n, i) => n - remaining[i]), open: remaining.map((n, i) => n - held[i]) };
}

type Bill = { id: string; has_sent_deduction?: boolean };
/** Only IDs from the caller's org-scoped, RLS-visible invoices. History stays
 * server-side. In particular a tenant must never receive another payer's rows.
 * The invoice marker survives a void. Ordinary bills need no history query. */
export async function loadBillHistories(client: Client, orgId: string, bills: readonly Bill[], turns?: Record<string, string>) {
  const ids = [...new Set(bills.filter(b => b.has_sent_deduction).map(b => b.id))];
  if (!ids.length) return new Map<string, BillHistory>();
  const { rows } = await asService(client, () => client.query<{ id: string; history: BillHistory }>(
    `SELECT i.id, app.b011_bill_history(i.org_id,i.id,'infinity',$3::jsonb) AS history
       FROM public.invoices i WHERE i.org_id=$1 AND i.id=ANY($2::uuid[]) AND i.has_sent_deduction`,
    [orgId, ids, turns ?? {}]));
  const histories = new Map(rows.map(row => [row.id, row.history]));
  if (ids.some(id => !histories.get(id))) throw new Error("Missing sent bill history");
  return histories;
}

/** Preserve the tenant's display order and offset wording. AC13 lists gross
 * outstanding charges with a separate deduction, the other pages show net. */
export function openBillLines(lines: ChargeLine[], history: BillHistory, offset?: string) {
  const { paid, held } = placeBill(lines, history);
  // Subtract actual fills from the raw lines. Let tenantBillLines apply credits
  // once, retaining any credit larger than the electricity it cancels.
  const outstanding = lines.map((line, i) => ({
    ...line, amount_minor: Number(BigInt(line.amount_minor) - paid[i] - (offset ? zero : held[i])),
  }));
  if (offset && offset !== "0") outstanding.push({ ...lines[0], charge_type: "other", amount_minor: -Number(offset), description: "" });
  return tenantBillLines(outstanding, 0);
}

type PageLine = { invoice_id: string; charge_type: string; amount: string; description: string; period_start?: string | null; line_no?: number };

/** Shared by the lease, tenant bill and payment history. Sort only the marked
 * bills, leaving each page's existing query and row order for the others. */
export async function loadOpenBills(client: Client, orgId: string, bills: readonly (Bill & { settled: string })[],
  rows: readonly PageLine[], showOffset = false) {
  const histories = await loadBillHistories(client, orgId, bills);
  const result = new Map<string, ReturnType<typeof openBillLines>>();
  for (const bill of bills) {
    const history = histories.get(bill.id);
    if (!history) continue;
    const lines = rows.filter(l => l.invoice_id === bill.id).sort((a, b) => (a.line_no ?? 0) - (b.line_no ?? 0))
      .map(l => ({ ...l, amount_minor: Number(l.amount) }));
    result.set(bill.id, openBillLines(lines, history, showOffset ? bill.settled : undefined));
  }
  return result;
}
