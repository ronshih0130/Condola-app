import type { MoveOutFacts, MoveOutLine } from "../../lib/move-out-date";
import type { Locale } from "../index";
import { leaseEndCopy } from "./b124-lease-end";

/**
 * MGT-202: every string adopted by the CoS (stories.md and eleven more after the review, both 2026-12-22). The lease page is zh-TW only (MGT-180), so its strings are too;
 * the tenant's notice has both languages. 「此處」 is 「這裡」 by the tone rules (r16); the button in the later-months line is quoted from its own copy.
 */
export const mgt202 = {
  label: "搬離日", none: "尚未登記", record: "登記搬離日", correct: "更正",
  intro: "填寫租客實際搬離或預定搬離的日期。此處不會結算押金。",
  note: "備註（選填）", reason: "更正原因（必填）", save: "儲存搬離日", saved: "已儲存搬離日。", removed: "已移除搬離日。",
  stayed: "租客沒有搬離", remove: "移除搬離日", removeAsk: "移除搬離日？", removeAfter: "之後的月份會繼續開立帳單。",
  // Instead of removeAsk and removeAfter while the tenant's own notice stands.
  removeAskNotice: (day: string) => `移除搬離日？租客的退租通知仍然有效，預定 ${day} 搬離。`,
  beforeStart: "搬離日不能早於起租日。", afterToday: "租約已結束，搬離日不能晚於今天。", tooFar: "搬離日距今超過兩年，請確認年份。",
  settlement: "退租結算已送出，因此無法更改搬離日。",
  renewal: "此租約已建立續約租約，因此無法登記搬離日。請先處理續約租約。", viewRenewal: "查看續約租約",
  notice: (day: string) => `已有退租通知，預定 ${day} 搬離。請填寫實際搬離的日期。`,
  // The sentence of MGT-201 (brand-v3-mgt201.ts), which adopted it for the same refusal.
  overlap: (start: string, end: string | null) => `此房間在 ${start}–${end ?? ""} 已有租約。請調整日期。`, viewLease: "查看租約",
  // AC5b and AC5d, adopted by Design 2026-12-24: the days that would be added belong to the lease that follows.
  nextUnsigned: (start: string) => `下一份租約從 ${start} 開始，搬離日須早於這一天。如租客延後搬離，請先取消下一份租約，再以新的起租日重新建立。`,
  nextSigned: (start: string) => `下一份租約已簽署，並從 ${start} 開始，因此搬離日須早於這一天。租客多住的天數，請自行與租客結清。`,
  nextStays: (start: string) => `下一份租約從 ${start} 開始，因此不能移除搬離日。請先處理下一份租約。`, viewNext: "查看下一份租約",
  stale: "這份租約或帳單剛才有變動，因此尚未儲存。請確認目前的內容後，再重新修改。",
};

/** AC1, on the bill list and only while move_out_notice is on: the words that send staff to the lease to record the day. */
export const moveOutBillWords = (locale: Locale) => locale === "zh-TW"
  ? { pastEnd: "{date} 到期・尚未登記搬離日", unconfirmed: "預定搬離日已過，尚未登記搬離日。請先在租約登記。" }
  : { pastEnd: "Ended {date} · Move-out date not recorded", unconfirmed: "The planned move-out date has passed and no move-out date is recorded. Please record it on the lease first." };

/** MGT-169 item 9: no bill, because the next lease of the same home has started. `act`: this person may record the day, and the link stands beside it. */
export function nextLeaseText(locale: Locale, home: "room" | "unit", date: string, act: boolean): string {
  return locale === "zh-TW"
    ? `此租約已於 ${date} 到期，${home === "room" ? "同一房間" : "同一單位"}的下一份租約也已開始，因此不開立帳單。${act ? "如租客已搬離，請登記搬離日。" : ""}`
    : `This lease ended on ${date} and the next lease for the same ${home} has started, so no bill is made.${act ? " If the tenant has left, record the move-out date." : ""}`;
}

/** The same lease's registered electricity that is on no bill; `days`: 「10/1–12/31」, or several spans. `settle`: this person may record
 * the day, and 退租結算 lists the electricity once it is recorded. */
export const waitingElectricityText = (locale: Locale, days: string, settle: boolean) => locale === "zh-TW"
  ? `尚有 ${days} 的電費未列帳。${settle ? "登記搬離日後，請在退租結算處理。" : ""}`
  : `Electricity for ${days} isn't on any bill yet.${settle ? " Once the move-out date is recorded, handle it in the move-out settlement." : ""}`;

export const recordMoveOutLabel = (locale: Locale) => locale === "zh-TW" ? mgt202.record : "Record move-out date";

