const zh = {
  rent: "租客登入後，可查看應繳金額、繳款期限、匯款帳戶，以及繳款是否已確認。",
  report: "在這裡傳訊息不會送出繳款回報。租客請登入，填寫金額和匯款日期後送出。",
  unavailable: "小幫手目前無法回覆，管理方也看不到這裡的訊息。租客請登入後查看繳款、回報已繳或報修。",
  messages: "管理方看不到這裡的訊息。請登入後，到「訊息」傳送給管理方。",
  contact: "管理方看不到這裡的訊息，請直接與管理方聯絡。",
  view: "查看繳款", submit: "回報已繳", repair: "報修", send: "傳訊息",
};
const en: typeof zh = {
  rent: "Tenants can sign in to see the amount due, the due date, the account to pay into and the payment status.",
  report: "A message here doesn't report a payment. Tenants: please sign in and submit the amount and the payment date.",
  unavailable: "The assistant can't reply right now, and your property manager can't see messages sent here. Tenants can sign in to view payments, report a payment or report a repair.",
  messages: "Your property manager can't see messages sent here. Please sign in and write to them under Messages.",
  contact: "The property manager can't see messages sent here. Please contact them directly.",
  view: "View payments", submit: "Submit details", repair: "Report a repair", send: "Send a message",
};
export const directCopy = (locale: string | null) => locale === "en" ? en : zh;
