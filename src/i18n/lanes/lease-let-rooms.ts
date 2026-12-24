import type { Locale } from "../index";

/** 建立租約, step 1: a room with a present lease. Adopted by Design 2026-12-24 (after-start-words-1224.md). */
const zh = { free: "待出租", taken: "已有租約", until: "租約到 {date}", let: "已出租", next: "可以先為下一位租客建立租約，起租日請選在目前租約到期之後。" };
const en: typeof zh = { free: "Vacant", taken: "Has a lease", until: "Lease ends {date}", let: "Let", next: "You can already create the next tenant's lease. Choose a start date after the current lease ends." };
export const letRoomsCopy = (locale: Locale) => locale === "en" ? en : zh;
