import type { Locale } from "../index";
/** B001-S3: verbatim R14-SIGN-T / R15-SIGN-ID/DOC, amended by the Round 15 wording table. */
export const signerCopy3 = {
  preparing: (company: string) => `${company}正在準備租約，會與你確認簽約方式。`,
  afterSigning: "簽約完成後，帳單會顯示在這裡。",
  photos: "簽署前，請先拍攝身分證件。",
  title: "待簽署的租約", entry: "前往簽署", deadline: "簽署期限", home: "回首頁",
  /** MGT-158-AC6 / R15-TODAY-SIGN. */
  assigned: (name: string, company: string) => `${name}指定你代表${company}簽署。`,
  invite: (company: string) => `${company}邀請你簽署租約`,
  consent: (company: string, date: string) => `${company}邀請你以電子方式簽署本租約，簽署期限為 ${date}。如不同意以電子方式簽署，可改為紙本簽約。`,
  agree: "同意並開始簽署", object: "不同意，改為紙本簽約",
  step: (n: number) => `步驟 ${n}／4`, identity: "身分驗證", code: "驗證碼", confirm: "確認",
  sent: (email: string, minutes: number) => `驗證碼已寄至 ${email}，請於 ${minutes} 分鐘內輸入。`,
  send: "寄送驗證碼", willSend: (email: string) => `驗證碼將寄至 ${email}。`,
  sendFailed: "驗證碼未能寄出，請再試一次。",
  sendUnknown: (n: number) => `驗證碼可能已寄出，請先查看信箱（包含垃圾郵件）。${n > 0 ? `如未收到，可於 ${n} 秒後重新寄送。` : ""}`,
  paused: (company: string) => `目前無法寄送驗證碼，請稍後再試，或聯絡${company}。`,
  lineUnavailable: (company: string) => `目前尚無法以 LINE 確認你的身分。請聯絡${company}，改以 Email 驗證碼或紙本簽約。`,
  voided: (company: string) => `此份簽署已由${company}作廢，你無需再簽署。`,
  voidedNext: (company: string) => `如${company}重新送出，你會另外收到通知。`,
  signing: "簽署租約",
  resend: "重寄驗證碼", cooldown: (n: number) => `${n} 秒後可重新寄送`,
  limit: (company: string) => `今天已重寄 5 次，請明天再試，或聯絡${company}。`,
  document: (company: string) => `${company}需要先核對你的護照或居留證。核對完成後，會在 App 內通知你繼續簽署。`,
  review: "閱讀租約內容", pages: (n: number) => `共 ${n} 頁，請閱讀至最後一頁。`, pdf: "下載 PDF", next: "已閱讀，下一步",
  signature: "手寫簽名", draw: "請在框內簽名。", clear: "清除", immutable: "送出後無法修改。", sign: "完成簽署",
  /** OWN-39-AC3: 租約與合約 while others still have to sign. */
  waitingHeading: "等待簽署", waitingHome: "回到首頁",
  done: "你已完成簽署。", allDone: "租約已完成簽署。", download: "下載已簽署的租約",
  waiting: "所有簽署人完成後，即可在「我的租約」下載已簽署的租約。",
  codeError: "驗證碼不正確或已逾期，請再試一次，或重新寄送。",
  saveFailed: "沒有存成功，請再試一次。", readFailed: "目前無法載入，請再試一次。", retry: "再試一次",
  page: (n: number) => `第 ${n} 頁`,
};

/** TEN-60-AC3 on 首頁 (adopted 2026-12-22): the tenant has signed, others have not. Never a name. */
const signedHome = {
  "zh-TW": { owner: "你已完成簽署，正在等待屋主簽署。", company: "你已完成簽署，正在等待公司簽署。", others: "你已完成簽署，正在等待其他簽署人簽署。",
    next: "所有人完成簽署後，第一張帳單會顯示在這裡。" },
  en: { owner: "You have signed. Waiting for the owner to sign.", company: "You have signed. Waiting for the company to sign.", others: "You have signed. Waiting for the other signers.",
    next: "Your first bill appears here once everyone has signed." },
} as const;
export type SignedWait3 = "owner" | "company" | "others";
export const signedHomeCopy3 = (locale: Locale) => signedHome[locale === "en" ? "en" : "zh-TW"];
