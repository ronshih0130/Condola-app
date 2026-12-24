/** PLT-57 Round 26 All a, hub #110. Approved zh-TW only, like the S3a mail lane.
 * Email is zh-TW only; see eventCopyEn for the separate EN LINE drafts. */
export const emailShared = {
  behalf: "此信由租多啦代{company}寄出。租多啦是{company}使用的管理軟體，不經手租金與押金；如有疑問，請聯絡{company}。",
  staff: "此信依你的通知設定寄出，可在「設定 › 通知設定」關閉。",
  open: "開啟租多啦",
  accept: "接受邀請",
  validity: "此邀請連結 {days} 天內有效。",
  ignore: "如你並不認識{company}，請忽略此信。",
} as const;
export const invitationCopy = {
 tenant: { subject: "租多啦｜{company}邀請你加入租多啦", body: "{company}邀請你加入租多啦，查看{property}的租約、繳款與報修。" },
 owner: { subject: "租多啦｜{company}邀請你加入租多啦", body: "{company}邀請你加入租多啦，查看{property}的出租狀況與月報。" },
 staff: { subject: "租多啦｜{company}邀請你加入團隊", body: "{inviter}邀請你以「{role}」身分加入{company}的租多啦。" },
} as const;
export const accountCopy = {
 signup: { subject: "租多啦｜請確認你的電子郵件", body: "請於 60 分鐘內點選下方按鈕，確認你的電子郵件並完成註冊。\n\n如非本人註冊，請忽略此信。\n\n租多啦只提供管理軟體，不經手任何款項。", cta: "確認電子郵件" },
 reset: { subject: "租多啦｜重設密碼", body: "我們收到重設你租多啦密碼的申請，請於 60 分鐘內點選下方按鈕設定新密碼。\n\n如非本人申請，請忽略此信，你的密碼不會變更。", cta: "設定新密碼" },
 email_change: { subject: "租多啦｜請確認你的新電子郵件", body: "請點選下方按鈕，確認你的新電子郵件。\n\n如非本人申請，請忽略此信，你的登入電子郵件不會變更。", cta: "確認新的電子郵件" },
} as const;
/** A payment result whose one month can't be named: it covers several months, or none is known. LINE and Email read these. */
export const paymentCopyNoMonth = {
  "payment_confirmed": "{company}已確認你的繳款 NT${amount}。",
  "payment_rejected": "{company}未能確認你的繳款回報，請查看原因。"
} as const;
export const paymentCopyNoMonthEn = {
  "payment_confirmed": "{company} has confirmed your payment of NT${amount}.",
  "payment_rejected": "{company} couldn't confirm your payment report. Please check the reason."
} as const;
/** OWN-38-AC6, AC9, line-push-v1-strings.md section 1 (PROPOSED, 2026-12-23): the owner decided on the payment. LINE only. */
export const ownerPaymentResultCopy = {
  "zh-TW": {
    payment_confirmed: { oneMonth: "屋主已確認你 {month} 月的繳款 NT${amount}。", noMonth: "屋主已確認你的繳款 NT${amount}。" },
    payment_rejected: { oneMonth: "屋主未能確認你 {month} 月的繳款回報，請查看原因。", noMonth: "屋主未能確認你的繳款回報，請查看原因。" },
  },
  en: {
    payment_confirmed: { oneMonth: "The owner has confirmed your {month} payment of NT${amount}.", noMonth: "The owner has confirmed your payment of NT${amount}." },
    payment_rejected: { oneMonth: "The owner couldn't confirm your payment report for {month}. Please check the reason.", noMonth: "The owner couldn't confirm your payment report. Please check the reason." },
  },
} as const;
export const eventCopy = {
  "payment_confirmed": {
    "subject": "繳款回報已確認",
    "body": "{company}已確認你 {month} 月的繳款 NT${amount}。"
  },
  "payment_rejected": {
    "subject": "繳款回報未通過",
    "body": "{company}未能確認你 {month} 月的繳款回報，請查看原因。"
  },
  "visit_proposed": {
    "subject": "到場時間待你確認",
    "body": "{company}安排的師傅希望於 {date} {time} 到場處理「{repair_label}」，請確認是否方便。"
  },
  "visit_agreed_in_slots": {
    "subject": "到場時間已確認",
    "body": "{property}的到場時間 {date} {time} 已確認。"
  },
  "visit_agreed": {
    "subject": "到場時間已確認",
    "body": "{property}的到場時間 {date} {time} 已確認。"
  },
  "handover_published": {
    "subject": "點交紀錄待你查看",
    "body": "{company}已留下{phase}點交紀錄，請查看。"
  },
  "handover_confirmed_on_behalf": {
    "subject": "點交確認已代為記錄",
    "body": "{company}已代你記錄於 {date} 當場確認{phase}點交紀錄。如非本人確認，可在租多啦告知。"
  },
  "repair_approval_requested": {
    "subject": "估價待你核准",
    "body": "{property}・{repair_label}的估價 NT${amount}，待你核准。"
  },
  "renewal_requested": {
    "subject": "續租待你決定",
    "body": "{property}的租約將於 {expiry} 到期，請決定是否續租。"
  },
  "owner_agreement_recorded": {
    "subject": "同意已代為記錄",
    "body": "{company}已代你記錄於 {date} 透過{source}同意 NT${amount} 的估價。如非本人同意，可在租多啦告知。"
  },
  "dispatch_assigned": {
    "subject": "新派工",
    "body": "{company}派給你一件維修：{property}・{repair_label}。"
  },
  "vendor_case_reopened": {
    "subject": "維修已重新開啟",
    "body": "{company}於 {date} 重新開啟「{repair_label}」，請再約時間。"
  },
  "vendor_time_confirmed": {
    "subject": "到場時間已確認",
    "body": "{property}的到場時間 {date} {time} 已確認。"
  },
  "vendor_acceptance_recorded": {
    "subject": "接案已代為記錄",
    "body": "{company}已代你記錄接下「{repair_label}」。如非本人，可在租多啦告知。"
  },
  "payment_report_submitted": {
    "subject": "繳款回報待確認",
    "body": "{tenant}回報已繳 {month} 月租金 NT${amount}，待你確認。"
  },
  "vendor_cost_submitted": {
    "subject": "費用待核對",
    "body": "{vendor}送出「{repair_label}」的費用 NT${amount}，待你核對。"
  },
  "handover_disputed": {
    "subject": "點交有不同意見",
    "body": "{tenant}對{phase}點交紀錄有不同意見，請查看。"
  },
  "owner_agreement_disputed": {
    "subject": "屋主對代記的同意有異議",
    "body": "{owner}表示「{repair_label}」的估價並非本人同意，請查看。"
  },
  "repair_decision_recorded": {
    "subject": "屋主已決定估價",
    "body": "{owner}已{decision}「{repair_label}」的估價。"
  },
  "payment_report_edited": {
    "subject": "繳款回報已修改",
    "body": "{tenant}修改了 {month} 月的繳款回報，請重新確認。"
  },
  "payment_report_withdrawn": {
    "subject": "繳款回報已撤回",
    "body": "{tenant}撤回了 {month} 月的繳款回報。"
  },
  "tenant_joined": {
    "subject": "租客已加入",
    "body": "{tenant}已加入租多啦（{property}）。"
  },
  "repair_more_information_requested": {
    "subject": "屋主已決定估價",
    "body": "{owner}要求補充「{repair_label}」的估價資料。"
  },
  "vendor_time_in_slots": {
    "subject": "到場時間已確認",
    "body": "{property}的到場時間 {date} {time} 已確認。"
  }
} as const;

// Hub #509, Design 2026-12-19: PROPOSED EN LINE repair handoff copy.
export const eventCopyEn = {
  visit_proposed: {
    subject: "Arrival time awaiting confirmation",
    body: `{company}'s technician would like to come on {date} at {time} to handle "{item}". Please confirm whether that works for you.`,
  },
  dispatch_assigned: {
    subject: "New repair job",
    body: "{company} has assigned you a repair job: {property} · {item}.",
  },
  visit_agreed: {
    subject: "Arrival time confirmed",
    body: "The arrival time for {property}, {date} at {time}, is confirmed.",
  },
  visit_agreed_in_slots: {
    subject: "Arrival time confirmed",
    body: "The arrival time for {property}, {date} at {time}, is confirmed.",
  },
  vendor_time_confirmed: {
    subject: "Arrival time confirmed",
    body: "The arrival time for {property}, {date} at {time}, is confirmed.",
  },
} as const;
