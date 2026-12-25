export const esignUi = {
  "zh-TW": {
    title: "電子簽約", all: "全部狀態", filter: "篩選簽約進度", owner: "屋主", tenant: "租客", pdf: "契約 PDF（上限 7 MB、100 頁）",
    order: "簽署順序", parallel: "同時", sequential: "依序（屋主先簽）",
    deadline: "通知載明之反對期限（請填含時區的 ISO 時間）",
    explicit: "本流程須由您明示同意，期限屆滿不會自動進入下一步。您可聯繫公司反對或停止採用電子形式。",
    company: "公司", foreign: "需要公司查驗護照或居留證",
    create: "建立並送出邀請", code: "Email 碼", send: "寄送 Email 碼", confirm: "確認 Email 碼",
    sent: "Email 碼已寄出，有效時間 10 分鐘。", retry: "重新載入",
    failed: "操作未完成，請確認資料或聯繫公司。", download: "預覽／下載 PDF",
    body: "新版完整契約內文（系統會附加前版取代文字並產生 PDF）",
    replace: "建立新版並送出邀請", void: "作廢未完成版本", check: "記錄公司查驗",
    passport: "護照", residence: "居留證", signer: "簽署人",
    pendingDocument: "簽名前須由公司完成證件查驗。", page: "頁",
    current: "有效版本", pending: "待簽署版本", superseded: "已被取代", voided: "已作廢",
    draft: "草稿", sentStatus: "已送出", signing: "簽署中", completed: "已完成",
    pending_consent: "待同意", pending_identity: "待 Email 身分確認步驟",
    pending_review: "待審閱", pending_signature: "待簽署",
    reason: "作廢原因", previous: "前版", emptySigners: "請先完成屋主與租客的入口帳號連結。",
    requestFailed: "文件載入失敗，請重新載入。", read: "請逐頁閱讀並捲動至文末。", larger: "放大", smaller: "縮小", orDownload: "也可以先下載 PDF 閱讀。",
    tooOld: "此瀏覽器版本過舊，無法顯示租約內容。請更新系統，或改用其他手機或電腦登入，繼續簽署。",
    tooOldHelp: "如需協助，請聯絡{company}。", tooOldPaper: "如無法改用其他裝置，請聯絡{company}，改為紙本簽約。",
    tooOldPaperStaff: "如無法改用其他裝置，請由管理員作廢此份簽署，改用紙本簽約。",
  },
  en: {
    title: "Electronic signing", all: "All statuses", filter: "Filter signing progress", owner: "Owner", tenant: "Tenant", pdf: "Contract PDF (up to 7 MB, 100 pages)",
    order: "Signing order", parallel: "Parallel", sequential: "Sequential (owner first)",
    deadline: "Objection deadline in the notice (ISO timestamp including timezone)",
    explicit: "This flow requires your explicit consent. It does not advance automatically after the deadline. Contact the company to object or stop using electronic form.",
    company: "Company", foreign: "Company passport or residence permit check required",
    create: "Create and send invitations", code: "Email code", send: "Send email code", confirm: "Confirm email code",
    sent: "Code sent by email. It expires in 10 minutes.", retry: "Reload",
    failed: "The action could not complete. Check the details or contact the company.", download: "Preview / download PDF",
    body: "Complete replacement contract text (the system adds the predecessor notice and generates the PDF)",
    replace: "Create replacement and send invitations", void: "Void incomplete version", check: "Record company document check",
    passport: "Passport", residence: "Residence permit", signer: "Signer",
    pendingDocument: "The company must check your document before signing.", page: "Page",
    current: "Effective version", pending: "Pending version", superseded: "Superseded", voided: "Voided",
    draft: "Draft", sentStatus: "Sent", signing: "Signing", completed: "Completed",
    pending_consent: "Awaiting consent", pending_identity: "Awaiting Email identity confirmation step",
    pending_review: "Awaiting review", pending_signature: "Awaiting signature",
    reason: "Reason for voiding", previous: "Previous version", emptySigners: "Link the owner and tenant portal accounts first.",
    requestFailed: "The document could not load. Reload to retry.", read: "Read each page and scroll to the end.", larger: "Zoom in", smaller: "Zoom out", orDownload: " You can also download the PDF to read it.",
    tooOld: "This browser is too old to show the lease. Update your device, or sign in on another phone or a computer to continue signing.",
    tooOldHelp: "If you need help, contact {company}.", tooOldPaper: "If you can't use another device, contact {company} to sign on paper instead.",
    tooOldPaperStaff: "If you can't use another device, ask an administrator to void this signing, then sign on paper.",
  },
} as const;

/** For a browser that cannot show the contract at all. `company` is whom to ask, null for the company's own signer; `paper`: the company
 * takes paper contracts, so there is another way. */
export function tooOldText(locale: keyof typeof esignUi, company: string | null, paper = false): string {
  const c = esignUi[locale], end = company === null ? paper ? c.tooOldPaperStaff : "" : paper ? c.tooOldPaper : c.tooOldHelp;
  return [c.tooOld, end.replace("{company}", () => company ?? "")].filter(Boolean).join(locale === "en" ? " " : "");
}
