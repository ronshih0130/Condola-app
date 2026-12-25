import type { Locale } from "../index";

/** Brand 4.0 建立租約 (hub wave5 `n-*`, NOTES-lease-new.md 新字). Everything else is the words of today's wizard. */
const zh = {
  steps: ["房間", "租客", "條件", "確認"], vacant: "{n} 間房待出租。", noVacant: "目前沒有待出租的房間。", noRooms: "目前沒有房間。", side: "右邊是月租參考。", search: "搜尋物件、房間", noMatch: "找不到符合的結果",
  let: "已有租約", count: "{n} 間", letSay: "可以先為下一位租客建立租約，起租日請選在目前租約到期之後。", more: "再看 {n} 間", morePeople: "再看 {n} 位",
  who: "{room} 的租客是誰？", reference: "月租參考 {amount}", optional: "Email（選填）",
  terms: "租期、租金與押金", termRent: "租期與租金", until: "到期日 {d}", depositDue: "押金與繳租日", deposit: "押金（幾個月租金）", overlap: "此房間在 {a}–{b} 已有租約，請更改起租日。", noNeed: "建立租約時不用填。",
  bill: "第一張帳單", rent: "租金", months: "{n} 個月", total: "合計", others: "電費和其他費用依當月資料另計。", billSay: "第一張帳單包含首月租金和押金，雙方簽署後才會開立。電費和其他費用依當月資料另計。", range: "{a} 至 {b}", days: "{rent} ÷ 30 × {n} 天",
  check: "確認租約條件", conditions: "租約條件", sign: "簽約", noFile: "沒有上傳檔案時，建立後不會自動送出簽署。", comma: "，", file: "租約檔案（選填）", pickFile: "點此上傳 PDF",
};
const en: typeof zh = {
  steps: ["Room", "Tenant", "Terms", "Review"], vacant: "Vacant rooms: {n}", noVacant: "No vacant rooms right now.", noRooms: "No rooms yet.", side: "The rent shown is for reference.", search: "Search properties and rooms", noMatch: "No matching results",
  let: "Has a lease", count: "{n}", letSay: "You can already create the next tenant's lease. Choose a start date after the current lease ends.", more: "Show {n} more", morePeople: "Show {n} more",
  who: "Who is the tenant of {room}?", reference: "reference rent {amount}", optional: "Email (optional)",
  terms: "Term, rent and deposit", termRent: "Term and rent", until: "Ends {d}", depositDue: "Deposit and due day", deposit: "Deposit (months of rent)", overlap: "This room already has a lease from {a} to {b}. Change the start date.", noNeed: "Nothing to fill in when creating a lease.",
  bill: "First bill", rent: "Rent", months: "Months of rent: {n}", total: "Total", others: "Electricity and other charges are added from each month's records.", billSay: "The first bill has the first month's rent and the deposit. It is issued after both sides have signed. Electricity and other charges are added from each month's records.", range: "{a} to {b}", days: "{rent} ÷ 30 × {n} days",
  check: "Review the lease terms", conditions: "Lease terms", sign: "Signing", noFile: "Without a file, the lease isn't sent for signing after it is created.", comma: ", ", file: "Lease file (optional)", pickFile: "Choose a PDF",
};
export const brandV4LeaseNewCopy = (locale: Locale) => locale === "zh-TW" ? zh : en;
