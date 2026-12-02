import type { T } from "./index";
import { toMinor } from "../server/money";
import { moneyLabel } from "../server/format";

// The allocation writer uses all positive balances of open/partially-paid invoices,
// not the rent-and-electricity-only default amount in the staff dialog.
export function unpaidBalanceMinor(invoices: readonly { status: string; balance: string }[]) {
  return invoices.reduce((sum, invoice) =>
    invoice.status === "open" || invoice.status === "partially_paid"
      ? sum + Math.max(0, Number(invoice.balance)) : sum, 0);
}

export function partialPaymentCopy(t: T, amount: string, unpaidMinor: number, currency: string) {
  const minor = toMinor(Number(amount.trim()));
  return Number.isSafeInteger(minor) && Number.isSafeInteger(unpaidMinor) && minor > 0 && minor < unpaidMinor
    ? t("i_partial_pay", { amount: moneyLabel(unpaidMinor, currency, "zh-TW") }) : "";
}
