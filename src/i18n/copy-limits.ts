import type { T } from "./index";
import { PHOTO_LIMIT } from "../server/repair-rules";
import { MAX_PHOTO_BYTES } from "../lib/jpeg-size";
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

// Single-photo control reads files[0]; batch recovery can attach up to the ticket cap.
export function repairPhotoLimitCopy(t: T, batch: boolean) {
  return t("i_photo_limit", { n: batch ? PHOTO_LIMIT : 1, m: PHOTO_LIMIT });
}

export const idPhotoSizeVars = { size: `${MAX_PHOTO_BYTES / 1024} KB` };
