type Electricity = { split: string; rate: string };

/** MGT-238-AC2: would saving 編輯物件 write 分攤方式 and 每度電價 to every home and room of the property? The same reading as the server's
 * electricityKept: without a method nothing is written, and unchanged values stay as they are (5 and 5.0 are the same price).
 * `rooms` (MGT-241-AC8, 3.0): the page shows the rooms' prices, and then a changed price goes to all of them also without a method. */
export function electricityGoesToAll(opened: Electricity, typed: Electricity, rooms = false) {
  const price = (raw: string) => (raw.trim() === "" ? null : Number(raw));
  const other = price(typed.rate) !== price(opened.rate);
  return typed.split.trim() === "" ? rooms && other : typed.split.trim() !== opened.split.trim() || other;
}
