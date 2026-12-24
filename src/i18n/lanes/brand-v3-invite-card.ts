import type { Locale } from "../index";

// B-005 S2 — R14-OWN-INVITE (Round 14, Ron 「all a」) with the Round 17 amendments (Ron 「All a」): R17-TEN-INVITE,
// R17-INVITE-NONE, R17-INVITE-RESENT, R17-REGEN (MGT-160-AC1…AC6). P52 strings as approved, in their Round 16
// formal-tone versions (tone-formal-r16.md: 「重新產生後，舊連結即失效。」; 還沒 → 尚未). The copy feedback lines reuse
// today's approved keys (zh-TW.json i_portal_*). Round 20 (Ron 「A」; R20-TEN-INVITE-MULTI, R20-INVITE-ELSEWHERE-L/-O;
// MGT-160-AC7, AC9): 「租客邀請・{名字}」, 身分 主要租客／共同承租人, and the pending-elsewhere line with 「前往該邀請」.
const copy = {
  "zh-TW": {
    correctionWarning: "儲存後，原本的邀請會失效，需要重新邀請。",
    correctionSaved: "已儲存，原本的邀請已失效。",
    ownerTitle: "邀請", tenantTitle: "租客邀請・{name}", sentAt: "邀請時間", sentTo: "寄到",
    identity: "身分", primary: "主要租客", coTenant: "共同承租人", roleOwner: "屋主", roleTenant: "租客",
    elsewhere: "{name}已有一份待接受的邀請（{role}{sep}{place}）。該邀請接受或失效後，即可在此邀請。", sep: "・", elsewhereLink: "前往該邀請",
    // MGT-158-AC24 (2026-12-22): the same line under 「送出簽署」; only the ending differs.
    elsewhereSigning: "{name}已有一份待接受的邀請（{role}{sep}{place}）。該邀請接受或失效後，即可送出簽署。",
    copy: "複製連結", qr: "顯示 QR", resendEmail: "再寄一次 Email", resendSms: "再寄一次簡訊", regenerate: "重新產生連結",
    regenLine: "重新產生後，舊連結即失效。",
    none: "尚未邀請。按「複製連結」即產生邀請連結。",
    lapsed: "{name}的邀請已失效。按「複製連結」即產生新的邀請連結。",
    resent: "此邀請已重寄過。如需再次寄送，請重新產生連結。",
    dialogTitle: "重新產生連結？", dialogBody: "重新產生後，舊連結即失效。", cancel: "取消", confirm: "重新產生",
    // MGT-160-AC11 (ADOPTED 2026-12-22): until an invitation can really be sent.
    invitedPerson: "邀請對象", copied: "已複製{name}的邀請連結，請自行傳給對方。",
    notJoined: "{name}尚未加入租多啦。", ownerCrumb: "物件與租客 › 屋主 › {name}", close: "關閉",
  },
  en: {
    correctionWarning: "Saving will invalidate the original invitation. You’ll need to invite them again.",
    correctionSaved: "Saved. The original invitation is no longer valid.",
    ownerTitle: "Invitation", tenantTitle: "Tenant invitation · {name}", sentAt: "Invited", sentTo: "Sent to",
    identity: "Role", primary: "Primary tenant", coTenant: "Co-tenant", roleOwner: "Owner", roleTenant: "Tenant",
    elsewhere: "{name} already has a pending invitation ({role}{sep}{place}). You can invite here once that invitation is accepted or expires.", sep: " · ", elsewhereLink: "Go to that invitation",
    elsewhereSigning: "{name} already has a pending invitation ({role}{sep}{place}). You can send this for signing once it is accepted or expires.",
    copy: "Copy link", qr: "Show QR", resendEmail: "Resend email", resendSms: "Resend text", regenerate: "Generate a new link",
    regenLine: "After a new link is generated, the old link no longer works.",
    none: "Not invited yet. Press “Copy link” to create an invitation link.",
    lapsed: "{name}'s invitation is no longer valid. Press “Copy link” to create a new invitation link.",
    resent: "This invitation has already been resent. To send it again, generate a new link.",
    dialogTitle: "Generate a new link?", dialogBody: "After a new link is generated, the old link no longer works.", cancel: "Cancel", confirm: "Generate",
    invitedPerson: "For", copied: "Copied {name}'s invitation link. Please send it to them yourself.",
    notJoined: "{name} has not joined Condola yet.", ownerCrumb: "Properties & tenants › Owners › {name}", close: "Close",
  },
} as const;
export type InviteCardCopy = (typeof copy)["zh-TW"] | (typeof copy)["en"];
export function inviteCardCopy(locale: Locale): InviteCardCopy { return copy[locale]; }

/** The pending-elsewhere line, on the invitation card and under 「送出簽署」. */
export function inviteElsewhereLine(c: ReturnType<typeof inviteCardCopy>, template: "elsewhere" | "elsewhereSigning", data: { name: string; role: "owner" | "tenant"; place: string }) {
  return c[template].replace("{name}", () => data.name).replace("{role}", data.role === "owner" ? c.roleOwner : c.roleTenant)
    .replace("{sep}", data.place ? c.sep : "").replace("{place}", () => data.place);
}
