import type { Locale } from "../index";

// B-124 S2a (LPQ-50). Approved strings (P52): stories.md § Round 11 (MGT-157-AC7…AC8), screens.md R11-PAY-LEASEEND,
// R11-STOP-COLLECT, R11-STOPPED-ROW, R11-STOP-PARTPAID, R11-ROW-MIXED; Ron 2026-11-22 「All a」 (both rounds). 「沒有存成功，請再試一次。」 / 「再試一次」 are the GS-02
// save-failure pair already approved (brand-v3-topup). English is dev-drafted and unreviewed (design note OQ-24).
const zh = {
  leaseEnded: "已退租・待收",
  movedOut: "{date} 已搬出",
  stop: "不再收這筆",
  remind: "寄提醒",
  dialogTitle: "不再收這筆帳單？",
  voidChoice: "帳單開錯了（作廢）",
  writeOffChoice: "收不回來了（轉呆帳）",
  reason: "原因",
  required: "必填",
  // R11-STOP-PARTPAID (Ron 2026-11-22, Q12 = A; hub #64).
  reasonPlaceholder: "寫下為什麼不再收",
  partPaid: "這張帳單已經收過一部分，不能作廢，只能轉呆帳。",
  // R11-ROW-MIXED (Q16 = A): 「{帳單} 已作廢」／「{帳單} 已轉呆帳」.
  stoppedBill: "{bill} {label}",
  note: "之後就不會再算進要收的錢。租客看得到這筆已經不收了，看不到原因。",
  confirm: "確定",
  cancel: "取消",
  saveFailed: "沒有存成功，請再試一次。",
  retry: "再試一次",
  // PR-059 (a): dev-drafted, not yet approved wording (shown when the stored receipt is ineligible).
  ineligible: "這筆帳單的狀態已經變了，請重新整理頁面再看一次。",
  voided: "已作廢",
  writtenOff: "已轉呆帳",
  history: "看紀錄",
  historyLine: "{actor}把{bill}{action}・原因：{reason}・{time}",
  actionVoid: "作廢",
  actionWriteOff: "轉呆帳",
  billRent: "{month} 月租金",
  billUtility: "{month} 月電費",
  billOther: "{month} 月帳單",
};
const en: typeof zh = {
  leaseEnded: "Moved out · still owed",
  movedOut: "Moved out {date}",
  stop: "Stop collecting",
  remind: "Send reminder",
  dialogTitle: "Stop collecting this bill?",
  voidChoice: "The bill was wrong (void)",
  writeOffChoice: "It can't be collected (write off)",
  reason: "Reason",
  required: "Required",
  reasonPlaceholder: "Write why it is no longer collected",
  partPaid: "Part of this bill has been paid, so it can't be voided, only written off.",
  stoppedBill: "{bill}: {label}",
  note: "It will no longer count as money to collect. The tenant can see it is no longer asked for, not the reason.",
  confirm: "Confirm",
  cancel: "Cancel",
  saveFailed: "Not saved. Please try again.",
  retry: "Try again",
  ineligible: "This bill has changed. Refresh the page and check again.",
  voided: "Voided",
  writtenOff: "Written off",
  history: "View log",
  historyLine: "{actor} {action} {bill} · Reason: {reason} · {time}",
  actionVoid: "voided",
  actionWriteOff: "wrote off",
  billRent: "rent for {month}",
  billUtility: "electricity for {month}",
  billOther: "the bill for {month}",
};
export type LeaseEndCopy = typeof zh;
export const leaseEndCopy = (locale: Locale): LeaseEndCopy => (locale === "en" ? en : zh);
