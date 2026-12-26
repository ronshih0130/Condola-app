import { exactDepositMonths, depositMonthsShown } from "../../lib/deposit-months";
import { changedTerms, depositAfterStart, replacedBill, nextMonth, termsApplyFrom, toldOnSave, type BillKept, type ImportedLeaseFacts, type ImportedLeaseForm, type ImportedTerms, type TermsProblem } from "../../lib/imported-lease-terms";
import { moneyLabel } from "../../server/format";
import { mgt180Copy } from "./brand-v3-mgt180";
import { mgt190 } from "./brand-v3-mgt190";
import { brandV3TenantPayCopy } from "./brand-v3-tenant-pay";
import { correctionMonth } from "./imported-lease-correction";

/** MGT-201: texts adopted by the CoS (2026-12-22). MGT-180 has no English page, so neither does this form. */
export const mgt201 = {
  intro: "請在此更正填錯的租約資料，並依雙方已簽署的租約填寫。",
  paper: "請確認修改後的內容與已上傳的租約檔案一致。",
  rent: "月租", startDate: "起租日", endDate: "到期日", dueDay: "每月繳租日", deposit: mgt180Copy.tabs.deposit,
  locked: "已開立的帳單是依起租日計算的，因此無法更改。",
  paperLocked: "起租日目前無法在此更正。如有錯誤，請聯絡租多啦。",
  title: "確認修改租約條件", reason: "修改原因（必填）", confirm: "確認修改",
  dueDayRange: "繳租日須為 1–28",
  stale: "這份租約或帳單剛才有變動，因此尚未儲存。請確認目前的內容後，再重新修改。",
  viewRenewal: "查看續約租約", viewLease: "查看租約",
  signing: "此租約有一份簽署正在進行，目前無法修改。請先作廢該份簽署，再修改。",
  signed: "此租約已在租多啦完成簽署，因此無法修改。",
  settlement: "退租結算已送出，因此無法修改租約條件。",
  renewal: "此租約已建立續約租約，因此無法修改。",
  overlap: (start: string, end: string | null) => `此房間在 ${start}–${end ?? ""} 已有租約。請調整日期。`,
  months: (n: number) => `約 ${n} 個月租金`,
};

const keptReason: Record<BillKept, string> = {
  paid: "已收到款項", reported: "有租客回報的繳款", deducted: "已用押金扣抵", statement: "已列入屋主報表",
  closed: "所屬月份已月結", charges: "含有電費或其他費用", preview: "是在「帳單預覽」產生的",
};

/** 「11、12」, or 「2026 年 11、12 月、1」 when some are in another year. The sentence adds the last 「月」. */
export function monthList(months: string[], thisYear: string): string {
  const years = [...new Set(months.map(month => month.slice(0, 4)))];
  return years.map(year => (year === thisYear ? "" : `${year} 年 `) + months.filter(month => month.startsWith(year)).map(month => Number(month.slice(5))).join("、")).join(" 月、");
}

/** What a save will do, in the form and again in the dialog. */
export function termsEffects(form: Pick<ImportedLeaseForm, "facts" | "fullBill">, next: ImportedTerms): string[] {
  const { facts } = form, changed = new Set(changedTerms(facts, next)), year = facts.today.slice(0, 4), lines: string[] = [];
  const month = (value: string) => correctionMonth(value, year, "zh-TW");
  const paperBill = facts.paperLease?.bill, replacement = replacedBill(facts, next);
  if (replacement) {
    const money = (minor: number) => moneyLabel(minor, facts.currency, "zh-TW");
    lines.push(`${month(replacement.month)} 月的帳單會作廢，並以新的金額重新開立：${money(replacement.oldMinor)} → ${money(replacement.newMinor)}，繳款期限為 ${replacement.dueOn}。`);
  } else if (changed.has("rentMinor") || changed.has("depositMinor")) {
    if (paperBill?.state === "kept") lines.push(`${month(paperBill.month)} 月的帳單${keptReason[paperBill.why]}，因此不會重新開立，金額維持不變。如需調整，請聯絡租多啦。`);
    else if (paperBill?.state === "several") lines.push("此租約已開立多張帳單，因此都不會重新開立，金額維持不變。如需調整，請聯絡租多啦。");
  }
  if (changed.has("rentMinor") || changed.has("dueDay")) {
    const item = !changed.has("dueDay") ? "新租金" : changed.has("rentMinor") ? "新租金和繳租日" : "新繳租日";
    const apply = termsApplyFrom(facts, next.startDate);
    // The bill made again is due 7 days after it is issued, so a new due day counts from the month after it.
    if (replacement) lines.push(...(changed.has("rentMinor") ? [`新租金從 ${month(replacement.month)} 月的帳單開始適用。`] : []),
      ...(changed.has("dueDay") ? [`新繳租日從 ${month(nextMonth(replacement.month))} 月的帳單開始適用。`] : []));
    else if (apply.applies !== "none" || !apply.gaps.length) lines.push(apply.applies === "none" ? "這份租約之後不會再開立帳單，修改只會更新租約內容。"
      : apply.applies === "first" ? `${item}從第一張帳單開始適用。` : `${item}從 ${month(apply.month!)} 月的帳單開始適用。已開立的帳單不會更動。`);
    if (apply.gaps.length) lines.push(`${monthList(apply.gaps, year)} 月尚未在租多啦開立帳單，如有開立，也會適用。如租金已在其他地方收取，請勿開立。`);
  }
  const deposit = depositAfterStart(facts, next);
  // With complete bills off, no bill ever carries the deposit.
  if (deposit === "held") lines.push("起租日早於匯入日，因此押金改為待確認，不會列入帳單。");
  else if (deposit === "billed" && form.fullBill) lines.push("押金會列入第一張帳單。");
  // A planned or recorded move-out is where bills stop, so neither sentence holds then.
  if (changed.has("endDate") && next.endDate && !facts.leftOn && !facts.plannedMoveOut) {
    const endMonth = next.endDate.slice(0, 7);
    const nextDay = new Date(Date.parse(`${next.endDate}T00:00:00Z`) + 86_400_000).toISOString().slice(8, 10);
    const replacesEndMonth = replacement?.month === endMonth;
    const proratedEnd = replacesEndMonth && paperBill?.state === "own" && paperBill.basis?.prorateFirstPeriod === true
      && (next.startDate !== `${endMonth}-01` || nextDay !== "01");
    if (form.fullBill && !proratedEnd) lines.push("修改到期日不會停止開立帳單，最後一個月也以整月計算。");
    if (!replacesEndMonth && facts.rentMonths.includes(endMonth) && nextDay !== "01") lines.push(`${month(endMonth)} 月的帳單已依整月開立，不會更動。`);
  }
  if (!replacement && changed.has("depositMinor") && facts.billed) lines.push(next.depositMinor > facts.depositMinor
    ? "修改押金不會產生或更動帳單。如向租客補收差額，請在收到後到「押金」記錄。"
    : "修改押金不會產生或更動帳單。如退還差額給租客，目前尚無法在租多啦記錄。");
  return lines;
}

