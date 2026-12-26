import { managementFeeBig, type BigFeeRule } from "./owner-net-ledger-rules";

/**
 * MGT-236: what a sent move-out settlement adds to an owner's report, beside the payments. The database keeps one entry for each change
 * (app.deposit_report_entries) and says which of them this report gets; nothing here chooses an entry. Pure.
 */

export type SettledKind = "rent" | "utility" | "other" | "cost";
/** `collector`: who received the money. */
export type SettledEntry = { id: string; property_id: string; kind: SettledKind; amount_minor: string; collector: "company" | "owner"; month: string };
/** Rent that an issued report counted and a correction takes back (AC12). `rule`, `rent_from`, `direct_minor`: what that report charged its fee on. */
export type SettledBack = { id: string; property_id: string; property_name: string; collector: "company" | "owner"; month: string; open_minor: string;
  rule: BigFeeRule | null; rent_from: string; direct_minor: string; /** AC9: counted outside the reports, before this existed. */ before_release: boolean };
export type SettledFacts = { entries: SettledEntry[]; back: SettledBack[] };

/** One entry as this report holds it. `amount_minor` is what it takes of it: less than the whole when there isn't enough rent, or 0. */
export type SettledRow = { id: string; property_id: string; kind: SettledKind; collector: "company" | "owner"; month: string; amount_minor: string;
  from_earlier: boolean; fee_back_minor: string };
/** Rent that this report leaves to the next ones. `fee`: part of the management fee comes back with it. `taken`: this report takes back some already. */
export type SettledOpen = { property: string; rent: string; net: string; fee: boolean; taken?: true };

type Bucket = { name: string; rent: bigint; directRent: bigint; utility: bigint; other: bigint };
const zero = BigInt(0);
const min = (a: bigint, b: bigint) => a < b ? a : b;

/** The fee that a report took with `amount` of its rent, the last of it first. */
function feeWith(back: SettledBack, taken: bigint, amount: bigint) {
  if (!back.rule) return zero;
  const base = BigInt(back.rent_from) + BigInt(back.direct_minor) - taken;
  const fee = managementFeeBig(back.rule, base) - managementFeeBig(back.rule, base - amount);
  return fee > zero ? fee : zero;
}

/** Whether two rules charge the same. Their names don't matter. */
const sameFee = (a: BigFeeRule, b: BigFeeRule | null) => b !== null && (a.rounding ?? 1) === (b.rounding ?? 1) &&
  a.kind === b.kind && (a.hybrid_mode ?? "") === (b.hybrid_mode ?? "") &&
  (["percent_bp", "fixed_amount_minor", "minimum_minor"] as const).every(key => BigInt(a[key] ?? 0) === BigInt(b[key] ?? 0));

/** AC15: what comes back of the fee, when any of it was taken at other terms than this report's own. The same terms need no words. */
export function feeReturned(rows: readonly SettledRow[], facts: SettledFacts, rule: BigFeeRule | null) {
  const returned = new Map(rows.filter(row => row.from_earlier).map(row => [row.id, BigInt(row.fee_back_minor)]));
  const differs = facts.back.some(back => back.rule && (returned.get(back.id) ?? zero) > zero && !sameFee(back.rule, rule));
  return differs ? String([...returned.values()].reduce((sum, fee) => sum + fee, zero)) : null;
}

/** Adds the entries to the amounts of the report's properties. Rent goes back only from the same property's rent, down to 0. */
export function countSettled(buckets: Map<string, Bucket>, facts: SettledFacts) {
  const rows: SettledRow[] = [];
  let costs = zero, feeBack = zero, feeBase = zero;
  for (const entry of facts.entries) {
    const bucket = buckets.get(entry.property_id), amount = BigInt(entry.amount_minor);
    // The owner no longer has the home, and the entry belongs to an earlier month, whose report the app before this one made without it. It
    // waits for 更正屋主報表 there.
    if (!bucket) continue;
    // What the owner collected is already the owner's: rent for the fee and for information, anything else nowhere (as for a payment).
    const counts = entry.collector === "company" || entry.kind === "rent";
    if (entry.collector === "owner") { if (entry.kind === "rent") bucket.directRent += amount; }
    else if (entry.kind === "rent") bucket.rent += amount;
    else if (entry.kind === "utility") bucket.utility += amount;
    else { bucket.other += amount; if (entry.kind === "cost") costs += amount; }
    rows.push({ id: entry.id, property_id: entry.property_id, kind: entry.kind, collector: entry.collector, month: entry.month,
      amount_minor: counts ? entry.amount_minor : "0", from_earlier: false, fee_back_minor: "0" });
  }
  // The month's own fee is on all of its rent. What goes back brings its own fee, as it was taken.
  const left = new Map<string, { property: string; rent: bigint; fee: bigint }>();
  for (const back of facts.back) {
    const bucket = buckets.get(back.property_id), open = BigInt(back.open_minor), key = back.collector === "company" ? "rent" : "directRent";
    const take = bucket && bucket[key] > zero ? min(open, bucket[key]) : zero, fee = feeWith(back, zero, take);
    if (bucket) bucket[key] -= take;
    // No report took a fee with it, so it lowers this month's.
    feeBase += back.before_release ? zero : take;
    feeBack += fee;
    rows.push({ id: back.id, property_id: back.property_id, kind: "rent", collector: back.collector, month: back.month, amount_minor: String(-take), from_earlier: true, fee_back_minor: String(fee) });
    if (open === take || back.collector !== "company") continue;
    const rest = left.get(back.property_id) ?? { property: back.property_name, rent: zero, fee: zero };
    rest.rent += open - take; rest.fee += feeWith(back, take, open - take);
    left.set(back.property_id, rest);
  }
  // AC15: the homes with a row below 0.
  const below = new Set(settledLines(rows).filter(line => line.amount < zero).map(line => line.property_id));
  const open: SettledOpen[] = [...left].map(([id, row]) => ({ property: row.property, rent: String(row.rent), net: String(row.rent - row.fee), fee: row.fee > zero, ...(below.has(id) ? { taken: true } : {}) }));
  return { rows, open, /** Homes for which this report takes back all that is left. */ taken: [...below].filter(id => !left.has(id)).map(id => buckets.get(id)!.name),
    /** What pays the owner's own costs before rent does (AC2a). */ costs: costs > zero ? costs : zero,
    /** Rent that was taken back but still carries this month's fee. */ feeBase, feeBack };
}

/** The rows an owner reads: one for each property, kind and month. A cost the owner bore stands with the other charges (AC7). */
export function settledLines(rows: readonly SettledRow[]) {
  const lines = new Map<string, { property_id: string; settled: "rent" | "utility" | "other"; month: string; amount: bigint }>();
  for (const row of rows) {
    if (row.collector !== "company") continue;
    const settled = row.kind === "cost" ? "other" : row.kind, key = `${row.property_id} ${settled} ${row.month}`;
    const line = lines.get(key) ?? { property_id: row.property_id, settled, month: row.month, amount: zero };
    line.amount += BigInt(row.amount_minor);
    lines.set(key, line);
  }
  return [...lines.values()].filter(line => line.amount !== zero);
}
