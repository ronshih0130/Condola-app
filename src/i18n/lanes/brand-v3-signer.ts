/** B001-S3: verbatim R14-SIGN-T / R15-SIGN-ID/DOC, amended by the Round 15 wording table. */
export const signerCopy3 = {
  title: "待簽署的租約", entry: "前往簽署", deadline: "簽署期限", home: "回首頁",
  invite: (company: string) => `${company}邀請你簽署租約`,
  consent: (company: string, date: string) => `${company}邀請你以電子方式簽署本租約，簽署期限為 ${date}。如不同意以電子方式簽署，可改為紙本簽約。`,
  agree: "同意並開始簽署", object: "不同意，改為紙本簽約",
  step: (n: number) => `步驟 ${n}／4`, identity: "身分驗證", code: "驗證碼", confirm: "確認",
  sent: (email: string, minutes: number) => `驗證碼已寄至 ${email}，請於 ${minutes} 分鐘內輸入。`,
  resend: "重寄驗證碼", cooldown: (n: number) => `${n} 秒後可重新寄送`,
  limit: (company: string) => `今天已重寄 5 次，請明天再試，或聯絡${company}。`,
  document: (company: string) => `${company}需要先核對你的護照或居留證。核對完成後，會在 App 內通知你繼續簽署。`,
  review: "閱讀租約內容", pages: (n: number) => `共 ${n} 頁，請閱讀至最後一頁。`, pdf: "下載 PDF", next: "已閱讀，下一步",
  signature: "手寫簽名", draw: "請在框內簽名。", clear: "清除", immutable: "送出後無法修改。", sign: "完成簽署",
  done: "你已完成簽署。", allDone: "租約已完成簽署。", download: "下載已簽署的租約",
  waiting: "所有簽署人完成後，即可在「我的租約」下載已簽署的租約。",
  saveFailed: "沒有存成功，請再試一次。", readFailed: "目前無法載入，請再試一次。", retry: "再試一次",
  page: (n: number) => `第 ${n} 頁`,
};
