import type { Locale } from "..";

/** Brand 4.0 invitation pages. The zh-TW sentences are the approved ones in the hub's brand-4.0/wave1 (Ron 2026-12-22).
 * Everything else on these pages is the 3.0 copy. EN is a draft translation. */
const zh = {
  roleSep: "，", passwordHelp: "至少 8 個字元，同時包含英文字母與數字。",
  dead: "請向管理公司索取新的連結。", haveAccount: "已有帳號？登入",
};
const en: typeof zh = {
  roleSep: ", ", passwordHelp: "At least 8 characters, with both letters and numbers.",
  dead: "Please ask the management company for a new link.", haveAccount: "Already have an account? Sign in",
};
export const brandV4InviteCopy = (locale: Locale) => locale === "en" ? en : zh;
