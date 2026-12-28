/** 我的帳號 › LINE 群組 for admins and managers, 4.0 only: Design's sentences 20 to 31, PLT-82-AC18 (2026-12-27). It says 連結, as the page and the group's notice do. */
export const staffLineCopy = {
  "zh-TW": {
    section: "LINE 群組", row: "我的 LINE", none: "尚未連結", on: "已連結", close: "關閉",
    title: "連結我的 LINE", direct: "連結後，在屋主群組按「啟用屋主群組」就會直接啟用，不必再開啟網頁。",
    // For somebody who runs several companies with owners' groups, in place of `direct` and `again`.
    several: "你管理多家使用屋主群組的公司，因此啟用時仍需開啟網頁，確認是哪一家公司。",
    limits: "連結只用來確認是你本人。你不會因此收到 LINE 通知，也無法用 LINE 登入租多啦。", kept: "租多啦會保存由你的 LINE 帳號產生的識別碼，只用來確認是誰啟用群組，不會保存 LINE 名稱和大頭貼。取消連結、離開公司或刪除租多啦帳號後，識別碼也會刪除。",
    connect: "連結 LINE", working: "處理中…", cancel: "取消",
    since: "已連結，{date}", again: "在新的屋主群組按「啟用屋主群組」，就會直接啟用。", role: "你目前的角色無法啟用屋主群組。如不再需要，可以取消連結。", end: "取消連結",
    ask: "取消 LINE 連結？", askWhy: "之後要啟用新的屋主群組時，需要登入租多啦。使用中的群組不受影響。", keep: "保留連結",
    linked: "已連結 LINE。", unlinked: "已取消 LINE 連結。", failed: "尚未連結 LINE，請再試一次。", off: "目前無法連結 LINE，請稍後再試。",
    taken: "此 LINE 已連結至公司另一位同事的帳號。請改用你自己的 LINE 連結。", endFailed: "沒有存成功，請再試一次。",
    hint: "想在群組按一次就啟用，可以先連結你的 LINE。",
  },
  en: {
    section: "LINE groups", row: "My LINE", none: "Not linked", on: "Linked", close: "Close",
    title: "Link my LINE", direct: "Once linked, tapping 「啟用屋主群組」 in an owner group turns it on right away. You don't need to open a page.",
    several: "You manage more than one company that uses owner groups. So you still open a page to confirm which company it is.",
    limits: "Linking only confirms that it's you. It doesn't send you LINE notifications, and you can't use LINE to sign in to Condola.", kept: "Condola stores an identifier made from your LINE account, only to confirm who turns on a group. It doesn't store your LINE name or picture. The identifier is deleted when you unlink, leave the company or delete your Condola account.",
    connect: "Link LINE", working: "Working…", cancel: "Cancel",
    since: "Linked, {date}", again: "Tap 「啟用屋主群組」 in a new owner group to turn it on right away.", role: "Your current role can't turn on owner groups. If you no longer need the link, you can remove it.", end: "Unlink",
    ask: "Unlink LINE?", askWhy: "To turn on a new owner group, you'll need to sign in to Condola. Groups that are already on aren't affected.", keep: "Keep it linked",
    linked: "LINE is linked.", unlinked: "LINE is unlinked.", failed: "LINE isn't linked yet. Please try again.", off: "LINE can't be linked at the moment. Please try again later.",
    taken: "This LINE is already linked to a colleague's account in your company. Please use your own LINE.", endFailed: "This wasn't saved. Please try again.",
    hint: "To turn on a group with one tap, link your LINE first.",
  },
} as const;
