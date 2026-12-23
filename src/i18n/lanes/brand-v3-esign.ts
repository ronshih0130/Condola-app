import type { Locale } from "../index";
// Approved: brand-3.0-1113 stories Round 15 wording / Round 22 / Round 25, frames R3/R14/R15/R18/R19/R25;
// tone-formal-r16. MGT-191-AC5 supplies the unsigned lease card. Other labels still fall back to zh-TW.
const zh = {
  held: "此租約已經開始，或租客可能有較早的租約，目前無法使用電子簽署。請上傳已簽署的紙本租約。",
  title: "簽約", send: "送出簽署", checkTitle: "送出前請先確認租客資料", method: "方式", pair: "簽約方式",
  companyPair: "管理公司與租客簽署", ownerPair: "屋主與租客簽署", selfPair: "出租人與租客簽署",
  selfHelp: "由你以出租人身分簽署。", companyHelp: "由{company}指定人員代表公司簽署。", ownerHelp: "由屋主{name}本人簽署。",
  signer: "簽署人", lessor: "出租人", owner: "屋主", tenant: "租客", represents: "代表{company}",
  joined: "已加入", notJoined: "尚未加入", foreign: "外籍人士（以護照或居留證核對）",
  inviteHelp: "{name}尚未加入租多啦。送出後，邀請連結將一併用於簽署；加入後即可簽署。",
  changeSigner: "更換簽署人", file: "租約檔案", changeFile: "更換檔案", deadline: "簽署期限",
  deadlineHelp: "預設為 30 天，亦為最長期限；可改為較早的日期。期限過後，尚未簽署的人即無法簽署。",
  simultaneous: "所有簽署人同時簽署，不分先後。", choosePair: "請先選擇簽約方式",
  unsigned: "尚未簽約。", uploadPaper: "上傳已簽署的紙本租約",
  paper: "改用紙本：上傳已簽署的租約", goSign: "前往簽署", resend: "重新送出", resendInvite: "再寄一次", voidPaper: "作廢並改用紙本",
  online: "線上簽署・", companyAndTenant: "管理公司與租客", ownerAndTenant: "屋主與租客", selfAndTenant: "出租人與租客",
  objected: "不同意電子簽署", identityFailed: "身分驗證未通過", signed: "已簽署", expired: "已過期",
  pendingJoin: "待加入並簽署", pendingDocument: "待核對證件", pendingSign: "待簽署", checkDocument: "核對證件",
  log: "簽署紀錄", download: "下載租約", downloadSigned: "下載已簽署的租約", voidEntry: "作廢此份簽署",
  objectionVoidReason: "租客不同意以電子方式簽署", identityIncomplete: "尚未完成",
  readFailure: "目前無法載入，請再試一次。", retry: "再試一次",
  halted: "此份簽署已暫停，須先作廢，才能改用紙本或重新送出。",
  voidTitle: "確定作廢此份簽署？", voidBody: "作廢後，此份簽署即失效，已完成的簽名亦不生效。如需重新簽署，請重新送出。",
  voided: "已作廢",
  voidEdit: "作廢並修改",
  voidEditHint: "此租約已送出簽署。儲存新的金額時，需要作廢目前的簽署，所有人都要重新簽署。",
  voidEditTo: "改為",
  voidEditWarning: "此租約已送出簽署。修改後，目前的簽署會作廢，已完成的簽名亦不生效，改好後請重新送出。",
  voidEditInvitation: "尚未加入的人，原本的邀請也會失效，重新送出簽署時會建立新的邀請。",
  reason: "原因", cancel: "取消", void: "作廢", documentTitle: "核對{name}的證件", foreignPerson: "外籍人士",
  passport: "護照", residencePermit: "居留證", documentHelp: "請核對證件正本與簽署人相符後再確認。", documentConfirm: "確認已核對",
  openedAt: "開啟時間", identity: "身分驗證", line: "LINE 登入", lineBrowser: "LINE", email: "Email 驗證碼", signedAt: "簽署時間", ip: "IP", device: "裝置", close: "關閉",
  completedLead: "租約已完成簽署。", expiredLead: "簽署已過期（期限 {date}）。", objectionLead: "{name}不同意以電子方式簽署。",
  identityLead: "{name}的身分驗證未通過。", selfLead: "請代表{company}簽署租約。", joinLead: "待{name}加入並簽署・期限 {date}", waitingLead: "待{name}簽署・期限 {date}",
  openFailure: "此租約已有一份進行中的簽署。如需重新送出，請先作廢該份簽署。",
  partyFailure: "此租約尚無{role}，無法送出簽署。請先在租約中加入{role}。",
  companyFailure: "{name}目前無法代表{company}簽署，請改選其他簽署人。",
  deadlineFailure: "簽署期限最長為送出後 30 天，請重新選擇日期。",
  resendSoon: "{n} 秒後可重新寄送", resendLimit: "今天已重寄 5 次，請明天再試，或聯絡{company}。",
  saveFailure: "沒有存成功，請再試一次。",
  // Test environments only: production never limits recipients. Wording adopted 2026-12-22.
  recipientFailure: "測試環境只能寄信到指定的信箱，這次沒有送出，也沒有寄出任何通知。請確認每位簽署人的 Email 都在測試名單內。",
  // The new-lease form: a refusal by the daily limit saves nothing, so this comes first.
  leaseNotCreated: "租約尚未建立。",
  mailSignersFailure: "簽署人數超過測試環境每天可寄的 Email 數量，請減少簽署人。",
  mailLimitFailure: "今天的測試信已達上限，這次沒有寄出。請明天再試。",
  tenantData: "租客資料", precheck: "送簽前檢查", incomplete: "還有項目未完成", missing: "待補", unconfirmed: "尚未確認",
  missingTenant: "還要先指定至少一位租客，才能送出簽署。", addTenant: "加租客",
  // Round 25 frame 「租約・既有租約（匯入）」 (MGT-158-AC26, B-126).
  imported: "既有租約（匯入）", importedOn: "匯入日", importedNote: "此租約匯入時已在履行，無須重新簽署。",
} as const;
const en = {
  ...zh,
  title: "Signing", send: "Send for signing", paper: "Switch to paper: Upload the signed lease",
  unsigned: "Not signed yet.", uploadPaper: "Upload the signed paper lease",
  readFailure: "We couldn't load this. Please try again.", retry: "Try again",
  // English drafted by the builder 2026-12-22, not yet reviewed.
  leaseNotCreated: "The lease was not created.",
  mailSignersFailure: "There are more signers than test Emails allowed per day. Use fewer signers.",
  mailLimitFailure: "Today's limit for test emails has been reached. Nothing was sent this time. Please try again tomorrow.",
  // MGT-185: drafted by Dev, to be adopted with the story.
  held: "This lease has already started, or the tenant may have an earlier lease, so it can’t be signed online yet. Upload the signed paper lease.",
} as const;
export function esignCopy(locale: Locale = "zh-TW") {
  return locale === "en" ? en : zh;
}
export function esignText(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
}
