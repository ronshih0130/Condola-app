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
