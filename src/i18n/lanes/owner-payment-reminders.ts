// OPR-AC1/2 and PLT-55-AC15, hub line-push-v1-strings.md §3. The property and a space stand in front, unless its name is
// refused (personal data or an address); then the sentence starts with the month. {month}: "12 月租金", or for a report over
// several months "11–12 月租金", across a year "2025年12月–2026年1月租金". The English sentences are pending approval.
export const ownerPaymentReminderCopy = {
  "zh-TW": {
    reported: "{month} NT${amount}，租客回報已繳，請確認是否已收到。",
    day3: "{month} NT${amount} 尚待你確認是否已收到。",
  },
} as const;
