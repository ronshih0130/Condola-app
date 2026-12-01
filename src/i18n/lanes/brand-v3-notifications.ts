import type { Locale } from "../index";

// B-064 (WB-4) N-OWN / N-VEN / N-TEN / N-DEEP / M-NOTI rows. zh-TW, all P52 APPROVED:
// - empty: OWN-29-AC4, VEN-16-AC3, TEN-50-AC4 (Ron 2026-11-12 12:57 PT 「桌機 B，四方工作台 mockup 核准」);
// - read error and retry: GS-02 = A (brand-3.0 screens.md § "What the 缺 G-* tags mean now");
// - N-DEEP title and sentence: Round 7 batch 1 (2026-11-16); the staff sentence and 「回到首頁」: GS-03 = A;
// - the parent-page line 「通知：{原句}・{時間}」: PLT-43-AC8 (Round 10 batch 3, 2026-11-21 「All A」);
// - the lease-switch toast 「已切換到 {地址}」: TEN-50-AC6 (Round 10 batch 2, 2026-11-21 「all choose A」).
// The title, 未讀／已讀, 下一頁 and each row's sentence reuse src/i18n/lanes/notification-center.ts. EN is a translation.
const copy = {
  "zh-TW": {
    emptyTitle: "目前沒有新通知",
    emptyBody: "目前沒有新通知，有新事項時會在此處通知你。",
    home: "回到首頁",
    workbench: "回到工作台",
    readFailed: "目前無法載入，請再試一次。",
    retry: "再試一次",
    deniedTitle: "你無法查看此頁",
    deniedBody: "你目前無法查看此頁。如有需要，請聯絡{company}。",
    staffDenied: "你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。",
    context: "通知：{sentence}・{time}",
    switched: "已切換到 {address}",
  },
  en: {
    emptyTitle: "No new notifications",
    emptyBody: "No new notifications. We'll remind you here when something comes up.",
    home: "Back to home",
    workbench: "Back to workbench",
    readFailed: "This is temporarily unavailable. Please try again.",
    retry: "Try again",
    deniedTitle: "You can't see this page",
    deniedBody: "You can't see this page right now. If you need it, contact {company}.",
    staffDenied: "Your current role can't see this page. If you need it, ask your company admin to open it for you.",
    context: "Notification: {sentence} · {time}",
    switched: "Switched to {address}",
  },
} as const;
export function brandV3NotificationsCopy(locale: Locale) { return copy[locale]; }
