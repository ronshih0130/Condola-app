/**
 * B-066 (VEN-19-AC6): exact estimate amounts. Strings and BigInt only, never Number, so minor units 0 to 4 and
 * the whole bigint range format exactly (moneyLabel divides by 100 through Number, which is wrong here).
 * Client-safe: no server imports.
 */
const MAX = BigInt("9223372036854775807");
const AMOUNT = /^(0|[1-9][0-9]{0,18})$/;

function scaleOk(minorUnit: unknown): minorUnit is number {
  return typeof minorUnit === "number" && Number.isInteger(minorUnit) && minorUnit >= 0 && minorUnit <= 4;
}
function group(digits: string) {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 「NT$7,600」, 「NT$7,600.50」, 「USD 7,600.50」. Throws on anything malformed (the caller shows a read error). */
export function formatEstimateAmount(amountMinor: string, currency: string, minorUnit: number): string {
  const code = typeof currency === "string" ? currency.trim() : "";
  if (typeof amountMinor !== "string" || !AMOUNT.test(amountMinor) || BigInt(amountMinor) > MAX
    || !/^[A-Z]{3}$/.test(code) || !scaleOk(minorUnit)) throw new Error("Malformed estimate amount");
  const amount = BigInt(amountMinor);
  const unit = BigInt(10) ** BigInt(minorUnit);
  const major = group((amount / unit).toString());
  const frac = minorUnit ? (amount % unit).toString().padStart(minorUnit, "0") : "";
  if (code === "TWD") return `NT$${major}${frac && /[1-9]/.test(frac) ? `.${frac}` : ""}`;
  return `${code} ${major}${frac ? `.${frac}` : ""}`;
}

/** The vendor's typed amount (「7,600」 or 「7600.5」) as a minor-unit string, or null when invalid or too large. */
export function parseEstimateAmount(text: string, minorUnit: number): string | null {
  if (typeof text !== "string" || !scaleOk(minorUnit)) return null;
  const value = text.trim();
  const match = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return null;
  const fraction = match[2] ?? "";
  if (match[2] !== undefined && (minorUnit === 0 || fraction.length > minorUnit)) return null;
  const digits = match[1].replace(/,/g, "") + fraction.padEnd(minorUnit, "0");
  const amount = BigInt(digits);
  if (amount > MAX) return null;
  return amount.toString();
}
