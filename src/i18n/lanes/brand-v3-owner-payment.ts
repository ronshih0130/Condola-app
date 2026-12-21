import { makeT, type Locale } from "../index";
import { mgt169Copy } from "./brand-v3-mgt169";

const roles: Record<string, string> = {
  owner: "i_role_owner", admin: "i_role_admin", manager: "i_role_manager",
  accountant: "i_role_accountant", maintenance: "i_role_maintenance",
};

export function ownerActorLabel(role: string | null, name: string | null, locale: Locale) {
  const key = roles[role ?? ""];
  const label = key ? makeT(locale)(key) : "—";
  return locale === "en" ? `${label} ${name ?? "—"}` : `${label}${name ?? "—"}`;
}

// OWN-38 — PROPOSED hub #507 (EN); approved zh-TW.
export function ownerPaymentCopy(locale: Locale) {
  const en = locale === "en";
  const t = makeT(locale);
  return {
    ...mgt169Copy(locale),
    confirm: en ? t("i_confirm_received") : "確認已收到",
    pending: t("i_nav_inbox"),
    title: en ? "Confirm you received this rent" : "確認已收到此筆租金",
    row: (property: string, month: string, amount: string) => en ? `${property} · ${month} rent · ${amount}` : `${property} ${month} 月租金 ${amount}`,
    lead: (month: string, amount: string) => en ? `${month} rent of ${amount}. Tap once you've received it.` : `${month} 月租金 ${amount}，收到款項後請點選確認。`,
    monthRent: (month: string) => en ? `${month} rent` : `${month} 月租金`,
    amount: en ? "Amount" : "金額",
    paidOn: en ? "Payment date" : "繳款日期",
    last5: en ? "Last five digits" : "帳號末五碼",
    allocation: en ? "This payment will settle" : "此筆會沖抵",
    paid: en ? "Paid" : "已繳",
    partial: en ? "Partially paid" : "部分已繳",
    remaining: (amount: string) => en ? `Remaining ${amount}` : `還差 ${amount}`,
    changed: en ? "This item has changed. Please refresh to see it." : "此筆已有變動，請重新整理後查看。",
    confirmed: en ? "Recorded: you've confirmed you received this rent." : "已記錄你確認收到此筆租金。",
    viewRecords: en ? "View payment records" : "看款項紀錄",
    duplicate: en ? "This item is already confirmed and can't be confirmed again." : "此筆已確認，無法重複操作。",
    records: en ? "Payment records" : "款項紀錄",
    // Hub #508: the confirmation month is already in the org's local time.
    recordMonth: (year: string, month: number) => en ? `${ownerPaymentMonth(month, locale)} ${year}` : `${year} 年 ${month} 月`,
    attribution: (role: string | null, name: string | null, date: string) => {
      const actor = ownerActorLabel(role, name, locale);
      return en ? `Confirmed received by ${actor} on ${date}` : `${actor}於 ${date} 確認收到`;
    },
    empty: en ? "No payment records yet." : "尚無款項紀錄。",
    saveFailed: en ? "That didn't save. Please try again." : "沒有存成功，請再試一次。",
  };
}

export function ownerPaymentMonth(month: number, locale: Locale) {
  return locale === "en" ? new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, 1))) : String(month);
}
