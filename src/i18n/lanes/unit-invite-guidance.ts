import type { Locale } from "../index";

// P52 Design draft 2026-12-06, pending Ron approval
export const unitInviteGuidance = {
  "zh-TW": {
    pointer: "邀請租客請到租約頁，每位租客各有自己的加入連結。",
    noLease: "此單位尚未建立租約。建立租約後，即可在租約頁邀請租客。",
    noRoomLease: "此房間尚未建立租約。建立租約後，即可在租約頁邀請租客。",
  },
  en: {
    pointer: "Invite tenants on the lease page. Each tenant has their own join link.",
    noLease: "This unit has no lease yet. Once you create a lease, you can invite tenants on the lease page.",
    noRoomLease: "This room has no lease yet. Once you create a lease, you can invite tenants on the lease page.",
  },
} satisfies Record<Locale, { pointer: string; noLease: string; noRoomLease: string }>;
