/** 我的帳號 › LINE for admins and managers (PLT-60, step 2). Drafts until Design's words come. It neither signs in nor sends anything, and says so. */
export const staffLineCopy = {
  "zh-TW": {
    row: "LINE", on: "已綁定", none: "尚未綁定", title: "綁定 LINE",
    about: "綁定後，在 LINE 屋主群組按「啟用屋主群組」就能直接啟用，不需要登入。", limits: "這項綁定不會用來登入租多啦，也不會傳送通知。",
    connect: "綁定 LINE", working: "處理中…", connected: "已綁定 LINE。", end: "解除綁定",
    ask: "解除綁定 LINE？", askWhy: "解除後，啟用屋主群組時需要先登入。使用中的屋主群組不受影響。", yes: "確定解除", cancel: "取消",
    ended: "已解除綁定 LINE。", failed: "沒有綁定成功，請再試一次。", endFailed: "沒有解除成功，請再試一次。", off: "目前無法綁定 LINE，請稍後再試。如需協助，請聯絡租多啦。",
    taken: "這個 LINE 帳號已由{company}的另一位同事綁定。請使用自己的 LINE 帳號。",
  },
  en: {
    row: "LINE", on: "Connected", none: "Not connected", title: "Connect LINE",
    about: "Once connected, you can turn on an owner group by tapping 「啟用屋主群組」 in LINE, without signing in.", limits: "This connection isn't used to sign in to Condola, and it sends no notifications.",
    connect: "Connect LINE", working: "Working…", connected: "LINE is connected.", end: "Disconnect",
    ask: "Disconnect LINE?", askWhy: "After that, you need to sign in to turn on an owner group. Owner groups in use aren't affected.", yes: "Disconnect", cancel: "Cancel",
    ended: "LINE is disconnected.", failed: "LINE wasn't connected. Please try again.", endFailed: "LINE wasn't disconnected. Please try again.", off: "LINE can't be connected at the moment. Please try again later. For help, please contact Condola support.",
    taken: "This LINE account is already connected to another colleague at {company}. Please use your own LINE account.",
  },
} as const;
