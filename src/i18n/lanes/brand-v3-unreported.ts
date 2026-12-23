import type { Locale } from "../index";

// MGT-200-AC8: money already saved that is in no owner's report. zh-TW and en verbatim.
const zh = {
  line: "有 {n} 筆款項或支出尚未列入任何屋主報表", view: "查看", title: "尚未列入屋主報表",
  count: "計入 {month} 月的報表", confirm: "{owner} {month} 月的報表會加入此筆 {amount}。",
};
const en: typeof zh = {
  line: "{n} payments or expenses aren't in any owner report", view: "View", title: "Not in any owner report",
  count: "Count in the {month} report", confirm: "This {amount} is added to {owner}'s {month} report.",
};
export const unreportedCopy = (locale: Locale) => locale === "en" ? en : zh;
