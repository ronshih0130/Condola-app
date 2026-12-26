// MGT-197: how an owner's management fee is charged. Pure rules, shared by the page and the server.
export type OwnerFeeKind = "percent" | "fixed" | "both" | "none";
export type OwnerFeeInput = { kind: unknown; percent?: unknown; amount?: unknown };
export type OwnerFeeProblem = "choose" | "percent" | "amount";
export type OwnerFeeValue = { kind: OwnerFeeKind; percentBp: number | null; amountMinor: string | null };

const decimal = (raw: unknown, places: number) => {
  const text = typeof raw === "string" ? raw.trim() : "";
  // Thousands separators only where they belong: 1,000 but not 1,00.
  if (!/^(?:\d{1,12}|\d{1,3}(?:,\d{3}){1,3})(?:\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ""] = text.replaceAll(",", "").split(".");
  if (/[1-9]/.test(fraction.slice(places))) return null;
  return BigInt(whole + fraction.slice(0, places).padEnd(places, "0"));
};

export type FeeField = "percent" | "amount";
/** A rate above 0 and up to 100 with at most two decimals, or an amount above 0 in the owner's currency. Both together: the amount in whole
 * units, and every wrong field is named. */
export function parseOwnerFee(input: OwnerFeeInput, minorUnit: number): { ok: true; value: OwnerFeeValue } | { ok: false; problem: OwnerFeeProblem; fields?: FeeField[] } {
  if (input.kind === "none") return { ok: true, value: { kind: "none", percentBp: null, amountMinor: null } };
  if (input.kind === "both") {
    const fields: FeeField[] = [];
    const bp = decimal(input.percent, 2), whole = decimal(input.amount, 0);
    if (!bp || bp > BigInt(10000)) fields.push("percent");
    if (!whole) fields.push("amount");
    if (fields.length) return { ok: false, problem: fields[0], fields };
    return { ok: true, value: { kind: "both", percentBp: Number(bp), amountMinor: whole!.toString() + "0".repeat(minorUnit) } };
  }
  if (input.kind === "percent") {
    const bp = decimal(input.percent, 2);
    return bp === null || bp <= BigInt(0) || bp > BigInt(10000) ? { ok: false, problem: "percent" }
      : { ok: true, value: { kind: "percent", percentBp: Number(bp), amountMinor: null } };
  }
  if (input.kind === "fixed") {
    const minor = decimal(input.amount, minorUnit);
    return minor === null || minor <= BigInt(0) ? { ok: false, problem: "amount" }
      : { ok: true, value: { kind: "fixed", percentBp: null, amountMinor: minor.toString() } };
  }
  return { ok: false, problem: "choose" };
}

export function addMonth(month: string, by = 1): string {
  const [year, number] = month.split("-").map(Number), at = year * 12 + number - 1 + by;
  return `${String(Math.floor(at / 12)).padStart(4, "0")}-${String(at % 12 + 1).padStart(2, "0")}`;
}

/** MGT-197-AC4: every month after the last issued report, up to next month. */
export function feeMonths(lastIssued: string, thisMonth: string): string[] {
  const first = addMonth(lastIssued), last = addMonth(thisMonth), months: string[] = [];
  for (let month = first; month <= last; month = addMonth(month)) months.push(month);
  return months.length ? months : [first];
}

const trim = (whole: string, fraction: string) => fraction.replace(/0+$/, "") ? `${whole}.${fraction.replace(/0+$/, "")}` : whole;
export const percentText = (bp: number) => trim(String(Math.floor(bp / 100)), String(bp % 100).padStart(2, "0"));
export function amountText(minor: string, minorUnit: number): string {
  const digits = minor.padStart(minorUnit + 1, "0"), cut = digits.length - minorUnit;
  return trim(digits.slice(0, cut).replace(/\B(?=(\d{3})+$)/g, ","), digits.slice(cut));
}

/**
 * The rule a month's report uses: in force on the last day of that month. The report itself, the list and the settings page read it here.
 * A rule for one property counts while the owner has that property, and an amount only in its own currency: it is never converted.
 */
export const feeRuleInForceSql = (org: string, owner: string, lastDay: string, currency: string) => `FROM management_agreements ma
  JOIN fee_rules fr ON fr.org_id=ma.org_id AND fr.id=ma.fee_rule_id
 WHERE ma.org_id=${org} AND ma.owner_contact_id=${owner}
   AND ma.effective_from <= ${lastDay} AND (ma.effective_to IS NULL OR ma.effective_to > ${lastDay})
   AND (ma.property_id IS NULL OR EXISTS (SELECT 1 FROM property_owners held WHERE held.org_id=ma.org_id AND held.owner_contact_id=ma.owner_contact_id
     AND held.property_id=ma.property_id AND (held.effective_to IS NULL OR held.effective_to >= date_trunc('month', ${lastDay})::date)))
   AND (fr.currency=${currency} OR fr.kind='percent' OR (coalesce(fr.fixed_amount_minor,0)=0 AND coalesce(fr.minimum_minor,0)=0))
 ORDER BY ma.property_id NULLS LAST LIMIT 1`;
