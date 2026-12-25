import { makeT, type Locale } from ".";

/** LIFF-REAUTH (PLT-34-AC4): Ron approved this exact copy and the existing sign-in label. */
export function lineManageReauthCopy() {
 return { message: "尚未登入租多啦，請先登入後再繼續。", login: makeT("zh-TW")("i_sign_in") };
}

export function lineTenantCopy(locale: Locale) {
 return locale === "en" ? {
  login: "Sign in with LINE", // PLT-59 PR 3: approved login label; draft EN pending post-pilot batch.
  again: 'LINE opened a different browser window. Tap "Join with LINE" again here to continue.',
  // PLT-76-AC11, draft English.
  joinHere: 'LINE switched to another browser window. Please finish joining here. After you tap "Agree and join", LINE opens briefly once more.',
  linked: "This LINE account is already linked to another Condola account. Please use your own LINE account, or join with email.",
  unfinished: "Sign-in isn't finished yet",
  differentWindow: "LINE opened a different window, and you can't continue here.",
  reopen: "Open the original link again, or scan the QR code again.",
  byEmail: "Your invitation still works, and you can join with Email right away.",
  // PLT-75-AC7.
  paused: "Joining with LINE is paused for now and will be back within an hour. Your invitation still works, and you can join with Email right away.",
  incomplete: "LINE sign-in did not finish. Please try again or sign in with Email.",
  incompleteLineOnly: "LINE sign-in did not finish. Please try again.", // PLT-75-AC3: a page with no way in by Email.
  openInvite: "Open the invitation link your management company sent you. If you can't find it, ask them for it.",
  signedInAsOther: "Another account is signed in on this browser. Please sign out, then open this again from LINE.",
  bind: "Link LINE", manage: "LINE settings", consent: "I agree to link my LINE account to this company's contact and receive its notifications. Email recovery remains available.",
  unlink: "Unlink this company", revoke: "Unlink LINE everywhere", fallback: "Continue with Email", unavailable: "Please sign in again or reopen your invitation.", otherAccount: "This LINE account already signs in to another account.", contactCompany: "Please contact {company}.", // PLT-59 AC8 G3: draft EN, pending the post-pilot EN batch (G10); zh-TW is the approved string.
 } : {
  login: "用 LINE 登入",
  again: "LINE 打開了另一個瀏覽器視窗。請在這裡再按一次「用 LINE 加入」，就會繼續。",
  joinHere: "LINE 換了一個瀏覽器視窗，請在這裡完成加入。按「同意並加入」後，會再短暫開啟 LINE 一次。",
  linked: "這個 LINE 帳號已連結另一個租多啦帳號。請改用你自己的 LINE，或用 Email 加入。",
  unfinished: "登入尚未完成",
  differentWindow: "LINE 開啟了另一個視窗，無法在這裡繼續。",
  reopen: "請重新打開原本的連結，或再掃描一次 QR Code。",
  byEmail: "邀請仍然有效，你可以直接用 Email 加入。",
  paused: "目前暫時無法用 LINE 加入，最晚一小時後恢復。邀請仍然有效，你可以直接用 Email 加入。",
  incomplete: "LINE 登入沒有完成，請再試一次，或用 Email 登入。",
  incompleteLineOnly: "LINE 登入沒有完成，請再試一次。",
  openInvite: "請打開管理公司傳給你的邀請連結。找不到時，請向管理公司索取。",
  bind: "綁定 LINE", manage: "LINE 設定", consent: "我同意將 LINE 帳號綁定至此公司的聯絡人並接收通知。仍可使用 Email 復原帳號。",
  signedInAsOther: "此瀏覽器目前登入的是另一個帳號。請先登出，再從 LINE 重新開啟。",
  unlink: "解除此公司綁定", revoke: "解除所有 LINE 綁定", fallback: "使用 Email 登入", unavailable: "請重新登入或開啟邀請。", otherAccount: "這個 LINE 已經是另一個帳號的登入方式。", contactCompany: "請聯絡{company}。",
 };
}
