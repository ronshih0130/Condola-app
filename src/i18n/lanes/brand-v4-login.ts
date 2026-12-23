import type { Locale } from "..";

/** Brand 4.0 sign-in, two-step and password pages. The zh-TW sentences are the approved ones in the hub's
 * brand-4.0/wave1 (Ron 2026-12-22, the rest adopted by the CoS). EN is a draft translation. */
const zh = {
  or: "或", email: "Email", useEmail: "用 Email 登入", noAccount: "尚未有帳號？",
  twoStep: { title: "兩步驟驗證", say: "請輸入驗證器上的 6 位數。", wrong: "驗證碼不正確，請再試一次。", toBackup: "改用備用碼", toApp: "改用驗證器",
    backupTitle: "輸入備用碼", backupSay: "請輸入一組備用碼。每組只能使用一次。", backup: "備用碼", backupHelp: "例如：7KQM-R2XA，不打中間的「-」也可以。",
    setup: "設定兩步驟驗證", setupSay: "用驗證器 App 加入這個帳號，再輸入 App 顯示的 6 位數。", scanSay: "用手機上的驗證器 App 掃描，再輸入 App 顯示的 6 位數。",
    openApp: "在這支手機打開驗證器", byHand: "手動輸入金鑰", copy: "複製", copied: "已複製", copyFailed: "複製未完成，已選取內容，請自行複製。" },
  codes: { title: "請收好這 6 組備用碼", say: "手機不在身邊時，可以用備用碼登入。離開這一頁後就不會再顯示。", copy: "複製全部", copied: "已複製", copyFailed: "複製未完成，已選取內容，請自行複製。", go: "我已存好，繼續" },
  forgotSay: "請輸入你的 Email，我們會寄送重設密碼的連結。", sentTitle: "請到信箱收信", back: "回到登入", again: "重新申請",
  newPassword: "新密碼", passwordHelp: "至少 8 個字元，同時包含英文字母與數字。",
};
const en: typeof zh = {
  or: "or", email: "Email", useEmail: "Sign in with Email", noAccount: "No account yet?",
  twoStep: { title: "Two-step verification", say: "Enter the 6 digits from your authenticator app.", wrong: "That code isn't right. Please try again.", toBackup: "Use a backup code", toApp: "Use the authenticator app",
    backupTitle: "Enter a backup code", backupSay: "Enter one of your backup codes. Each works once.", backup: "Backup code", backupHelp: "For example: 7KQM-R2XA. The “-” is optional.",
    setup: "Set up two-step verification", setupSay: "Add this account to your authenticator app, then enter the 6 digits it shows.", scanSay: "Scan this with the authenticator app on your phone, then enter the 6 digits it shows.",
    openApp: "Open the authenticator on this phone", byHand: "Enter the key by hand", copy: "Copy", copied: "Copied", copyFailed: "The text could not be copied. It is selected now, so you can copy it yourself." },
  codes: { title: "Keep these 6 backup codes", say: "Use a backup code to sign in when your phone isn't with you. They won't be shown again after you leave this page.", copy: "Copy all", copied: "Copied", copyFailed: "The text could not be copied. It is selected now, so you can copy it yourself.", go: "I've saved them, continue" },
  forgotSay: "Enter your Email and we'll send you a link to reset your password.", sentTitle: "Check your inbox", back: "Back to sign in", again: "Request a new link",
  newPassword: "New password", passwordHelp: "At least 8 characters, with both letters and numbers.",
};
export const brandV4LoginCopy = (locale: Locale) => locale === "en" ? en : zh;
