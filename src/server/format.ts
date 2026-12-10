import { translate, type Dict, type Locale } from "@/i18n";

function groupedAmount(minor: number | string, locale: Locale, digits: number) {
  return new Intl.NumberFormat(locale === "zh-TW" ? "zh-Hant-TW" : "en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(Math.abs(Number(minor)) / 100);
}

/** char(3) currency codes can arrive padded. TWD is matched after trim. */
function currencyCode(currency: string) {
  return currency.trim().toUpperCase();
}

/** TWD is an absolute NT$ amount, so zero is NT$0 and never −NT$0. Other currencies keep the ICU symbol. */
export function formatMoney(minor: number | string, currency: string, locale: Locale) {
  const code = currencyCode(currency);
  if (code === "TWD") return `NT$${groupedAmount(minor, locale, 0)}`;
  return new Intl.NumberFormat(locale === "zh-TW" ? "zh-Hant-TW" : "en-US", {
    style: "currency",
    currency: code,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(minor) / 100);
}

/** Billing month in front of an electricity line, as `2026年11月` with no zero-padded month. A label that already starts with that month stays as it is. */
export function electricityMonthLabel(period: string | null | undefined, description: string) {
  const text = description.trim();
  const match = period?.match(/^(\d{4})-(\d{2})/);
  const monthNumber = match ? Number(match[2]) : 0;
  if (!match || monthNumber < 1 || monthNumber > 12 || !text) return text;
  const month = `${match[1]}年${monthNumber}月`;
  if (text === month || text.startsWith(`${month} `)) return text;
  return `${month} ${text}`;
}

/** Absolute amount with an NT$ prefix for TWD, so zero is NT$0 and never −NT$0. */
export function moneyLabel(minor: number | string | bigint, currency: string, locale: Locale) {
  if (typeof minor === "bigint") {
    // Preserve the legacy TWD whole-yuan / other currency two-digit display,
    // but never convert exact minor units to floating point.
    const absolute = minor < 0 ? -minor : minor;
    const hundred = BigInt(100);
    const language = locale === "zh-TW" ? "zh-Hant-TW" : "en-US";
    const code = currencyCode(currency);
    if (code === "TWD") return `NT$${new Intl.NumberFormat(language).format((absolute + BigInt(50)) / hundred)}`;
    const fraction = (absolute % hundred).toString().padStart(2,"0");
    return new Intl.NumberFormat(language,{style:"currency",currency:code,minimumFractionDigits:2,maximumFractionDigits:2})
      .formatToParts(absolute / hundred).map(part=>part.type==="fraction" ? fraction : part.value).join("");
  }
  const code = currencyCode(currency);
  if (code === "TWD") return formatMoney(minor, code, locale);
  return formatMoney(Math.abs(Number(minor)), code, locale);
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

/** Signed TWD amounts keep the NT$ prefix. A negative uses an ASCII hyphen, and zero stays NT$0. */
export function signedMoneyLabel(minor: number | string | bigint, currency: string, locale: Locale) {
  const value = typeof minor === "bigint" ? minor : Number(minor);
  const label = moneyLabel(value, currency, locale);
  return value < 0 ? `-${label}` : label;
}

/** Statement page and statement PDF only. A negative uses U+2212, and zero stays NT$0. */
export function statementSignedMoney(minor: number | string | bigint, currency: string, locale: Locale) {
  const value = typeof minor === "bigint" || (typeof minor === "string" && /^-?\d+$/.test(minor)) || (typeof minor === "number" && Number.isSafeInteger(minor))
    ? BigInt(minor) : Number(minor);
  const label = moneyLabel(value, currency, locale);
  return value < 0 ? `\u2212${label}` : label;
}

/** Select the signed amount typography for the active brand. */
export function signedMoney(minor: number | string | bigint, currency: string, locale: Locale, v2: boolean) {
  return v2
    ? statementSignedMoney(minor, currency, locale)
    : signedMoneyLabel(minor, currency, locale);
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

export function formatRate(minorPerUnit: number | string, currency: string, locale: Locale) {
  const code = currencyCode(currency);
  if (code === "TWD") return `NT$${groupedAmount(minorPerUnit, locale, 2)}`;
  return new Intl.NumberFormat(locale === "zh-TW" ? "zh-Hant-TW" : "en-US", {
    style: "currency",
    currency: code,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(minorPerUnit) / 100);
}

export function formatDate(
  iso: string | Date | null | undefined,
  locale: Locale,
  calendar: "gregorian" | "roc",
  dict: Dict,
) {
  if (!iso) return "";
  const day = typeof iso === "string" ? iso.slice(0, 10) : iso.toISOString().slice(0, 10);
  const [year, month, date] = day.split("-").map(Number);
  if (!year || !month || !date) return "";
  if (calendar === "roc") {
    return translate(dict, "date.roc", { year: year - 1911, month, day: date });
  }
  return new Intl.DateTimeFormat(locale === "zh-TW" ? "zh-Hant-TW" : "en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, date)));
}
