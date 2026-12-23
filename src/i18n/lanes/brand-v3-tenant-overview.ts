// MGT-140 / R6-TENANT, Ron approved 2026-12-04:
// 20-build/receipts/mac-b074-tenant-overview-approval-1204/decision.md and frames.
// EN retains the existing tenant detail until its overview copy is approved.
// The payments heading is adopted in both languages (2026-12-22). EN: "Payments (last 6 months and upcoming bills)".
export const tenantOverviewCopy = {
  contact: "聯絡資料", lease: "租約", payments: "繳款（最近 6 個月和未來帳單）", repairs: "報修", messages: "訊息",
  leaseLink: "查看租約", paymentLink: "查看繳款紀錄", repairLink: "看全部", messageLink: "傳訊息",
  emptyLease: "尚無租約。", emptyPayments: "最近 6 個月尚無繳款紀錄。",
  emptyRepairs: "沒有進行中的報修。", emptyMessages: "尚無訊息。",
  absent: "未提供", remaining: "還差 {amount}",
} as const;
