import type { Locale } from "../index";

/** Brand 4.0 team (hub wave6 `s-team*`, NOTES-setup.md 新字). Everything else is the words of today's page. */
const zh = {
  table: "權限表", offTitle: "停用{name}", offShort: "停用後會登出對方所有裝置。", open: "未結案", separator: "・",
  linkTerms: "僅限受邀電子郵件使用；{d} 到期，只能使用一次。", copied: "已複製",
  // Design 2026-12-24: 4.0 names no plan.
  full: "團隊人數已滿（{used}／{limit}）。請先停用一位同事，再新增。", paused: "已暫停",
};
const en: typeof zh = {
  table: "Permission table", offTitle: "Deactivate {name}", offShort: "They will be signed out on every device.", open: "Open requests", separator: " · ",
  linkTerms: "Only for the invited Email address. Expires {d} and works once.", copied: "Copied",
  full: "The team is full ({used}/{limit}). Deactivate a colleague before you add another.", paused: "Paused",
};
export const brandV4TeamCopy = (locale: Locale) => locale === "zh-TW" ? zh : en;
