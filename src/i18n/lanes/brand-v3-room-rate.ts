import type { Locale } from "../index";

/** MGT-241: the price per kWh of each room on 電費登記, and on 編輯物件 when the rooms have different ones. `<a>` is a link to the room, or to the property's rooms. */
const zh = {
  rate: "每度 NT${rate}", edit: "修改", field: "每度電價（NT$）",
  once: "此處的修改只用於此次登記。之後也要使用新的電價時，請到<a>房間資料</a>修改。",
  unset: "此房間尚未設定每度電價。此處填寫的只用於此次登記；請到<a>房間資料</a>設定，之後會自動帶入。",
  missing: "請填寫每度電價。", last: "上次登記的電價是每度 NT${rate}，請確認。",
  gap: "各房間的每度電價不同，公共用電也計入此項。",
  mixed: "各房間的每度電價不同，請到<a>房間資料</a>修改。在此填寫，會套用到此物件的所有戶別和房間。",
  /** MGT-238-AC2. */ all: "更改分攤方式或每度電價，會套用到此物件的所有戶別和房間。",
};
const en: typeof zh = {
  rate: "NT${rate} per kWh", edit: "Edit", field: "Rate per kWh (NT$)",
  once: "A change here is only for this registration. To use the new rate from now on, change it in <a>the room's details</a>.",
  unset: "This room has no rate per kWh yet. What you enter here is only for this registration. Set it in <a>the room's details</a> and it will be filled in from then on.",
  missing: "Please enter the rate per kWh.", last: "Last time the rate was NT${rate} per kWh. Please check it.",
  gap: "The rooms have different rates, so shared electricity is included here.",
  mixed: "The rooms have different rates. Change them in <a>each room's details</a>. A rate entered here applies to every unit and room in this property.",
  all: "Changing the split or the rate applies to every unit and room in this property.",
};
export const roomRateCopy = (locale: Locale): typeof zh => locale === "en" ? en : zh;
export const withRate = (text: string, rate: string) => text.replace("{rate}", rate);
/** 「5」, not the 「5.0000」 that is saved. 0 is no price. */
export const plainRate = (rate: string | number | null | undefined) => rate != null && Number(rate) > 0 ? String(Number(rate)) : "";
