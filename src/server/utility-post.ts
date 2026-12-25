/**
 * Whole-NT$ electricity shares.
 * Integer arithmetic only: a unit has a handful of rooms, so this stays cheap on a Workers request.
 *
 * Split mode (分表) rounds the unit total half-up, then gives leftover NT$1 to the largest
 * fractional parts. Ties break by key ascending, so the same inputs always post the same dollars.
 * Each mode (依電表度數) rounds that meter on its own.
 */

export type ElectricityMethod = "submeter" | "by_reading" | "shared" | "tenant_direct";

const KWH_SCALE = 1000;
const RATE_SCALE = 10000;
export const MAX_RATE_MAJOR = 10000;
export const MAX_KWH = 1_000_000;
const ZERO = BigInt(0);
const ONE = BigInt(1);
const HUNDRED_THOUSAND = BigInt(100000);
const TEN_MILLION = BigInt(10000000);

export function isPostableMethod(method: string | null | undefined): method is "submeter" | "by_reading" | "even" {
  return method === "submeter" || method === "by_reading" || method === "even";
}

/** Owner keeps master-meter kWh that no room meter recorded. Not split onto tenants. */
export const PUBLIC_POWER_RULE = "owner_public_kwh" as const;

/** Bill minus rate × total kWh. A negative result is a credit on the owner report. */
export const BILL_GAP_RULE = "owner_bill_minus_rate_times_kwh" as const;

/** Amber warning when the absolute gap is greater than this share of the bill. */
export const BILL_GAP_WARN_RATIO_NUM = 5;
export const BILL_GAP_WARN_RATIO_DEN = 100;

/** Master kWh minus the sum of room meters, in milli-kWh. Negative means the rooms exceed the bill. */
export function publicKwhMilli(totalMilli: number, roomSumMilli: number): number {
  if (!Number.isInteger(totalMilli) || !Number.isInteger(roomSumMilli)) return NaN;
  return totalMilli - roomSumMilli;
}

/** Signed whole-currency amount for kWh × rate. Negative kWh is a negative amount. */
export function signedUsageAmountMinor(currency: string, rateMajor: number, kwhMilliValue: number): number {
  if (!Number.isInteger(kwhMilliValue) || Number.isNaN(kwhMilliValue)) return NaN;
  const negative = kwhMilliValue < 0;
  const [row] = allocateUtilityMinor({
    currency,
    rateMajor,
    mode: "each",
    parts: [{ key: "kwh", kwhMilli: Math.abs(kwhMilliValue) }],
  });
  if (!row || !Number.isSafeInteger(row.amountMinor)) return NaN;
  return negative ? -row.amountMinor : row.amountMinor;
}

/**
 * Bill minus (rate × total kWh), in minor units.
 * Positive: the bill is higher than usage × rate. Negative: the bill is lower (a credit).
 */
export function billGapMinor(currency: string, rateMajor: number, totalKwhMilli: number, billMinor: number): number {
  const rated = signedUsageAmountMinor(currency, rateMajor, totalKwhMilli);
  if (!Number.isSafeInteger(rated) || !Number.isSafeInteger(billMinor)) return NaN;
  return billMinor - rated;
}

/** True when |bill − rate × total kWh| is more than 5% of the bill. */
export function billGapExceedsWarning(billMinor: number, gapMinor: number): boolean {
  if (!Number.isSafeInteger(billMinor) || !Number.isSafeInteger(gapMinor) || billMinor === 0) return false;
  return Math.abs(gapMinor) * BILL_GAP_WARN_RATIO_DEN > Math.abs(billMinor) * BILL_GAP_WARN_RATIO_NUM;
}

/**
 * Equal whole-currency shares of a bill. Every room gets the same floor share.
 * Leftover minor units are not given to a room; the caller posts them to the owner.
 */
export function evenSplitMinor(
  currency: string,
  billMinor: number,
  roomCount: number,
): { shareMinor: number; remainderMinor: number } | null {
  if (!Number.isSafeInteger(billMinor) || billMinor < 0 || !Number.isInteger(roomCount) || roomCount <= 0) return null;
  const spec = currency === "TWD" ? { minorPerUnit: 100 } : { minorPerUnit: 1 };
  if (billMinor % spec.minorPerUnit !== 0) return null;
  const units = billMinor / spec.minorPerUnit;
  const share = Math.floor(units / roomCount);
  const remainder = units - share * roomCount;
  return { shareMinor: share * spec.minorPerUnit, remainderMinor: remainder * spec.minorPerUnit };
}

export type DayPart = { from: string; to: string; days: number; amountMinor: number };

