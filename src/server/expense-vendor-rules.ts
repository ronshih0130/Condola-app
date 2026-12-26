export type ExpenseVendor = { id: string; name: string; /** Only when another one has the same name: the line that says which one it is. */ label?: string };

const SHORT = 4, LONG = 7;

/**
 * The vendors as the expense form receives them. Two with the same name have a line each: `line`, as 派工 lists a vendor, and when two lines are
 * alike as many last digits of the phone as it takes, from four up to seven. Never the whole number (eight digits after 09 would be a whole mobile
 * number): staff who only record costs read this too. Those still alike get a number, oldest first, as `rows` come.
 */
export function expenseVendors<Row extends { id: string; name: string; phone: string | null }>(rows: readonly Row[], line: (row: Row) => string): ExpenseVendor[] {
  const digits = (row: Row) => (row.phone ?? "").replace(/\D/g, "");
  return rows.map(row => {
    const same = rows.filter(other => other.name === row.name);
    if (same.length < 2) return { id: row.id, name: row.name };
    const alike = same.filter(other => line(other) === line(row));
    if (alike.length < 2) return { id: row.id, name: row.name, label: line(row) };
    const withDigits = (one: Row) => {
      const mine = digits(one), others = alike.filter(other => other.id !== one.id).map(digits);
      if (mine.length <= SHORT) return line(one);
      let long = SHORT;
      while (long <= LONG && long < mine.length && others.some(other => other.endsWith(mine.slice(-long)))) long += 1;
      return `${line(one)} …${mine.slice(-(long > LONG || long >= mine.length ? SHORT : long))}`;
    };
    const text = withDigits(row), left = alike.filter(other => withDigits(other) === text);
    return { id: row.id, name: row.name, label: left.length < 2 ? text : `${text} (${left.findIndex(other => other.id === row.id) + 1})` };
  });
}
