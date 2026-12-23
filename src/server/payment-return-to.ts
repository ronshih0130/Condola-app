/** Exact local payment destinations only; never decode or normalize untrusted input. */
export function paymentReturnTo(value: unknown): string {
  return typeof value === "string" && (/^\/m\/(payments|rent)(\/list)?(\?month=\d{4}-\d{2}&tab=(all|yours|overdue|future|paid))?$/.test(value)
    // MGT-165: retain the month-page summary selection after the existing confirmation action.
    || /^\/m\/payments\?month=\d{4}-\d{2}&tab=needs_(overdue|reported|due_today)$/.test(value)
    // MGT-200-AC6: the month 月結 sent staff from.
    || /^\/m\/payments\?month=\d{4}-\d{2}&tab=(all|yours|overdue|future|paid|needs_(overdue|reported|due_today))&close=\d{4}-\d{2}$/.test(value))
    && !/[\r\n]/.test(value) ? value : "/m/payments";
}