const DAY_MS = 86_400_000;
const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const isoDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

/**
 * MGT-208: one room of an even split by the days lived there. Every part and every empty stretch is bill ÷ rooms × its days ÷ the days
 * of the bill, rounded down once to a whole currency unit; `remainderMinor` is what that leaves of the room's share. Null when two
 * stays claim one day or a stay lies outside the bill: then no split is right.
 */
export function evenSplitByDays<T extends { from: string; to: string }>(currency: string, billMinor: number, rooms: number, from: string, to: string, stays: T[]):
  { parts: (T & DayPart)[]; empty: DayPart[]; remainderMinor: number } | null {
  const first = dayNumber(from), last = dayNumber(to), total = last - first + 1;
  const unit = currency === "TWD" ? 100 : 1, share = evenSplitMinor(currency, billMinor, rooms);
  if (!Number.isInteger(total) || total <= 0 || !share) return null;
  const amount = (days: number) => Number(BigInt(billMinor / unit) * BigInt(days) / BigInt(total * rooms)) * unit;
  const parts: (T & DayPart)[] = [], empty: DayPart[] = [];
  const gap = (start: number, end: number) => {
    if (end >= start) empty.push({ from: isoDay(start), to: isoDay(end), days: end - start + 1, amountMinor: amount(end - start + 1) });
  };
  let next = first;
  for (const stay of [...stays].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))) {
    const start = dayNumber(stay.from), end = dayNumber(stay.to);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < next || end < start || end > last) return null;
    gap(next, start - 1);
    parts.push({ ...stay, days: end - start + 1, amountMinor: amount(end - start + 1) });
    next = end + 1;
  }
  gap(next, last);
  return { parts, empty, remainderMinor: share.shareMinor - [...parts, ...empty].reduce((sum, part) => sum + part.amountMinor, 0) };
}

/** 11/16 from 2026-11-16. */
export const monthDay = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;

/** MGT-208-AC4: the bill line of a tenant who lived there for only some days of the bill. app.j32_full_bill_issue writes the same text. */
export const evenDaysDescription = (part: { from: string; to: string; days: number }) =>
  `電費（平均分攤，${monthDay(part.from)} 至 ${monthDay(part.to)}，共 ${part.days} 天）`;

const EVEN_DAYS = /^電費（平均分攤，(\d+\/\d+) 至 (\d+\/\d+)，共 (\d+) 天）$/;
export const isEvenDaysText = (description: string | null): description is string => description !== null && EVEN_DAYS.test(description);
/** That line's text for the tenant who reads it; it is stored in Chinese. Any other line stays as it is. */
export function tenantElectricityText(description: string, locale: string): string {
  const own = locale === "en" ? EVEN_DAYS.exec(description) : null;
  return own ? `Electricity (split evenly, ${own[1]} to ${own[2]}, ${own[3]} days)` : description;
}

/**
 * Bill usage when 平均分攤 has a bill and no total kWh.
 * utility_bills.total_usage must be > 0. Flooring to 0.001 kWh keeps the bill average at or above the rate.
 */
export function evenBillUsageMilli(billMinor: number, rateMajor: number): number {
  if (!Number.isSafeInteger(billMinor) || billMinor <= 0 || !(rateMajor > 0)) return 1;
  const rateMinor = Math.round(rateMajor * 100 * 1e6) / 1e6;
  if (!(rateMinor > 0)) return 1;
  const usageMilli = Math.floor((billMinor * 1000) / rateMinor);
  if (!Number.isSafeInteger(usageMilli) || usageMilli < 1) return 1;
  return usageMilli;
}

/** True when the stored bill average is below the charged rate, so the cap trigger would block a line. */
export function billAverageBelowRate(billMinor: number, usageMilli: number, rateMajor: number): boolean {
  if (!Number.isSafeInteger(billMinor) || billMinor < 0 || !Number.isSafeInteger(usageMilli) || usageMilli < 1 || !(rateMajor > 0)) {
    return true;
  }
  const average = (billMinor * 1000) / usageMilli;
  return rateMajor * 100 > average + 1e-6;
}

export function kwhMilli(kwh: number): number {
  if (!Number.isFinite(kwh) || kwh < 0 || kwh > MAX_KWH) return NaN;
  const milli = Math.round(kwh * KWH_SCALE);
  if (!Number.isSafeInteger(milli)) return NaN;
  return milli;
}

