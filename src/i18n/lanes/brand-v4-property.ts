import type { Locale } from "..";

/** The property page's own words in Brand 4.0, from Ron's direction C drawing and the hub kit (kit.html 「選單」「資料列」). EN is a draft translation. */
const zh = { manage: "管理物件", edit: "編輯物件資料", list: "列表", view: "顯示方式", filter: "篩選房間", empty: "尚未填寫", room: "看房間", full: "看完整資料" };
const en: typeof zh = { manage: "Manage property", edit: "Edit property", list: "List", view: "View", filter: "Filter rooms", empty: "Not filled in", room: "View room", full: "View full details" };
export const brandV4PropertyCopy = (locale: Locale) => locale === "en" ? en : zh;
