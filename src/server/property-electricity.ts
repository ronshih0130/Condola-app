/** 分攤方式 and 每度電價 as 編輯物件 shows them, read from the property's main meter. */
export function shownElectricity(meter: { split_method: string | null; rate_minor: string | null }) {
  const split = ({ days_occupied: "days", sub_meter: "sub", even: "even" } as Record<string, string>)[meter.split_method ?? ""] ?? "";
  const rate = Number(meter.rate_minor || NaN) / 100;
  return { split, rate: Number.isFinite(rate) ? String(rate) : "" };
}
