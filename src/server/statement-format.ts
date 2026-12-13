import type { Locale } from "@/i18n";

// Spec-Change: CALC-1 (hub b4142bfe calc-rows-proposed.md CALC-1/CALC-RPR; CoS 2026-12-10)
// Statement-only exact minor-unit presentation. Shared format.ts is unchanged.
/** Absolute amount with an NT$ prefix for TWD, so zero is NT$0 and never −NT$0. */
export function moneyLabel(minor: ExactMinor, currency: string, locale: Locale) {
  const value = exactMinor(minor);
  const absolute = value < 0 ? -value : value;
  const hundred = BigInt(100);
  const language = locale === "zh-TW" ? "zh-Hant-TW" : "en-US";
  const code = currency.trim().toUpperCase();
  if (code === "TWD") return `NT$${new Intl.NumberFormat(language).format((absolute + BigInt(50)) / hundred)}`;
  const fraction = (absolute % hundred).toString().padStart(2, "0");
  return new Intl.NumberFormat(language, { style: "currency", currency: code, minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .formatToParts(absolute / hundred).map(part => part.type === "fraction" ? fraction : part.value).join("");
}

export type StatementFigures<T = number> = {
  opening: T;
  rent: T;
  other: T;
  fee: T;
  expenses: T;
  payouts: T;
  closing: T;
};

/** Statement page and statement PDF only. A negative uses U+2212, and zero stays NT$0. */
export function statementSignedMoney(minor: ExactMinor, currency: string, locale: Locale) {
  const value = exactMinor(minor);
  const label = moneyLabel(value, currency, locale);
  return value < 0 ? `\u2212${label}` : label;
}

/** Select the signed amount typography for the active brand. */
export function signedMoney(minor: ExactMinor, currency: string, locale: Locale, v2: boolean) {
  const value = exactMinor(minor);
  return v2 ? statementSignedMoney(value, currency, locale)
    : value < 0 ? `-${moneyLabel(value, currency, locale)}` : moneyLabel(value, currency, locale);
}

type ExactMinor = number | string | bigint;
function exactMinor(value: ExactMinor): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new RangeError("Unsafe statement amount");
  return BigInt(value);
}
function safeMinorNumber(value: bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError("Unsafe statement amount");
  return n;
}

/** Period movement stored on owner_statements: rent + other − fee − expenses − payouts. */
export function statementPeriodNetBig(row: Pick<StatementFigures<ExactMinor>, "rent" | "other" | "fee" | "expenses" | "payouts">) {
  return exactMinor(row.rent) + exactMinor(row.other) - exactMinor(row.fee) - exactMinor(row.expenses) - exactMinor(row.payouts);
}

/** Compatibility for callers with safe numeric fixtures; presentation uses BigInt. */
export function statementPeriodNet(row: Pick<StatementFigures, "rent" | "other" | "fee" | "expenses" | "payouts">) {
  return safeMinorNumber(statementPeriodNetBig(row));
}

/** Month settlement. Signed payouts include reversals. */
export function ownerSettlementBig(row: StatementFigures<ExactMinor>) {
  const zero = BigInt(0);
  const nonnegative = (value: ExactMinor) => { const n = exactMinor(value); return n < zero ? zero : n; };
  const fee = nonnegative(row.fee);
  const expenses = exactMinor(row.expenses);
  const rent = nonnegative(row.rent);
  const other = nonnegative(row.other);
  const costs = fee + expenses;
  const net = rent + other - costs;
  return {
    opening: exactMinor(row.opening),
    rent,
    other,
    fee,
    expenses,
    payouts: exactMinor(row.payouts),
    closing: exactMinor(row.closing),
    costs,
    net,
    owes: net < zero ? -net : zero,
    payable: net > zero ? net : zero,
  };
}

export function ownerSettlement(row: StatementFigures) {
  const figures = ownerSettlementBig(row);
  return Object.fromEntries(Object.entries(figures).map(([key,value])=>[key,safeMinorNumber(value)])) as {
    [K in keyof typeof figures]: number
  };
}