/** Current minus previous, in kWh to 3 decimals. A lower current reading is not a usage. */
export function meterUsageKwh(previous: number, current: number): number {
  if (!Number.isFinite(previous) || !Number.isFinite(current)) return NaN;
  if (previous < 0 || current < previous || current > MAX_KWH) return NaN;
  const milli = Math.round((current - previous) * KWH_SCALE);
  if (!Number.isSafeInteger(milli) || milli < 0) return NaN;
  return milli / KWH_SCALE;
}

/** One rate for allocation, the invoice text, the cap check, and the stored numeric. Four decimal places. */
export function normalizeRateMajor(rateMajor: number): number | null {
  if (!Number.isFinite(rateMajor) || rateMajor <= 0 || rateMajor > MAX_RATE_MAJOR) return null;
  const scaled = Math.round(rateMajor * RATE_SCALE);
  if (!Number.isSafeInteger(scaled) || scaled <= 0) return null;
  return scaled / RATE_SCALE;
}

export function rateMinorText(rateMajor: number): string {
  const normalized = normalizeRateMajor(rateMajor);
  if (normalized == null) return "";
  return (normalized * 100).toFixed(6);
}

/** rate_minor_per_unit is major × 100, stored as numeric(18,6). */
export function rateMajorFromStored(minorText: string): number {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(minorText.trim());
  if (!match) return NaN;
  const frac = (match[3] ?? "").padEnd(3, "0");
  let scaled = Number(match[2]) * 100 + Number(frac.slice(0, 2));
  if (frac[2] >= "5") scaled += 1;
  if (!Number.isSafeInteger(scaled)) return NaN;
  return (match[1] ? -scaled : scaled) / RATE_SCALE;
}

/** Parse a numeric(14,3) kWh string without binary float error. */
export function usageMilliFromText(value: string): number {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return NaN;
  const digits = match[3] ?? "";
  let milli = Number(match[2]) * KWH_SCALE + Number(digits.padEnd(3, "0").slice(0, 3));
  if (digits.length > 3 && digits[3] >= "5") milli += 1;
  return match[1] ? -milli : milli;
}

/** True when the charged rate is above the bill average. Integer compare, same boundary as the cap trigger. */
export function chargedRateExceedsBill(usageMilli: number, rateMajor: number, billMinor: number): boolean {
  const scaled = rateScaled(rateMajor);
  if (!Number.isFinite(scaled) || !Number.isInteger(usageMilli) || !Number.isFinite(billMinor)) return true;
  return BigInt(scaled) * BigInt(usageMilli) > BigInt(Math.trunc(billMinor)) * HUNDRED_THOUSAND;
}

export function rateScaled(rateMajor: number): number {
  if (!Number.isFinite(rateMajor) || rateMajor < 0) return NaN;
  return Math.round(rateMajor * RATE_SCALE);
}

function divRoundHalfUp(numer: bigint, denom: bigint): bigint {
  if (denom <= ZERO) return ZERO;
  const negative = numer < ZERO;
  const abs = negative ? -numer : numer;
  const rounded = (abs + denom / BigInt(2)) / denom;
  return negative ? -rounded : rounded;
}

function moneySpec(currency: string) {
  if (currency === "TWD") return { denom: TEN_MILLION, minorPerUnit: 100 };
  return { denom: HUNDRED_THOUSAND, minorPerUnit: 1 };
}

export function formatKwhMilli(milli: number): string {
  const abs = Math.abs(Math.trunc(milli));
  const whole = Math.floor(abs / KWH_SCALE);
  const frac = String(abs % KWH_SCALE).padStart(3, "0").replace(/0+$/, "");
  const text = frac ? `${whole}.${frac}` : String(whole);
  return milli < 0 ? `-${text}` : text;
}

export function formatRateScaled(scaled: number): string {
  const abs = Math.abs(Math.trunc(scaled));
  const whole = Math.floor(abs / RATE_SCALE);
  const frac = String(abs % RATE_SCALE).padStart(4, "0").replace(/0+$/, "");
  const text = frac ? `${whole}.${frac}` : String(whole);
  return scaled < 0 ? `-${text}` : text;
}

/** Invoice line copy. Traditional Chinese, with the kWh and the rate on the line. */
export function utilityLineDescription(kwhMilliValue: number, rateMajor: number): string {
  return `電費 ${formatKwhMilli(kwhMilliValue)} 度 × ${formatRateScaled(rateScaled(rateMajor))} 元`;
}

/** Smallest bill total (cents) whose average is at least the charged rate. */
export function billMinorCeil(totalKwhMilli: number, rateMajor: number): number {
  const numer = BigInt(totalKwhMilli) * BigInt(rateScaled(rateMajor));
  const denom = HUNDRED_THOUSAND;
  if (numer <= ZERO) return 0;
  return Number((numer + denom - ONE) / denom);
}

