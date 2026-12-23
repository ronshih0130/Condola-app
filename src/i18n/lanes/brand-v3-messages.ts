import type { Locale } from "../index";

// B-125: 07-brand/brand-3.0-1113/tone-formal-r16.md § 訊息 M6–M9, verbatim.
// English keeps the existing shared catalog; no new translation is approved.
const empty = {
  title: "租客加入後即可對話",
  reason: "尚無租客加入，因此尚無訊息。請先將邀請傳給租客。",
};
const joined = {
  title: "尚無訊息",
  reason: "租客傳來的訊息將顯示於此。",
};

export function messagesEmptyCopy(locale: Locale, tenantJoined: boolean) {
  return locale === "zh-TW" ? (tenantJoined ? joined : empty) : undefined;
}

// MGT-207 with PLT-60-AC14f-2 (Ron, 2026-12-19, D4 Q2 A), verbatim; MGT-105 「待你回覆」. English follows the Chinese.
const conversation = {
  "zh-TW": {
    roommate: "（室友）", dot: "・", names: "、", waiting: "待你回覆",
    shared: "同一租約的其他租客也能查看此處的訊息及附件。請勿傳送證件或個人繳款資料。",
  },
  en: {
    roommate: " (roommate)", dot: " · ", names: ", ", waiting: "Waiting for your reply",
    shared: "Other tenants on this lease can also see the messages and attachments here. Don't send ID documents or personal payment details.",
  },
} as const;

export function conversationCopy(locale: Locale) {
  return locale === "en" ? conversation.en : conversation["zh-TW"];
}
