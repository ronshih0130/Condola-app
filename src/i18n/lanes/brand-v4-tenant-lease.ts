import type { Locale } from "../index";

/** Brand 4.0 我的租約 (hub wave6 `te-lease`, `te-lease-paper`, `te-lease-none`, `te-lease-two`). All other words are those of 3.0. English is a draft. */
const copy = {
  "zh-TW": { until: (day: string) => `你的租約到 ${day}。`, handover: "點交紀錄", none: "目前沒有進行中的租約。", paper: "已簽約（紙本）", signedOn: (day: string) => `簽約日 ${day}`, download: "下載" },
  en: { until: (day: string) => `Your lease runs until ${day}.`, handover: "Handover record", none: "You have no lease at the moment.", paper: "Signed on paper", signedOn: (day: string) => `Signed on ${day}`, download: "Download" },
};
export const brandV4TenantLeaseCopy = (locale: Locale) => copy[locale];