/** moveOutOn: 「登記搬離日」 is on this page for this viewer, so the sentence may point to it. */
export function problemText(problem: TermsProblem, facts: ImportedLeaseFacts, moveOutOn: boolean, amount: string, date: string): string {
  switch (problem.why) {
    case "amount": return problem.field === "rent" ? brandV3TenantPayCopy("zh-TW").amountPositive : amount;
    case "date": return date;
    case "day": return mgt201.dueDayRange;
    case "billed": return mgt201.locked;
    case "paperLease": return mgt201.paperLocked;
    case "afterMoveOut": return "起租日不能晚於搬離日。";
    case "beforeStart": return "到期日不能早於起租日。";
    case "beforeToday": return "到期日不能早於今天。" + (moveOutOn ? "租客已搬離時，請登記搬離日。" : "");
    case "beforeMoveOut": return `租客預定 ${problem.on} 搬離，到期日不能早於這一天。`;
    case "beforeBilled": {
      const month = correctionMonth(problem.month, facts.today.slice(0, 4), "zh-TW");
      return `${month} 月的帳單已開立，到期日不能早於 ${month} 月 1 日。` + (moveOutOn ? "租客提前搬離時，請登記搬離日。" : "");
    }
  }
}

export function termsChanges(facts: ImportedLeaseFacts, next: ImportedTerms): { label: string; before: string; after: string }[] {
  const text = (key: keyof ImportedTerms, terms: ImportedTerms) => key === "rentMinor" || key === "depositMinor" ? moneyLabel(terms[key], facts.currency, "zh-TW")
    : key === "dueDay" ? `${terms.dueDay} 日` : terms[key] ?? "—";
  const label = { rentMinor: mgt201.rent, depositMinor: mgt201.deposit, startDate: mgt201.startDate, endDate: mgt201.endDate, dueDay: mgt201.dueDay };
  return changedTerms(facts, next).map(key => ({ label: label[key], before: text(key, facts), after: text(key, next) }));
}

export function toldText(form: Pick<ImportedLeaseForm, "facts" | "notices" | "joined">, next: ImportedTerms): string {
  if (!form.notices) return mgt190.manual;
  const told = toldOnSave(form, next);
  return told.tenant ? "儲存後，已加入的租客會在租多啦收到通知，內容包含修改前後的條件，不含修改原因。" + (told.owner ? "屋主也會收到通知，只包含月租、起租日和到期日。" : "")
    : "租客尚未加入，不會收到通知，請自行告知。" + (told.owner ? "屋主會收到通知，只包含月租、起租日和到期日。" : "");
}

/** The months the deposit comes to, for the hint and for the limit. null while a field has no usable amount. */
export function depositMonthsOf(next: ImportedTerms, currency: string): { shown: number; ratio: number } | null {
  if (!(next.rentMinor > 0) || !(next.depositMinor >= 0)) return null;
  return { shown: depositMonthsShown(next.depositMinor, next.rentMinor), ratio: exactDepositMonths(next.depositMinor, next.rentMinor, currency) ?? next.depositMinor / next.rentMinor };
}
