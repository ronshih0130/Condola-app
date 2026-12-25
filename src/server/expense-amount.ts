/** Largest amount a form may save, in cents (10,000,000.00). */
export const MAX_EXPENSE_CENTS = 1_000_000_000;

/**
 * Form text to integer cents. At most two decimal digits.
 * Digits are concatenated, so a float is never scaled and rounded into cents.
 * Scientific notation, hex, extra decimals, zero, and amounts over the cap are NaN.
 */
export function parseAmountCents(raw: string) {
  const text = raw.replace(/,/g, "").trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return Number.NaN;
  const whole = match[1].replace(/^0+(?=\d)/, "");
  const frac = (match[2] ?? "").padEnd(2, "0");
  const digits = `${whole}${frac}`.replace(/^0+(?=\d)/, "");
  if (digits.length > String(MAX_EXPENSE_CENTS).length) return Number.NaN;
  const cents = Number(digits);
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_EXPENSE_CENTS) return Number.NaN;
  return cents;
}
