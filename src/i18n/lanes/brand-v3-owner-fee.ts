import type { Locale } from "../index";

// MGT-197 (all strings adopted 2026-12-22), hub 07-brand/brand-3.0-1113/stories.md. Placeholders in braces.
const copy = {
  "zh-TW": {
    title: "管理費", unset: "尚未設定管理費。設定後，才能產生這位屋主的報表。",
    percent: "租金百分比", percentField: "比例（%）", percentNote: "按當月已確認的租金計算，最多扣到公司當月收到的房租。",
    fixed: "固定金額", fixedField: "每月金額", fixedNote: "這位屋主每月收一次，不按物件或租約分別計算，最多扣到公司當月收到的房租。",
    none: "不收管理費", noneNote: "報表的管理費為 NT$0。",
    choose: "請選一種收費方式", percentError: "請填大於 0、最多 100 的比例，例如 10。", amountError: "請填大於 0 的金額，例如 1,000。",
    appliesAll: "儲存後，這位屋主尚未產生的報表都會套用。",
    appliesFrom: "從 {year} 年 {month} 月的報表開始套用，之前月份的報表不變。",
    monthField: "從哪個月的報表開始", monthOption: "{year} 年 {month} 月",
    // For an earlier month: the months it covers, worded as i_report_period.
    period: "{start} 至 {end}", only: "（{period}）",
    save: "儲存變更", saved: "已儲存管理費設定。", readOnly: "只有管理員能修改帳務設定，你可以查看。",
    /* MGT-197-AC8. */ left: "管理費 {total}，這份報表扣了 {deducted}，尚有 {left} 未扣。", leftWhy: "公司當月收到的房租不足以扣完。此筆不會自動扣在下個月，請與屋主另行處理。",
    refused: "尚未設定{owner}的管理費，無法產生報表。", link: "設定管理費", askAdmin: "請由管理員設定管理費。",
    // MGT-213-AC1 (adopted 2026-12-22): the fee's row on the report.
    ofRent: "已確認租金的 {n}%",
    // MGT-213-AC5 (adopted 2026-12-23): under that row, when less than the full fee was deducted. It never says how much is left.
    limited: "管理費以這份報表中公司收到的租金為上限，因此扣除的金額較少。",
    listUnset: "尚未設定", failed: "沒有存成功，請再試一次。",
  },
  en: {
    title: "Management fee", unset: "No management fee is set. Set it to generate this owner's reports.",
    percent: "Percentage of rent", percentField: "Rate (%)", percentNote: "Based on the rent confirmed that month. At most the rent the company received that month is deducted.",
    fixed: "Fixed amount", fixedField: "Amount per month", fixedNote: "Charged once a month for this owner, not per property or lease. At most the rent the company received that month is deducted.",
    none: "No management fee", noneNote: "Reports show a management fee of NT$0.",
    choose: "Choose how the fee is charged", percentError: "Enter a rate above 0 and up to 100, such as 10.", amountError: "Enter an amount above 0, such as 1,000.",
    appliesAll: "This will apply to all of this owner's reports that aren't generated yet.",
    appliesFrom: "Applies from the {month} {year} report. Earlier months don't change.",
    monthField: "Starting with which month's report", monthOption: "{month} {year}",
    period: "{start} to {end}", only: " ({period})",
    save: "Save changes", saved: "Management fee saved.", readOnly: "Only admins can change billing settings. You can view them.",
    left: "Of the {total} management fee, this report deducts {deducted}. {left} is still open.", leftWhy: "The rent the company received that month wasn't enough. The rest isn't deducted next month automatically. Please settle it with the owner.",
    refused: "No management fee is set for {owner}, so the report can't be generated.", link: "Set management fee", askAdmin: "Please ask an admin to set the management fee.",
    ofRent: "{n}% of confirmed rent",
    limited: "The management fee is limited to the rent the company received in this report, so less was deducted.",
    listUnset: "Not set", failed: "Could not save. Please try again.",
  },
};
export const ownerFeeCopy = (locale: Locale) => copy[locale];
/** Fills {year} and {month} of a sentence from YYYY-MM. */
export function ownerFeeMonth(locale: Locale, sentence: string, value: string) {
  const [year, month] = value.split("-").map(Number);
  const name = locale === "zh-TW" ? String(month) : new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
  return sentence.replace("{year}", String(year)).replace("{month}", name);
}
