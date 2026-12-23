import type { Locale } from "../index";

/**
 * The new password is saved, but the other devices could not be signed out.
 * Words by Design (2026-12-23). `account`: on 我的帳號, which has the button. `login`: after the Email link. Not every
 * person has that button, but signing out ends all sessions of everybody (endSession).
 */
const copy = {
  "zh-TW": {
    account: "密碼已更新，但其他裝置可能仍在登入狀態。請按「登出其他裝置」。",
    login: "密碼已更新，請用新密碼登入。其他裝置可能仍在登入狀態；登入後按「登出」，所有裝置都會一起登出。",
  },
  en: {
    account: "Your password was updated, but other devices may still be signed in. Please select \"Sign out other devices\".",
    login: "Your password was updated. Please sign in with the new one. Other devices may still be signed in. After signing in, select \"Sign out\" to sign out on all devices.",
  },
};
export function passwordOtherDevicesCopy(locale: Locale) { return copy[locale]; }
