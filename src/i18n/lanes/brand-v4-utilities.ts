import type { Locale } from "../index";

/** Brand 4.0 電費登記 (hub wave6 `po-*`): the short names under a heading that already says the rest. Every other word is 3.0's. English is a draft. */
const zh = {
  tenants: "租客", owner: "屋主負擔", again: "再次登記", change: "修改", price: "電價", settings: "電費設定", rate: "每度電價（NT$）", room: "房間",
  total: "總表度數（可空白）", totalHelp: "總表度數空白，則用各房加總。", /** 平均分攤 reads no rooms: its total only checks the bill, at the price on the page, which may be made up (Design 2026-12-26). */ evenTotal: "平均分攤只依帳單金額計算。每度電價是實際電價時，可填寫總表度數核對帳單。", even: "帳單依房間數平均分攤；房間未住滿整個帳單期間時，依入住天數計算。空房和餘數不向租客收。",
  notCharged: "空房、公共用電和帳單差額不向租客收。", publicUse: "公共用電", gap: "帳單差額", /** Without 總表度數 nobody knows how much of it is common-area electricity. */ gapHelp: "未填總表度數，公共用電也計入此項", remainder: "餘數",
  /** Someone who may only read opens a month without a registration. */ none: "{month}的電費尚未登記。",
};
const en: typeof zh = {
  tenants: "Tenants", owner: "Owner bears", again: "Register again", change: "Edit", price: "Price", settings: "Electricity settings", rate: "Rate per kWh (NT$)", room: "Room",
  total: "Main meter kWh (optional)", totalHelp: "If the main meter is empty, the rooms are added up.", evenTotal: "An even split uses the bill amount only. If the price per kWh is the real one, you can enter the main meter reading to check the bill.", even: "The bill is divided by the number of rooms. If a room wasn't occupied for the whole bill, it is charged by days lived there. Empty rooms and the remainder aren't charged to tenants.",
  notCharged: "Empty rooms, common-area electricity and the bill difference aren't charged to tenants.", publicUse: "Common-area electricity", gap: "Bill difference", gapHelp: "No main meter reading, so shared electricity is included here.", remainder: "Rounding remainder",
  none: "Electricity for {month} hasn't been registered yet.",
};
export const brandV4UtilitiesCopy = (locale: Locale): typeof zh => locale === "en" ? en : zh;
