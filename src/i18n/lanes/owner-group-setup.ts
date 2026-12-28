/** 設定 › 屋主群組: start the helper in a LINE group of owners, and stop it. Drafts until Design's sentences come. */
export const ownerGroupSetupCopy = {
  "zh-TW": {
    title: "屋主群組", close: "關閉", cancel: "取消", back: "屋主群組",
    about: "屋主在 LINE 群組詢問月報、繳款或報修時，小幫手會回覆按鈕，讓屋主登入查看。小幫手不會在群組說出金額、租客或房間。",
    none: "尚無使用中的群組。", how: ["在 LINE 的屋主群組邀請「租多啦小幫手」。", "按下小幫手傳來的按鈕，再到此頁啟用。"],
    since: "{date} 啟用", inUse: "使用中", off: "小幫手目前未啟用，因此不會回答。", channel: "LINE 帳號目前無法使用，因此小幫手不會回答。",
    ask: "在此群組啟用小幫手？", group: "LINE 群組", company: "公司", next: "啟用後，下次有人在群組傳訊息時，小幫手會先說明會讀取哪些訊息，之後才開始回答。", yes: "啟用",
    noName: "目前無法顯示群組名稱，因此無法啟用。", noNameNext: "請在群組傳一則訊息，再重新整理此頁。", reload: "重新整理",
    done: "已在此群組啟用小幫手。", doneNext: "下次有人在群組傳訊息時，小幫手會先說明會讀取哪些訊息，之後才開始回答。", list: "查看屋主群組",
    bad: "此連結目前無法使用。如要啟用，請重新邀請小幫手加入群組，再按新的按鈕。",
    stop: "停止使用", askStop: "停止在「{name}」使用小幫手？", askStopWhy: "小幫手會停止讀取訊息和回答，之後會自動離開群組。如要再使用，請重新邀請小幫手。",
    failed: "沒有存成功，請再試一次。", changed: "資料剛才已更新，請確認後再繼續。", unsure: "無法確認是否已儲存。請重新整理頁面，查看目前的狀態。",
  },
  en: {
    title: "Owner groups", close: "Close", cancel: "Cancel", back: "Owner groups",
    about: "When owners ask about statements, payments or repairs in a LINE group, the helper replies with a button to sign in and look. It never mentions amounts, tenants or rooms in the group.",
    none: "No groups are in use yet.", how: ["Invite 租多啦小幫手 to the owners' LINE group.", "Tap the button it sends, then turn it on here."],
    since: "Turned on {date}", inUse: "In use", off: "The helper isn't switched on at the moment, so it doesn't answer.", channel: "The LINE account can't be used at the moment, so the helper doesn't answer.",
    ask: "Turn on the helper in this group?", group: "LINE group", company: "Company", next: "When somebody next writes in the group, the helper first explains which messages it reads. After that it starts answering.", yes: "Turn on",
    noName: "The group's name can't be shown, so the helper can't be turned on yet.", noNameNext: "Please send a message in the group, then reload this page.", reload: "Reload",
    done: "The helper is on in this group.", doneNext: "When somebody next writes in the group, the helper first explains which messages it reads. After that it starts answering.", list: "View owner groups",
    bad: "This link can't be used at the moment. To turn the helper on, please invite it to the group again and tap the new button.",
    stop: "Stop using", askStop: "Stop using the helper in “{name}”?", askStopWhy: "It stops reading and answering, and then leaves the group by itself. To use it again, please invite it again.",
    failed: "That didn't save. Please try again.", changed: "This was just updated. Please check it before you continue.", unsure: "We can't tell whether this was saved. Please reload the page to see the current status.",
  },
} as const;
export type OwnerGroupSetupCopy = (typeof ownerGroupSetupCopy)["zh-TW"] | (typeof ownerGroupSetupCopy)["en"];
