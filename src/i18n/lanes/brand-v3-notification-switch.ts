import type { Locale } from "../index";
import { brandV3AssignCopy } from "./brand-v3-assign";
import { brandV3NotifyCopy } from "./brand-v3-r5-notify";

// Version recorded by app.b120_self_channels when the sentence below is accepted.
export const VENDOR_LINE_CONSENT_TEXT_KEY = "line.notification.vendor.v1";

const copy = {
  "zh-TW": {
    pageTitle: "通知", title: "LINE／Email 通知", action: "輪到我", result: "有結果了",
    actionDescription: "輪到我處理時，用 LINE 或 Email 告訴我。",
    tenantDescription: "輪到我處理時（包括繳費提醒），用 LINE 或 Email 告訴我。",
    resultDescription: "我處理過的事有結果時，用 LINE 或 Email 告訴我。",
    footer: "關掉也不會漏：App 裡的鈴鐺照樣會有。",
    email: "Email", line: "LINE", mobile: "手機", unset: "未設定", linked: "已綁定",
    unlinked: "未綁定", notFriend: "未加入好友", notAgreed: "未同意",
    setup: "設定", link: "綁定", addFriend: "加入好友", agree: "同意接收",
    consentTitle: "用 LINE 接收通知", consentBody: "我同意透過 LINE 接收{company}的服務通知。",
    consentConfirm: "同意並開啟", cancel: "取消",
    tokenBody: "登入後才能設定通知。", signIn: "登入",
  },
  en: {
    pageTitle: "Notifications", title: "LINE and email notifications", action: "When it's my turn", result: "When there's a result",
    actionDescription: "Tell me by LINE or email when something needs me.",
    tenantDescription: "Tell me by LINE or email when something needs me, including rent reminders.",
    resultDescription: "Tell me by LINE or email when something I handled has a result.",
    footer: "Turning these off won't make you miss anything: the bell in the app still shows it all.",
    email: "Email", line: "LINE", mobile: "Mobile", unset: "Not set", linked: "Linked",
    unlinked: "Not linked", notFriend: "Not a friend", notAgreed: "Not agreed",
    setup: "Set up", link: "Link", addFriend: "Add friend", agree: "Agree to receive",
    consentTitle: "Get notifications on LINE", consentBody: "I agree to receive service notifications from {company} on LINE.",
    consentConfirm: "Agree and turn on", cancel: "Cancel",
    tokenBody: "Sign in to set up notifications.", signIn: "Sign in",
  },
} satisfies Record<Locale, Record<string, string>>;

export function notificationSwitchCopy(locale: Locale) {
  const { readFailed, retry } = brandV3AssignCopy(locale);
  return { ...copy[locale], readFailed, retry, saveFailed: brandV3NotifyCopy(locale).saveFailed };
}