/**
 * One occupant keeps the reading the manager entered.
 * Two or more split that reading by occupancy days. Leftover milli-kWh goes to the largest fraction, then key.
 * A zero day total cannot be split.
 */
export function prorateMilli(
  parts: { key: string; days: number }[],
  totalMilli: number,
): { key: string; kwhMilli: number }[] | null {
  if (!Number.isInteger(totalMilli) || totalMilli < 0 || parts.length === 0) return null;
  if (parts.some((part) => !Number.isInteger(part.days) || part.days < 0)) return null;
  if (parts.length === 1) return [{ key: parts[0].key, kwhMilli: totalMilli }];
  const daysSum = parts.reduce((total, part) => total + part.days, 0);
  if (daysSum <= 0) return null;
  const drafted = parts.map((part) => {
    const numer = totalMilli * part.days;
    return { key: part.key, floor: Math.floor(numer / daysSum), frac: numer % daysSum };
  });
  let remainder = totalMilli - drafted.reduce((total, row) => total + row.floor, 0);
  const order = [...drafted].sort((a, b) => {
    if (a.frac !== b.frac) return a.frac > b.frac ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  const bonus = new Map<string, number>();
  for (const row of order) {
    if (remainder <= 0) break;
    bonus.set(row.key, 1);
    remainder -= 1;
  }
  return parts.map((part) => ({
    key: part.key,
    kwhMilli: (drafted.find((row) => row.key === part.key)?.floor ?? 0) + (bonus.get(part.key) ?? 0),
  }));
}

export function spreadCommonMilli(
  parts: { key: string; kwhMilli: number }[],
  totalMilli: number,
): { key: string; kwhMilli: number }[] | null {
  const sum = parts.reduce((total, part) => total + part.kwhMilli, 0);
  if (!Number.isInteger(totalMilli) || totalMilli < sum || parts.length === 0) return null;
  const common = totalMilli - sum;
  const order = [...parts].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const base = Math.floor(common / order.length);
  let extra = common - base * order.length;
  const add = new Map<string, number>();
  for (const part of order) {
    const bonus = extra > 0 ? 1 : 0;
    if (extra > 0) extra -= 1;
    add.set(part.key, base + bonus);
  }
  return parts.map((part) => ({ key: part.key, kwhMilli: part.kwhMilli + (add.get(part.key) ?? 0) }));
}

export type UtilityShare = { key: string; kwhMilli: number; amountMinor: number };

/**
 * `split` shares one rounded total. `each` rounds every meter alone.
 * Amounts are minor units. TWD amounts are whole NT$ (multiples of 100).
 */
export function allocateUtilityMinor(input: {
  currency: string;
  rateMajor: number;
  mode: "split" | "each";
  parts: { key: string; kwhMilli: number }[];
}): UtilityShare[] {
  const rate = BigInt(rateScaled(input.rateMajor));
  const spec = moneySpec(input.currency);
  const rows = input.parts.map((part) => ({ key: part.key, kwhMilli: part.kwhMilli }));
  if (input.mode === "each") {
    return rows.map((row) => ({
      key: row.key,
      kwhMilli: row.kwhMilli,
      amountMinor: Number(divRoundHalfUp(BigInt(row.kwhMilli) * rate, spec.denom)) * spec.minorPerUnit,
    }));
  }
  const weightSum = rows.reduce((total, row) => total + row.kwhMilli, 0);
  if (rows.length === 0 || weightSum <= 0) {
    return rows.map((row) => ({ ...row, amountMinor: 0 }));
  }
  const totalUnits = divRoundHalfUp(BigInt(weightSum) * rate, spec.denom);
  const drafted = rows.map((row) => {
    const numer = totalUnits * BigInt(row.kwhMilli);
    return { ...row, floor: numer / BigInt(weightSum), frac: numer % BigInt(weightSum) };
  });
  let remainder = totalUnits - drafted.reduce((total, row) => total + row.floor, ZERO);
  const order = [...drafted].sort((a, b) => {
    if (a.frac !== b.frac) return a.frac > b.frac ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  const bonus = new Map<string, bigint>();
  for (const row of order) {
    if (remainder <= ZERO) break;
    bonus.set(row.key, ONE);
    remainder -= ONE;
  }
  return drafted.map((row) => ({
    key: row.key,
    kwhMilli: row.kwhMilli,
    amountMinor: Number(row.floor + (bonus.get(row.key) ?? ZERO)) * spec.minorPerUnit,
  }));
}
