import type { Locale } from "../index";

// TEN-64 (adopted, CoS, 2026-12-22, zh and en): the open bills of leases that have ended, on 繳款 and 首頁. A waiting
// report, the failed read and 「查看已結束合約」 are the sentences these pages already have.
const copy = {
  "zh-TW": {
    title: "已結束租約的帳單",
    due: "待繳 {amount}",
    waiting: "{amount}・等待{company}確認",
    one: "{place}的租約已結束，還有 {amount}待繳。",
    several: "有 {n} 份已結束的租約還有帳單待繳。",
  },
  en: {
    title: "Bills from ended leases",
    due: "{amount} due",
    waiting: "{amount} · waiting for {company} to confirm",
    one: "Your lease at {place} has ended. {amount} is still due.",
    several: "{n} ended leases still have bills to pay.",
  },
};
export function tenantEndedBillsCopy(locale: Locale) { return copy[locale]; }
