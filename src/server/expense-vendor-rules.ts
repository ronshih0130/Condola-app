export type ExpenseVendor = { id: string; name: string; /** Only when another one has the same name: the line that says which one it is. */ label?: string };

const SHORT = 4, LONG = 7;

/**
 * The vendors as the expense form receives them. Two with the same name are told apart by as many last digits of the phone as that takes, from
 * four up to seven. Never the whole number (eight digits after 09 would be a whole mobile number): staff who only record costs read this too.
 * Those still alike get a number, oldest first, as `rows` come.
 */
export function expenseVendors(rows: readonly { id: string; name: string; phone: string | null }[]): ExpenseVendor[] {
  const same = new Map<string, typeof rows[number][]>();
  for (const row of rows) same.set(row.name, [...same.get(row.name) ?? [], row]);
  const digits = (row: { phone: string | null }) => (row.phone ?? "").replace(/\D/g, "");
  return rows.map(row => {
    const group = same.get(row.name)!;
    if (group.length < 2) return { id: row.id, name: row.name };
    const line = (one: typeof row) => {
      const mine = digits(one), others = group.filter(other => other.id !== one.id).map(digits);
      if (mine.length <= SHORT) return one.name;
      let long = SHORT;
      while (long <= LONG && long < mine.length && others.some(other => other.endsWith(mine.slice(-long)))) long += 1;
      return `${one.name} …${mine.slice(-(long > LONG || long >= mine.length ? SHORT : long))}`;
    };
    const text = line(row), alike = group.filter(other => line(other) === text);
    return { id: row.id, name: row.name, label: alike.length < 2 ? text : `${text} (${alike.findIndex(other => other.id === row.id) + 1})` };
  });
}
