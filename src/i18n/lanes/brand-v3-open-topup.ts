import type { Locale } from "../index";

/** MGT-151-AC7 (stories.md): what a tenant still owes after a sent 退租結算, for staff only. Nothing here says who holds the deposit. */
const copy = {
  "zh-TW": {
    line: "另有退租結算應補 {total}・{n} 份租約",
    list: "退租結算尚有應補",
    amount: "尚應補 {amount}",
    noBill: "這位租客沒有待收的帳單，但退租結算尚應補 {amount}。請到退租結算記錄此筆款項。",
    withBills: "退租結算另有應補 {amount}。如果收到的是此筆款項，請到退租結算記錄。",
    go: "前往退租結算",
  },
  en: {
    line: "Plus {total} owed after move-out settlements · Leases: {n}",
    list: "Still owed after move-out settlement",
    amount: "{amount} still owed",
    noBill: "This tenant has no open bill, but still owes {amount} from the move-out settlement. Please record the payment there.",
    withBills: "This tenant also owes {amount} from the move-out settlement. If this payment is for that, please record it there.",
    go: "Go to move-out settlement",
  },
};
export const openTopupCopy = (locale: Locale) => copy[locale];
