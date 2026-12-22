import { mgt180Copy } from "./brand-v3-mgt180";
import { renewalV3Copy } from "./brand-v3-renewal";

export const mgt190 = {
  action: "取消租約", back: "返回", reason: "原因", title: "確定取消此份租約？",
  askAdmin: "此租約已送出簽署。請由管理員作廢該份簽署後，再取消租約。",
  moneyRecorded: "此租約已有付款紀錄，目前無法取消。", // PROPOSED (Design 2026-12-22) until AC6 is decided
  warning: (room: string) => `取消後無法復原。${room}可以重新出租。`,
  signing: "目前的簽署會作廢，已完成的簽名亦不生效。",
  invitation: "尚未使用的邀請會失效。",
  cancelled: mgt180Copy.cancelled, manual: "系統不會通知租客，請自行告知。", create: "建立新租約",
  tenant: (company: string) => `這份租約已取消。如有疑問，請聯絡${company}。`,
  stale: renewalV3Copy("zh-TW").stale,
};

// PROPOSED. MGT-180 still routes English sessions to the existing lease page.
export const mgt190English = {
  action: "Cancel lease", back: "Go back", reason: "Reason", title: "Cancel this lease?",
  askAdmin: "This lease is out for signing. Ask an admin to void the signing before canceling the lease.",
  moneyRecorded: "A payment is recorded for this lease, so it can’t be canceled right now.",
  warning: (room: string) => `You can’t undo this. You can rent out ${room} again.`,
  signing: "This will void the current signing and any signatures already collected.",
  invitation: "Unused invitations will stop working.",
  cancelled: "This lease has been canceled.", manual: "We won’t notify the tenant. Please let them know yourself.", create: "Create a new lease",
  tenant: (company: string) => `This lease has been canceled. If you have questions, contact ${company}.`,
  voided: (company: string) => `${company} has voided this signing. You no longer need to sign.`,
  stale: "The status has changed. Please refresh the page.",
};
