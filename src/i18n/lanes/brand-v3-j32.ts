import type { Locale } from "../index";

// J3 step 2 S1 UI: the complete 帳單預覽 (MGT-169-AC6 amended; R36-BILL-FULL, R36-BILL-FULL-390).
// Approved (Ron 2026-12-06, hub full-bill-1206/questions.md 「新字」 list, P52): lead hint, 押金, 其他, 電費, 下期列入, 待確認,
// 「{n} 份租約有項目未列入此次帳單。」, 「前往電費登記」, 「查看租約」, the row notes 「{M/D} 起租・第一期」/「{M/D} 退租」, the
// breakdown lines and footnotes, 「收起」; 「電費・{起}–{迄}」, 「NT${金額}・{n} 度 × NT${單價}」 and 「分攤」 (MGT-170, Round 37).
// P52-PENDING (Design Session 2026-12-06, sent to Ron via the CoS; flag OFF): the reasons marked below, the row note
// pastEnd, the fragments electricityChanged and depositPending, and the full-month rent line rentFull.
// English is dev-drafted and unreviewed, as in the MGT-169 lane.
const zh = {
  hint: "產生前請先核對。電費依上一期度數計算，破月依天數計算（月租 ÷ 30 × 天數）。",
  electricity: "電費",
  deposit: "押金",
  other: "其他",
  next: "下期列入",
  pending: "待確認",
  excludedLead: "{n} 份租約有項目未列入此次帳單。",
  toUtilities: "前往電費登記",
  toLease: "查看租約",
  firstBill: "{date} 起租・第一期",
  moveOut: "{date} 退租",
  pastEnd: "{date} 到期・尚未記錄退租", // P52-pending
  // 「景興路套房 黃小姐：電費度數尚未登記，下期列入；網路費金額待確認。」
  excludedLine: "{lease}：{items}。",
  itemSep: "；",
  electricityNext: "電費度數尚未登記，下期列入",
  electricityChanged: "電費資料已更改，待確認", // P52-pending
  depositPending: "押金待確認", // P52-pending
  otherPending: "{label}金額待確認",
  otherPendingUnnamed: "其他費用金額待確認",
  rentPart: "租金・{start}–{end}，{n} 天",
  rentFull: "租金・{start}–{end}", // P52-pending
  rentFormula: "{monthly} ÷ 30 × {n}",
  depositMonths: "押金・{n} 個月租金",
  electricityPeriod: "電費・{start}–{end}",
  electricityFormula: "{amount}・{kwh} 度 × {unit}",
  shared: "分攤",
  noReading: "{date} 起租，本期沒有度數",
  depositNote: "押金只列在第一期帳單。",
  roundNote: "金額四捨五入到元。",
  collapse: "收起",
  // Planner refusals without an existing B-008 string. All P52-pending (Design Session 2026-12-06).
  reasons: {
    end_unknown: "租約已結束，但未填寫結束日期。請先在租約補上。",
    move_out_unconfirmed: "預定退租日已過，尚未確認退租。請先在租約確認。",
    electricity_after_lease_end: "租約已結束，尚有未列帳的電費，請在退租結算處理。",
    currency_mismatch: "此租約的幣別與既有帳單不同，無法一起產生。",
    voided_month: "本月帳單已作廢或轉呆帳，此次不會重新產生。",
    unsupported_currency: "目前僅支援新台幣帳單。",
    stale_basis: "此租約的第一期計算方式已變更，請先確認租約設定。",
    amount_out_of_range: "金額超出系統可處理的範圍，請確認租約金額。",
  },
};
const en: typeof zh = {
  hint: "Check before generating. Electricity uses the previous period's readings; part months are charged by day (monthly rent ÷ 30 × days).",
  electricity: "Electricity",
  deposit: "Security deposit",
  other: "Other",
  next: "Next bill",
  pending: "To confirm",
  excludedLead: "{n} leases have items left off this bill.",
  toUtilities: "Go to electricity readings",
  toLease: "View lease",
  firstBill: "Starts {date} · first bill",
  moveOut: "Moves out {date}",
  pastEnd: "Ended {date} · move-out not recorded",
  excludedLine: "{lease}: {items}.",
  itemSep: "; ",
  electricityNext: "electricity readings not registered yet, on the next bill",
  electricityChanged: "electricity details changed, to confirm",
  depositPending: "security deposit to confirm",
  otherPending: "{label} amount to confirm",
  otherPendingUnnamed: "other charge amount to confirm",
  rentPart: "Rent · {start}–{end}, {n} days",
  rentFull: "Rent · {start}–{end}",
  rentFormula: "{monthly} ÷ 30 × {n}",
  depositMonths: "Security deposit · {n} months' rent",
  electricityPeriod: "Electricity · {start}–{end}",
  electricityFormula: "{amount} · {kwh} kWh × {unit}",
  shared: "Shared",
  noReading: "Starts {date}, no reading this period",
  depositNote: "The security deposit is only on the first bill.",
  roundNote: "Amounts are rounded to the dollar.",
  collapse: "Close",
  reasons: {
    end_unknown: "The lease has ended but has no end date. Add it on the lease first.",
    move_out_unconfirmed: "The planned move-out date has passed and the move-out isn't confirmed. Confirm it on the lease first.",
    electricity_after_lease_end: "The lease has ended with electricity not yet billed. Handle it in the move-out settlement.",
    currency_mismatch: "This lease's currency differs from its existing bills, so they can't be generated together.",
    voided_month: "This month's bill was voided or written off and won't be generated again.",
    unsupported_currency: "Only TWD bills are supported for now.",
    stale_basis: "This lease's first-period calculation has changed. Check the lease settings first.",
    amount_out_of_range: "The amount is beyond what the system can handle. Check the lease amounts.",
  },
};
export const j32Copy = (locale: Locale) => locale === "en" ? en : zh;
export type J32Copy = typeof zh;
export type J32Reason = keyof typeof zh.reasons;
