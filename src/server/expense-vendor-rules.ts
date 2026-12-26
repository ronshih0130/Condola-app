export type ExpenseVendor = { id: string; name: string; /** Only when another one has the same name: the line that says which one it is. */ label?: string };

const SHORT = 4, LONG = 7;

/**
 * The vendors as the expense form receives them. Several with the same name have a line each: `line`, as 派工 lists a vendor, and directly after the
 * name the last digits of the phone, four or as many as it takes, up to seven. Never the whole number (eight digits after 09 would be a whole mobile
 * number): staff who only record costs read this too. Lines still alike get a number, oldest first, as `rows` come. Both stand after the name because
 * a phone cuts off the end of a closed select.
 */
export function expenseVendors<Row extends { id: string; name: string; phone: string | null }>(rows: readonly Row[], line: (row: Row, name: string) => string): ExpenseVendor[] {
  const digits = (row: Row) => (row.phone ?? "").replace(/\D/g, "");
  return rows.map(row => {
    const same = rows.filter(other => other.name === row.name);
    if (same.length < 2) return { id: row.id, name: row.name };
    const named = (one: Row) => {
      const mine = digits(one), others = same.filter(other => other.id !== one.id).map(digits);
      if (mine.length <= SHORT) return one.name;
      let long = SHORT;
      while (long <= LONG && long < mine.length && others.some(other => other.endsWith(mine.slice(-long)))) long += 1;
      return `${one.name} …${mine.slice(-(long > LONG || long >= mine.length ? SHORT : long))}`;
    };
    const name = named(row), text = line(row, name), alike = same.filter(other => line(other, named(other)) === text);
    return { id: row.id, name: row.name, label: alike.length < 2 ? text : line(row, `${name} (${alike.findIndex(other => other.id === row.id) + 1})`) };
  });
}
