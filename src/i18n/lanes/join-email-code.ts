import type { Locale } from "..";

/** PLT-81. Adopted (CoS 2026-12-23), several of the zh-TW sentences with PLT-59. */
const zh = {
  mailSubject: "你的租多啦驗證碼",
  mail: "你的驗證碼是 {code}，10 分鐘內有效。有人正在用這個 Email 加入{company}。如果不是你本人，請忽略這封信，不會有任何變更。",
  will: "會寄 6 位數驗證碼到這個 Email，確認是你本人。",
  passwordHelp: "至少 8 個字元，同時包含英文字母與數字。",
  send: "寄送驗證碼", notMine: "這不是我的 Email", change: "修改 Email", back: "返回",
  wrongEmail: "請聯絡{company}更正邀請的 Email。更正後請使用新的邀請連結。",
  title: "請輸入 Email 驗證碼", sentTo: "驗證碼已寄到 ", sentFor: "，10 分鐘內有效。",
  code: "6 位數驗證碼", spam: "沒收到？請檢查垃圾郵件。", waiting: "重新寄送（{n} 秒後）", resend: "重新寄送驗證碼", confirm: "確認並加入",
  code_wrong: "驗證碼不正確，請再試一次。", code_expired: "驗證碼已過期，請重新寄送。",
  code_locked: "錯誤次數過多，這組驗證碼已失效。請重新寄送驗證碼。",
  mailFailed: "驗證碼未能寄出，請再試一次。", hour: "寄送次數過多，請 1 小時後再試。",
  day: "寄送次數過多，請 24 小時後再試。", dayLine: "寄送次數過多，請改用 LINE 加入，或 24 小時後再試。",
  hasAccount: "這個 Email 已經有租多啦帳號", existsHelp: "請輸入原本的密碼，登入並加入。",
  lineAccount: "這個帳號使用 LINE 登入，請改用 LINE 加入。", lineAccountContact: "這個帳號使用 LINE 登入，請聯絡{company}。",
  cannotJoin: "目前無法用這個 Email 加入，請聯絡{company}。",
  // PLT-76-AC13 (CoS 2026-12-24), until one account can switch between its roles (PLT-34). `wrongEmail` follows where the invitation has its Email.
  staffAccount: "你目前使用的是管理方帳號，暫時無法用同一個帳號加入為{role}。", staffLine: "這個 LINE 已用於管理方帳號，暫時無法用來加入為{role}。",
  portalAccount: "你目前使用的是租客或屋主帳號，暫時無法用同一個帳號加入為同事。",
  otherEmail: "請改用其他 Email 加入，邀請仍然有效。", useOther: "改用其他 Email", signsOut: "將先登出目前的帳號。",
  tenant: "租客", owner: "屋主",
};
const en: typeof zh = {
  mailSubject: "Your Condola verification code",
  mail: "Your code is {code}. It's valid for 10 minutes. Someone is using this email to join {company}. If this wasn't you, please ignore this email and nothing will change.",
  will: "We'll send a 6-digit code to this email to confirm it's yours.",
  passwordHelp: "At least 8 characters, with both letters and numbers.",
  send: "Send code", notMine: "This isn't my email", change: "Change email", back: "Back",
  wrongEmail: "Please ask {company} to correct the email on your invitation. Once it's corrected, please use the new invitation link.",
  title: "Enter the code from your email", sentTo: "We sent a code to ", sentFor: ". It's valid for 10 minutes.",
  code: "6-digit code", spam: "Didn't get it? Please check your spam folder.", waiting: "Send again in {n} seconds", resend: "Send a new code", confirm: "Confirm and join",
  code_wrong: "That code isn't right. Please try again.", code_expired: "The code has expired. Please send a new one.",
  code_locked: "Too many incorrect attempts. This code no longer works. Please send a new one.",
  mailFailed: "The code couldn't be sent. Please try again.", hour: "Too many codes were sent. Please try again in 1 hour.",
  day: "Too many codes were sent. Please try again in 24 hours.", dayLine: "Too many codes were sent. Please join with LINE instead, or try again in 24 hours.",
  hasAccount: "This email already has a Condola account", existsHelp: "Please enter your existing password to sign in and join.",
  lineAccount: "You sign in to this account with LINE. Please join with LINE instead.", lineAccountContact: "You sign in to this account with LINE. Please contact {company}.",
  cannotJoin: "You can't join with this email right now. Please contact {company}.",
  staffAccount: "You're using a management account, which can't join as {role} for now. ", staffLine: "This LINE account belongs to a management account, which can't join as {role} for now. ",
  portalAccount: "You're using a tenant or owner account, which can't join as a colleague for now. ",
  otherEmail: "Please join with a different Email. Your invitation still works.", useOther: "Use a different Email", signsOut: "This signs you out of the current account first.",
  tenant: "a tenant", owner: "an owner",
};
export type JoinEmailCopy = typeof zh;
export const joinEmailCopy = (locale: Locale): JoinEmailCopy => locale === "en" ? en : zh;

/** PLT-76-AC13: why, and the way on. `open`: this person can join with another Email; else the company has to correct the invitation. */
export function staffStop(locale: Locale, role: "tenant" | "owner", open: boolean, company: string, by: "staffAccount" | "staffLine" = "staffAccount") {
  const copy = joinEmailCopy(locale);
  return copy[by].replace("{role}", copy[role]) + (open ? copy.otherEmail : copy.wrongEmail.replaceAll("{company}", () => company));
}
