type Electricity = { split: string; rate: string };

/** MGT-238-AC2: would saving 編輯物件 write 分攤方式 and 每度電價 to every home and room of the property? The same reading as the server's
 * electricityKept: without a method nothing is written, and unchanged values stay as they are (5 and 5.0 are the same price). */
export function electricityGoesToAll(opened: Electricity, typed: Electricity) {
  const price = (raw: string) => (raw.trim() === "" ? null : Number(raw));
  return typed.split.trim() !== "" && (typed.split.trim() !== opened.split.trim() || price(typed.rate) !== price(opened.rate));
}
