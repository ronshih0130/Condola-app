import { mgt190 } from "./brand-v3-mgt190";

/** PLT-77 (and PLT-74-AC7), strings adopted by the CoS on 2026-12-22. The card is zh-TW only until its EN review. */
export const plt77 = {
  joined: "已加入", method: "加入方式", joinedAt: "加入時間", line: "LINE", email: "Email", none: "—",
  check: { tenant: "請向租客確認是本人加入。", owner: "請向屋主確認是本人加入。" },
  askAdmin: "如果不是本人，請管理員取消這次加入。",
  action: "取消這次加入", back: mgt190.back,
  title: (name: string) => `取消${name}的這次加入？`,
  access: (name: string, company: string) => `對方將無法再查看${name}在${company}的資料。對方已經看過的內容無法收回。`,
  both: (name: string) => `${name}同時是租客和屋主，兩邊都會取消。`,
  left: "對方已留下訊息、報修、證件或繳款資料等。取消後暫時無法重新邀請。如需協助，請聯絡租多啦。",
  signing: mgt190.signing,
  signed: "已完成簽署的租約紀錄會保留，請另外確認如何處理。",
  silent: "系統不會通知對方。",
  reason: mgt190.reason, reasonHelp: "只有公司的人看得到。",
  stale: mgt190.stale,
  cancelled: "已取消這次加入。", again: "請先確認手機和 Email，再重新邀請。",
  // Adopted (CoS and Design, 2026-12-22).
  emailTaken: { tenant: "這個 Email 已用於前一次加入的帳號。請先改為租客本人的另一個 Email，再重新邀請。",
    owner: "這個 Email 已用於前一次加入的帳號。請先改為屋主本人的另一個 Email，再重新邀請。" },
  // Adopted (CoS and Design, 2026-12-22).
  payee: "先前的匯款帳戶已停用，請重新選擇匯款帳戶。",
  closed: "前一次加入留下了訊息、報修、證件或繳款資料等，目前無法重新邀請。如需協助，請聯絡租多啦。",
  invite: "邀請", status: "狀態", notJoined: "尚未加入",
  record: (by: string, at: string, reason: string) => `${by} ${at} 取消加入。原因：${reason}`,
  visits: "需要重新約定時間的報修", openVisit: "查看報修",
  visitVendor: "先前的進門授權和時段已取消。請通知廠商，並重新與租客約定時間。",
  visitNone: "先前的進門授權和時段已取消，請重新與租客約定時間。",
  // Adopted (CoS, 2026-12-22), with its English.
  approverRemoved: { "zh-TW": "先前核准估價的人已取消加入，請再向屋主確認。",
    en: "The person who approved this estimate has been removed. Please confirm it with the owner again." },
  vendor: "廠商", noVendor: "尚未派工", arrival: "到場時間", noTime: "尚未約定",
  removed: (company: string) => `你目前無法查看${company}的資料。`,
  removedHelp: (company: string) => `如有疑問，請聯絡${company}。`,
} as const;
