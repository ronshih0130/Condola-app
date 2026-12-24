// OPR-AC1/2 and PLT-55-AC15, hub line-push-v1-strings.md §3. The property and a space stand in front, unless its name is
// refused (personal data or an address); then the sentence starts with the month. {month} is ownerPaymentPeriod: "12", over
// several months "11–12", across a year "2026 年 12 月–2027 年 1". The English sentences are pending approval.
export const ownerPaymentReminderCopy = {
  "zh-TW": {
    rent: {
      reported: "{month} 月租金 NT${amount}，租客回報已繳，請確認是否已收到。",
      day3: "{month} 月租金 NT${amount} 尚待你確認是否已收到。",
    },
    // For a payment that also pays more than rent (onlyRentLines). These two are Design's; their approval is pending.
    bill: {
      reported: "{month} 月帳單，租客回報已繳 NT${amount}，請確認是否已收到。",
      day3: "{month} 月帳單，租客回報已繳 NT${amount}，尚待你確認是否已收到。",
    },
  },
} as const;
