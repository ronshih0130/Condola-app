/** 分攤方式 and 每度電價 as 編輯物件 shows them, read from the property's main meter. */
export function shownElectricity(meter: { split_method: string | null; rate_minor: string | null }) {
  const split = ({ days_occupied: "days", sub_meter: "sub", even: "even" } as Record<string, string>)[meter.split_method ?? ""] ?? "";
  const rate = Number(meter.rate_minor || NaN) / 100;
  return { split, rate: Number.isFinite(rate) ? String(rate) : "" };
}

/** MGT-241-AC8, 3.0: 每度電價 as the homes and rooms that are read have it. `rates`: their different prices, 0 for none, or null when
 * nothing is read; then the meter's price stands, as before. With several there is none to show, and an empty field changes none. */
export function shownRates(property: { split_method: string | null; rate_minor: string | null; rates: number[] | null }) {
  const { split, rate } = shownElectricity(property), prices = property.rates ?? [];
  return { split, rate: !prices.length ? rate : prices.length === 1 && prices[0] > 0 ? String(prices[0]) : "", mixed: prices.length > 1 };
}
