import type { Locale } from "..";

/** 繳款紀錄's own words in Brand 4.0 (hub brand-4.0/wave6/NOTES-money.md, 「新字」). EN is a draft translation. */
const zh = { waitingFirst: "繳款紀錄，待核對的排在最前面。", reverse: "沖銷此筆繳款", reverseNeeds: "沖銷需要以下角色：{roles}" };
const en: typeof zh = { waitingFirst: "Payment status, with the ones to check first.", reverse: "Reverse this payment", reverseNeeds: "Reversing needs one of these roles: {roles}" };
export const brandV4PaymentListCopy = (locale: Locale) => locale === "en" ? en : zh;
