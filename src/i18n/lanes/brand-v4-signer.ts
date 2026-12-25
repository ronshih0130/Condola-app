/** Brand 4.0 簽署 (hub wave6 `d-sign-*`, `te-sign-*`, `ow-sign` to `ow-all`). All other words are those of 3.0: brand-v3-signer.ts. Like them, only in Chinese. */
export const signerCopy4 = {
  /** DECISIONS §4: the company's own signer isn't invited by somebody else. */
  forCompany: (company: string) => `請代表${company}簽署租約。`,
  place: "物件", tenant: "租客", period: "期間", signed: "簽署", signedOnline: (day: string) => `線上簽署，${day} 完成`,
  lease: "租約與合約", current: "目前租約", files: "檔案", signedFile: "已簽署的租約", pages: (n: number) => `PDF，${n} 頁`, download: "下載",
  paper: (day: string) => `已簽約（紙本），簽約日 ${day}`, back: { t: "首頁", o: "首頁", m: "租約" },
  /** TEN-62-AC2a: for a tenant who has signed. Whoever still has to sign reads 3.0's sentence. */
  photosSigned: "請拍攝身分證件。",
  /** DECISIONS 2, TEN-60-AC16: what it does comes first, then a second press. The company's own signer has nobody to arrange it with here. */
  stopTitle: "改為紙本簽約", stopSay: "按下確認後，此份線上簽署會停止，其他簽署人也無法繼續線上簽署。",
  stopNext: (company: string) => `請與${company}約定紙本簽約的時間。`,
  stopGo: "確認改為紙本簽約", stopBack: "返回線上簽署",
};
/** 2027/1/21, or the text itself when it is not a full date. */
export const slashDay = (day: string) => day.replace(/^(\d{4})-0?(\d{1,2})-0?(\d{1,2})$/, "$1/$2/$3");
/** The deadline is stored as the end of its day, so the day is the one a moment before. */
export const signingDay4 = (instant: string | null, timezone: string) => instant
  ? slashDay(new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.parse(instant) - 1))) : "";
