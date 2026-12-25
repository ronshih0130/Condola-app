import { makeT, type Locale } from "@/i18n";
import { feeReturnedName } from "@/i18n/lanes/brand-v3-settled-report";
import { addDays } from "./money";
import { validIsoDate } from "./monthly-billing-rules";
import { CALC_S3_POLICY } from "./statement-offsets";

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

/** MGT-218-AC3: a cost of which the owner pays only a part says so after its name. The words aren't stored with the report, only that it is a part. */
export const costName = (name: string, line: { ownerPart?: boolean }, locale: Locale) => line.ownerPart ? makeT(locale)("i_stmt_owner_part", { title: name }) : name;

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

/** Invoice rates are numeric(18,6) minor units. Shift the decimal exactly,
 * retaining fractional rates (e.g. electricity) without rounding the bill. */
export function statementUnitPrice(minor: string, currency: string, locale: Locale) {
  if (!/^-?\d+(?:\.\d{1,6})?$/.test(minor)) return "—";
  const code = currency.trim().toUpperCase();
  // en-US supplies the statement's NT$ prefix in both languages.
  const language = code === "TWD" || locale === "en" ? "en-US" : "zh-Hant-TW";
  return new Intl.NumberFormat(language, {
    style: "currency", currency: code, minimumFractionDigits: code === "TWD" ? 0 : 2, maximumFractionDigits: 8,
  }).format(`${minor}e-2` as Intl.StringNumericLiteral).replace(/^-/, "−");
}

/** Postgres daterange uses an exclusive upper bound. These are calendar days. */
export function statementServicePeriod(period: string | null) {
  const bounds = period?.match(/^\[([^,]+),([^,]+)\)$/);
  if (!bounds || !validIsoDate(bounds[1]) || !validIsoDate(bounds[2]) || bounds[1] >= bounds[2]) return null;
  return `${bounds[1]} – ${addDays(bounds[2], -1)}`;
}

export function isS3Statement(policy?: string | null) {
  return policy === CALC_S3_POLICY;
}

/** MGT-213-AC6: how an amount stands in the owner's report. What lowers 應匯 has a minus sign, a cost that comes back has none, so that the
 * column adds up to 應匯. `key` is a line of the sum or the type of a row under it. Stored amounts stay as they are. */
export function shownMinor(key: string, minor: ExactMinor): bigint {
  const value = exactMinor(minor);
  return isDeduction(key) ? -value : value;
}
/** The sign of a deduction is ordinary: it isn't red, as a negative balance is. */
export const isDeduction = (key: string) => ["management_fee", "expenses", "expense", "payouts"].includes(key);

/** MGT-60-AC1 / RD-03. Format the version's stored amounts in screen order.
 * Test visibility in minor units before TWD display rounding. */
export function s3StatementRows(row: StatementFigures<ExactMinor> & {
  currency: string; directRent?: ExactMinor | null; prepayDraws?: ExactMinor;
}, locale: Locale) {
  const t = makeT(locale);
  const rows = [
    ["opening", "i_opening", row.opening],
    ["company_rent", "i_charge_rent", row.rent],
    ["other_income", "i_stmt_collected_charges", row.other],
    ["direct_rent", "i_stmt_direct_rent", row.directRent ?? 0],
    ["management_fee", exactMinor(row.fee) < BigInt(0) ? null : "i_fee", row.fee],
    ["expenses", "i_stmt_advances", row.expenses],
    ["prepay_draws", "i_stmt_prepay_draws", row.prepayDraws ?? 0],
    ["payouts", "i_payouts", row.payouts],
    ["closing", "i_stmt_payable_closing", row.closing],
  ] as const;
  return rows.flatMap(([key, label, value]) => {
    const affectsBalance = key !== "direct_rent" && key !== "prepay_draws";
    if ((!affectsBalance || key === "other_income") && exactMinor(value) === BigInt(0)) return [];
    return [{ key, label: label ? t(label) : feeReturnedName(locale), amount: statementSignedMoney(shownMinor(key, value), row.currency, locale), affectsBalance }];
  });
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

