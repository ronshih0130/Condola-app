import { makeT, type Locale } from ".";

/** LIFF-REAUTH (PLT-34-AC4): Ron approved this exact copy and the existing sign-in label. */
export function lineManageReauthCopy() {
 return { message: "尚未登入租多啦，請先登入後再繼續。", login: makeT("zh-TW")("i_sign_in") };
}

export function lineTenantCopy(locale: Locale) {
 return locale === "en" ? {
  login: "Sign in with LINE", // PLT-59 PR 3: approved login label; draft EN pending post-pilot batch.
  handoffFallback: "If LINE does not open, copy the link, paste it into any LINE chat, and open it there.", // PLT-59 PR 3: draft EN, pending the post-pilot EN batch (G10).
  bind: "Link LINE", manage: "LINE settings", consent: "I agree to link my LINE account to this company's contact and receive its notifications. Email recovery remains available.",
  unlink: "Unlink this company", revoke: "Unlink LINE everywhere", fallback: "Continue with Email", unavailable: "Please sign in again or reopen your invitation.", contactCompany: "Please contact {company}.", // PLT-59 AC8 G3: draft EN, pending the post-pilot EN batch (G10); zh-TW is the approved string.
 } : {
  login: "用 LINE 登入",
  handoffFallback: "如果 LINE 沒有開啟，請複製連結，貼到 LINE 任一聊天室後點開。",
  bind: "綁定 LINE", manage: "LINE 設定", consent: "我同意將 LINE 帳號綁定至此公司的聯絡人並接收通知。仍可使用 Email 復原帳號。",
  unlink: "解除此公司綁定", revoke: "解除所有 LINE 綁定", fallback: "使用 Email 登入", unavailable: "請重新登入或開啟邀請。", contactCompany: "請聯絡{company}。",
 };
}
