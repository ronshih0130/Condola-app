// MGT-159 AC1–5/7; Round 32, DS-1, GS-02 r16. Only approved zh-TW; no invented translations.
export const signupV3Copy = {
  step: (n: number) => `步驟 ${n}／3`, steps: ["建立帳號", "確認電子郵件", "建立你的公司"],
  account: "免費註冊", email: "Email", password: "密碼", confirmPassword: "再輸入一次密碼",
  code: "夥伴代碼（選填）", codeHint: "有代碼可套用夥伴專屬價格", createAccount: "建立帳號", login: "已經有帳號？登入",
  valid: "已套用夥伴代碼。", invalid: "代碼無效，可先完成註冊，之後再聯絡我們",
  lost: "代碼在送出時已無法使用，已先完成註冊。之後可再聯絡我們。",
  unavailable: "目前無法確認代碼，可先完成註冊，之後再聯絡我們。",
  withheldTitle: "這次沒有寄出確認信", withheld: "測試環境只能寄信到指定的信箱。",
  mailLimit: "今天的測試信已達上限，這次沒有寄出。請明天再試。",
  verify: "請到信箱確認電子郵件", verifyBody: (email: string) => `我們已寄出確認信到 ${email}。連結 60 分鐘內有效。`,
  resend: "重寄確認信", change: "更換電子郵件", nextEmail: "新的 Email", cancel: "取消",
  acknowledgement: "若此 Email 已註冊，系統已寄出新的確認信。", throttle: "重寄次數過多，請稍後再試。", changed: "已重寄。舊連結已失效。",
  confirm: "確認我的電子郵件", confirmHint: "請按下按鈕完成確認。開啟這個頁面不會使用確認代碼。", expired: "這個確認連結已失效或已使用。",
  firm: "建立你的公司", name: "公司名稱", country: "國家／地區", contact: "聯絡人", phone: "電話", admin: "註冊者會成為這個帳號的管理員", createFirm: "建立公司",
  waiting: "已收到你的註冊", waitingBody: "已收到你的註冊。開通後將以 Email 通知你，屆時即可開始設定。", company: "公司", support: "聯絡我們",
  duplicate: "已有同名的公司。你仍可完成註冊，我們會再確認。若你已是其中一員，請向管理員索取邀請。",
  loadFailed: "目前無法載入，請再試一次。", saveFailed: "沒有存成功，請再試一次。", retry: "再試一次",
} as const;
