import type { Locale } from "../index";

// B-005 S2 — R14-OWN-INVITE (Round 14, Ron 「all a」) with the Round 17 amendments (Ron 「All a」): R17-TEN-INVITE,
// R17-INVITE-NONE, R17-INVITE-RESENT, R17-REGEN (MGT-160-AC1…AC6). P52 strings as approved, in their Round 16
// formal-tone versions (tone-formal-r16.md: 「重新產生後，舊連結即失效。」; 還沒 → 尚未). The copy feedback lines reuse
// today's approved keys (zh-TW.json i_portal_*).
const copy = {
  "zh-TW": {
    ownerTitle: "邀請", tenantTitle: "租客邀請", sentAt: "邀請時間", sentTo: "寄到",
    copy: "複製連結", qr: "顯示 QR", resendEmail: "再寄一次 Email", resendSms: "再寄一次簡訊", regenerate: "重新產生連結",
    regenLine: "重新產生後，舊連結即失效。",
    none: "尚未邀請。按「複製連結」即產生邀請連結。",
    resent: "此邀請已重寄過。如需再次寄送，請重新產生連結。",
    dialogTitle: "重新產生連結？", dialogBody: "重新產生後，舊連結即失效。", cancel: "取消", confirm: "重新產生",
    notJoined: "{name}尚未加入租多啦。", ownerCrumb: "物件與租客 › 屋主 › {name}", close: "關閉",
  },
  en: {
    ownerTitle: "Invitation", tenantTitle: "Tenant invitation", sentAt: "Invited", sentTo: "Sent to",
    copy: "Copy link", qr: "Show QR", resendEmail: "Resend email", resendSms: "Resend text", regenerate: "Generate a new link",
    regenLine: "After a new link is generated, the old link no longer works.",
    none: "Not invited yet. Press “Copy link” to create an invitation link.",
    resent: "This invitation has already been resent. To send it again, generate a new link.",
    dialogTitle: "Generate a new link?", dialogBody: "After a new link is generated, the old link no longer works.", cancel: "Cancel", confirm: "Generate",
    notJoined: "{name} has not joined Condola yet.", ownerCrumb: "Properties & tenants › Owners › {name}", close: "Close",
  },
} as const;
export type InviteCardCopy = (typeof copy)["zh-TW"] | (typeof copy)["en"];
export function inviteCardCopy(locale: Locale): InviteCardCopy { return copy[locale]; }
