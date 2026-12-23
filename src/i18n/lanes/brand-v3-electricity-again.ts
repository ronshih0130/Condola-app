import type { Locale } from "../index";

export { fill } from "./brand-v3-taipower";

/** MGT-220 (adopted by the CoS 2026-12-23): registering a month's electricity again. {month} from readingMonth(), amounts in the money format. */
const zh = {
  registered: "{month}已登記：租客應繳 {tenants}，台電帳單 {bill}。", registeredNoBill: "{month}已登記：租客應繳 {tenants}。",
  question: "這次要做什麼？", correct: "更正原本的登記", second: "加上另一個電表",
  replaces: "確認後，新的數字會取代原本的登記，不會相加。", missing: "請選擇這次要更正，還是加上另一個電表。",
  // AC3: only the sentence that fits how the unit's electricity is split.
  sumWhole: "請填兩個電表的合計：上期度數、本期度數和帳單金額都要相加。",
  sumRooms: "房間的度數照各自的分表填。總表度數和帳單金額請填兩個電表的合計。",
  sumEven: "帳單金額請填兩張帳單的合計。",
  // AC4.
  voided: "這次沒有填台電帳單金額，原本的 {amount}會作廢，不再向屋主收取。",
  // AC6.
  laterWhole: "{month}登記的是兩個電表的合計。上期度數已填入合計，本期度數和帳單金額也請填合計。",
  laterRooms: "{month}的總表度數和帳單是兩個電表的合計，這次也請填合計。",
  laterEven: "{month}的帳單是兩個電表的合計，這次也請填兩張帳單的合計。",
  one: "現在只有一個電表",
  // AC5, on the cost's page.
  changed: "原本 {amount}，{name}於{day}重新登記電費後更改。",
};
const en: typeof zh = {
  registered: "{month} is already registered: tenants owe {tenants}, Taipower bill {bill}.", registeredNoBill: "{month} is already registered: tenants owe {tenants}.",
  question: "What are you doing now?", correct: "Correct the registration", second: "Add another meter",
  replaces: "After you confirm, the new numbers replace the registration. They are not added to it.", missing: "Please choose whether you are correcting it or adding another meter.",
  sumWhole: "Enter the totals of both meters: add up the previous readings, the current readings and the bills.",
  sumRooms: "Enter each room's own readings as usual. For the main meter and the bill, enter the totals of both meters.",
  sumEven: "Enter the total of both bills.",
  voided: "You didn't enter a Taipower bill this time. The earlier {amount} will be voided and no longer charged to the owner.",
  laterWhole: "{month} was registered with the totals of two meters. The previous reading is that total. Please enter totals for the current reading and the bill too.",
  laterRooms: "For {month}, the main meter and the bill were the totals of two meters. Please enter totals again.",
  laterEven: "The bill for {month} was the total of two meters. Please enter the total of both bills again.",
  one: "There is only one meter now",
  changed: "It was {amount}. {name} changed it by registering the electricity again on {day}.",
};

export type AgainCopy = typeof zh;
export const againCopy = (locale: Locale): AgainCopy => locale === "en" ? en : zh;
