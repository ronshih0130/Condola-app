import type { Locale } from "../index";

/** VEN-33, story and pictures 3 to 11 (hub `07-brand/brand-4.0/line-1223/`). {company} is the management company, {vendor} the vendor.
 * The second box is the sentence of the vendor's page 「通知」: notificationSwitchCopy(locale).consentBody, kept as VENDOR_LINE_CONSENT_TEXT_KEY. */
const copy = {
  "zh-TW": {
    // The vendor's job page.
    offer: "日後{company}派工，或到場時間確認時，可以用 LINE 通知你。", offerButton: "用 LINE 接收通知",
    // The page after LINE, before anything is written.
    confirmTitle: "LINE 已確認，最後一步",
    confirmBody: "日後的派工和到場時間會傳到這個 LINE。同意後會為你建立廠商帳號，不必設定密碼。",
    // The vendor has an account already: signed in to it, not signed in, signed in to another one.
    confirmBodyOwn: "日後的派工和到場時間會傳到這個 LINE。",
    signInTitle: "請先登入廠商帳號", signInBody: "此廠商已有帳號，請先登入，再連結 LINE。不登入也可以回到本案繼續處理。", back: "先回到本案",
    otherTitle: "請改用廠商帳號登入", otherBody: "你目前登入的不是此廠商的帳號。請先登出，再用廠商帳號登入。",
    agree: "同意並開啟",
    done: "已連結 LINE，日後的派工會用 LINE 通知你。", settings: "通知設定",
    notFriend: "已連結 LINE，但尚未加入好友，因此收不到通知。", addFriend: "加入好友",
    refused: "目前無法連結此 LINE 帳號。派工仍會以連結傳給你。",
    taken: "此廠商已連結 LINE。如未收到通知，請聯絡{company}。",
    // The company's repair page.
    sent: "已用 LINE 通知{vendor}。", notSent: "LINE 通知未送出，請將連結傳給{vendor}。",
    unknown: "無法確認 LINE 通知是否送出，請將連結傳給{vendor}。", check: "請向廠商確認是本人連結。",
    // The bell and the vendor's page.
    bell: "{vendor}已連結 LINE，請向廠商確認是本人連結。", line: "LINE", connected: "已連結・{date}",
    cancel: "取消 LINE 連結", cancelTitle: "取消{vendor}的 LINE 連結？",
    cancelBody: "日後的派工不會再傳到對方的 LINE。已經傳出的工單連結仍可使用，如需停止，請到該筆報修按「停用連結」。",
  },
  en: {
    offer: "{company} can use LINE to tell you about new work orders and confirmed visit times.", offerButton: "Get LINE messages",
    confirmTitle: "LINE confirmed. One last step",
    confirmBody: "New work orders and visit times will be sent to this LINE. When you agree, a vendor account is created for you. You don't need a password.",
    confirmBodyOwn: "New work orders and visit times will be sent to this LINE.",
    signInTitle: "Please sign in to your vendor account first", signInBody: "This vendor already has an account. Sign in, then connect LINE. You can also go back to this work order and carry on without signing in.", back: "Back to this work order",
    otherTitle: "Please sign in with the vendor account", otherBody: "You're signed in with a different account. Sign out, then sign in with the vendor account.",
    agree: "Agree and turn on",
    done: "LINE is connected. We'll message you there about new work orders.", settings: "Notification settings",
    notFriend: "LINE is connected, but you haven't added Condola as a friend, so messages can't reach you.", addFriend: "Add friend",
    refused: "This LINE account can't be connected right now. You'll still get work orders by link.",
    taken: "LINE is already connected for this vendor. If you aren't getting messages, please contact {company}.",
    sent: "{vendor} was notified in LINE.", notSent: "The LINE message wasn't sent. Please send {vendor} the link.",
    unknown: "We can't confirm that the LINE message was sent. Please send {vendor} the link.",
    check: "Please check with the vendor that it was really them.",
    bell: "{vendor} connected LINE. Please check with them that it was really them.", line: "LINE", connected: "Connected on {date}",
    cancel: "Disconnect LINE", cancelTitle: "Disconnect {vendor}'s LINE?",
    cancelBody: "New work orders will no longer be sent to it. Links already sent still work. To stop one, press \"Turn off link\" on that repair.",
  },
} as const satisfies Record<Locale, Record<string, string>>;
export function vendorLineConnectCopy(locale: Locale) { return copy[locale]; }