/** MGT-170-AC8 (Design, 2026-12-24): with 退租結算 on, staff take this electricity from the deposit there. bill: MoveOutLine. The form itself is zh-TW only. */
export const moveOutElectricityWords = (locale: Locale) => locale === "zh-TW"
  ? { bill: "{month} 月的電費不會列入這張帳單，請在退租結算處理。", noBill: "{month} 月的電費請在退租結算處理。" }
  : { bill: "Electricity used in {month} won't be on this bill. Please add it to the move-out settlement.",
      noBill: "Please handle electricity used in {month} in the move-out settlement." };

/** 「11、12」, or 「2026 年 11、12 月、1」 when a month is in another year than today's. */
export function monthList(months: string[], thisYear: string): string {
  const years = [...new Set(months.map(month => month.slice(0, 4)))];
  return years.map(year => (year === thisYear ? "" : `${year} 年 `)
    + months.filter(month => month.startsWith(year)).map(month => Number(month.slice(5, 7))).join("、")).join(" 月、");
}

/** settlementOn: 退租結算 is on for this company and this person, as its own page checks it. */
export function moveOutLineText(line: MoveOutLine, facts: Pick<MoveOutFacts, "today">, settlementOn = false): string {
  const list = (months: string[]) => monthList(months, facts.today.slice(0, 4)), month = (value: string) => list([value]);
  switch (line.key) {
    case "runs": return `${month(line.month)} 月的帳單會計算到 ${line.day}，之後不再開立帳單。`;
    case "electricity": return settlementOn ? moveOutElectricityWords("zh-TW")[line.bill ? "bill" : "noBill"].replace("{month}", list(line.months))
      : line.bill ? `${list(line.months)} 月的電費不會列入這張帳單，目前也無法另外開立帳單。請自行與租客結清。`
      : `${list(line.months)} 月的電費目前無法在租多啦開立帳單，請直接與租客結清。`;
    case "skipped": return `${list(line.months)} 月尚未開立帳單，儲存後可在帳單預覽中產生。`;
    case "notMonthly": return "此租約並非按月繳租，請確認搬離日前後的帳單是否正確。";
    case "whole": return `${month(line.month)} 月的帳單已以整月開立，不會更動。之後不再開立帳單。`;
    case "part": return `${month(line.month)} 月的帳單已開立，不會更動。之後不再開立帳單。`;
    case "refund": return "如需退還差額，請自行與租客結清，目前無法在租多啦記錄。";
    case "earlierDay": return `${month(line.month)} 月的帳單已依原本的搬離日計算，不會更動。`;
    case "gap": return `${line.from} 至 ${line.to} 的租金不會另外開立帳單，請自行與租客結清。`;
    case "later": return `${list(line.months)} 月的帳單也已開立，不會自動取消。${line.stop ? `搬離日過後，可到「繳款」對這幾張帳單選「${leaseEndCopy("zh-TW").stop}」。` : ""}`;
    case "unpaid": return `租客還有 ${line.count} 張帳單未繳。租約結束後，已加入的租客仍可在租多啦回報繳款。${line.reminders ? "搬離日過後，系統不會再自動提醒，請自行提醒租客。" : ""}`;
    case "told": return "儲存後，已加入的租客會在租多啦收到通知。";
    case "free": return `新租約最早可從 ${line.from} 起租。`;
    case "ends": return "儲存後，租約會在隔天結束。之後仍可更正日期，但不能移除。";
  }
}

/** AC6: the tenant's in-app notice. day is null when the date was removed; runs is false when that month was billed before; noticeStands: the tenant's own move-out notice stood when the date was removed. */
export type MoveOutNotice = { company: string; place: string; day: string | null; runs: boolean; noticeStands: boolean };
export function moveOutNoticeText({ company, place, day, runs, noticeStands }: MoveOutNotice, locale: Locale): { title: string; line: string } {
  if (locale === "zh-TW") return day === null
    ? { title: "搬離日已取消", line: `${company}已取消你在${place}的搬離日${noticeStands ? "。你的退租通知仍然有效" : "，租約照常進行"}。如有疑問，請聯絡${company}。` }
    : { title: `搬離日：${day}`, line: `${company}已登記你在${place}的搬離日${runs ? "，最後一期租金會計算到這一天" : ""}。如日期有誤，請聯絡${company}。` };
  return day === null
    ? { title: "Move-out date removed", line: `${company} removed your move-out date for ${place}. ${noticeStands ? "Your move-out notice still stands." : "Your lease continues as before."} If you have questions, please contact ${company}.` }
    : { title: `Move-out date: ${day}`, line: `${company} recorded your move-out date for ${place}.${runs ? " Your last rent runs up to this day." : ""} If the date is wrong, please contact ${company}.` };
}
