/** 分攤方式 and 每度電價 as 編輯物件 shows them, read from the property's main meter. */
export function shownElectricity(meter: { split_method: string | null; rate_minor: string | null }) {
  const split = ({ days_occupied: "days", sub_meter: "sub", even: "even" } as Record<string, string>)[meter.split_method ?? ""] ?? "";
  const rate = Number(meter.rate_minor || NaN) / 100;
  return { split, rate: Number.isFinite(rate) ? String(rate) : "" };
}

/** MGT-241-AC8, 3.0: 每度電價 as the homes and rooms that are read have it. `rates`: their different prices, 0 for none, or null when
 * nothing is read; then the meter's price stands, as before, unless the homes and rooms keep different ones from before 平均分攤 (`kept`, a
 * room without one with that of its home, 0 for none).
 * With several there is none to show, and an empty field changes none. */
export function shownRates(property: { split_method: string | null; rate_minor: string | null; rates: number[] | null; kept: number[] | null }) {
  const { split, rate } = shownElectricity(property), prices = property.rates ?? ((property.kept?.length ?? 0) > 1 ? property.kept! : []);
  return { split, rate: !prices.length ? rate : prices.length === 1 && prices[0] > 0 ? String(prices[0]) : "", mixed: prices.length > 1 };
}

/** A bill `b` that somebody typed. MGT-241: the one that a registration without a bill makes up from its highest price is for the
 * database's limit only, so 編輯物件 never shows it as 台電帳單金額. */
export const REAL_BILL_SQL = "NOT EXISTS (SELECT 1 FROM utility_allocation_runs r WHERE r.utility_bill_id = b.id AND r.inputs->>'billTyped' = 'false')";
