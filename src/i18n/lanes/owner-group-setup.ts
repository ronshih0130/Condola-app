/** 設定 › 屋主群組: start the helper in a LINE group of owners, and stop it. Design's sentences, PLT-82 "the simple start" (2026-12-27). */
export const ownerGroupSetupCopy = {
  "zh-TW": {
    title: "屋主群組", close: "關閉", cancel: "取消",
    about: "群組成員在 LINE @租多啦小幫手，即可詢問已加入的屋主的月報、繳款和報修。回覆可能包含金額，全群組都看得到。群組中請勿加入租客或廠商。",
    none: "尚未啟用任何屋主群組。", howTitle: "新增屋主群組", how: ["在 LINE 將「租多啦小幫手」加為好友。", "在屋主群組邀請「租多啦小幫手」。", "按小幫手傳的「啟用屋主群組」。"],
    howNote: "超過 24 小時未啟用時，小幫手會離開群組，需要重新邀請。群組裡已有其他 LINE 官方帳號時，無法加入小幫手。",
    since: "{date} 啟用", owners: "已加入的屋主：{owners}", owner: "{name}（{n} 個物件）", noOwner: "尚未辨認出此群組中的屋主。請屋主連結 LINE 後，在群組傳一則訊息，或由你按「新增屋主」。", others: "群組中有租客或廠商，因此小幫手目前只提供登入查看的按鈕。租客或廠商離開後，才會恢復回覆。", joined: "最近一次有人加入：{date}", inUse: "使用中", paused: "已暫停回答", off: "小幫手目前暫停服務，設定會保留。如需協助，請聯絡租多啦。", channel: "小幫手的 LINE 帳號目前無法使用，設定會保留。如需協助，請聯絡租多啦。",
    ask: "啟用屋主群組", company: "公司", group: "LINE 群組", check: "請先確認這是屋主群組，不是租客群組。", yes: "啟用", next: "啟用後，有人在群組傳訊息時，小幫手會先說明如何使用，之後才開始回覆。",
    // What LINE calls a group is asked with the next message there, so waiting alone doesn't bring it.
    noName: "目前無法顯示 LINE 群組的名稱，因此無法啟用。請先在群組傳一則訊息，再重新整理此頁。", reload: "重新整理",
    done: "屋主群組已啟用。", doneNext: "下次有人在群組傳訊息時，小幫手會先說明如何使用，之後才開始回覆。", list: "查看屋主群組",
    bad: "此連結無法使用。", badNext: "只有管理公司的管理員或經理可以啟用。請確認登入的帳號，再從 LINE 群組重新打開連結。仍無法使用時，請先到「屋主群組」頁確認此群組尚未啟用，再將小幫手移出群組並重新邀請。",
    // Owners the company adds itself. Drafts until Design's words come.
    add: "新增屋主", addWhy: "小幫手無法辨認屋主時，可以在此新增。請先確認這位屋主在此群組中。", pick: "屋主", choose: "請選擇屋主", addHomes: "群組成員都可以詢問這些物件：{homes}", told: "已告知這位屋主", addYes: "新增", addNext: "新增後，小幫手會先在群組重新說明如何使用，之後才開始回覆。",
    byHand: "{name}（由管理公司新增，{date} 已告知）", handPaused: "{name}：暫停回覆。有人離開群組，請確認此屋主仍在群組中。", handAsked: "{name}：暫停回覆。有人在群組要求停止，請先向此屋主確認。", resumeHand: "屋主同意恢復", dropAsked: "屋主同意撤回要求", ownerKnown: "小幫手已能辨認此屋主，無需新增。", handStopped: "{name}：屋主已停止小幫手回覆。", handGone: "{name}：目前沒有物件。", stillHere: "仍在群組中", remove: "移除",
    unclear: "{time} 有人在群組要求停止回覆，但無法確認是哪位屋主，因此尚未停止。請詢問群組中的屋主。需要停止時，請屋主登入租多啦，到「通知」停止回覆。", unclearDone: "已處理",
    ownerStopped: "此屋主已停止小幫手在此群組回覆，只有屋主本人可以恢復。",
    stop: "停止使用", askStop: "停止在此群組使用小幫手？", askStopWhy: "小幫手會停止讀取訊息和回答，之後會自動離開群組。日後要再使用，請重新邀請並啟用。",
    failed: "沒有存成功，請再試一次。", unsure: "無法確認是否已啟用。請重新整理頁面，查看目前的狀態。", unsureStop: "無法確認是否已儲存。請重新整理頁面，查看目前的狀態。", changed: "資料剛才已更新，請確認後再繼續。",
  },
  en: {
    title: "Owner groups", close: "Close", cancel: "Cancel",
    about: "Anyone in the group can call 「租多啦小幫手」 with @ and ask about statements, payments and repairs of the owners it knows there. Answers may include amounts, and everyone in the group sees them. Please don't add tenants or vendors to the group.",
    none: "No owner group is on yet.", howTitle: "Add an owner group", how: ["In LINE, add 「租多啦小幫手」 as a friend.", "Invite 「租多啦小幫手」 to the owner group.", "Tap 「啟用屋主群組」 in the helper's message."],
    howNote: "If it isn't turned on within 24 hours, the helper leaves the group and has to be invited again. The helper can't join a group that already has another LINE official account.",
    since: "On since {date}", owners: "Owners the helper knows: {owners}", owner: "{name} (homes: {n})", noOwner: "The helper hasn't recognised an owner in this group yet. Ask the owner to link LINE and send a message in the group, or select \"Add an owner\".", others: "A tenant or vendor is in this group, so for now the helper only gives the button to sign in. It answers again once they have left.", joined: "Somebody last joined on {date}", inUse: "In use", paused: "Paused", off: "The helper is out of service at the moment. The setup is kept. For help, please contact Condola support.", channel: "The helper's LINE account isn't available at the moment. The setup is kept. For help, please contact Condola support.",
    ask: "Turn on the owner group", company: "Company", group: "LINE group", check: "Please check that this is a group of owners, not of tenants.", yes: "Turn on", next: "When somebody writes in the group after that, the helper first explains how it works. Then it starts answering.",
    noName: "The name of the LINE group can't be shown at the moment, so it can't be turned on. Please send a message in the group first, then reload this page.", reload: "Reload",
    done: "The owner group is on.", doneNext: "The next time somebody writes in the group, the helper first explains how it works. Then it starts answering.", list: "View owner groups",
    bad: "This link can't be used.", badNext: "Only an administrator or manager of the management company can turn it on. Please check which account you are signed in with, then open the link from the LINE group again. If it still doesn't work, please first check under \"Owner groups\" that this group isn't on yet. Then remove the helper from the group and invite it again.",
    add: "Add an owner", addWhy: "Use this when the helper can't recognise an owner by itself. Please first check that this owner is in the group.", pick: "Owner", choose: "Choose an owner", addHomes: "Everyone in the group will be able to ask about: {homes}", told: "I have told this owner", addYes: "Add", addNext: "The helper first explains again in the group how it works. Then it starts answering.",
    byHand: "{name} (added by the management company, told on {date})", handPaused: "{name}: answers are paused. Somebody left the group. Please check that this owner is still in it.", handAsked: "{name}: answers are paused. Somebody in the group asked to stop them. Please ask this owner first.", resumeHand: "The owner agrees to resume", dropAsked: "The owner agrees to withdraw the request", ownerKnown: "The helper already recognises this owner, so there is nothing to add.", handStopped: "{name}: the owner has stopped the helper's answers.", handGone: "{name}: no homes at the moment.", stillHere: "Still in the group", remove: "Remove",
    unclear: "{time}: somebody in the group asked to stop the answers. We couldn't tell which owner it was, so nothing has stopped. Please ask the owners in the group. An owner who wants to stop can sign in and do it under \"Notifications\".", unclearDone: "Done",
    ownerStopped: "This owner has stopped the helper's answers in this group. Only the owner can turn them on again.",
    stop: "Stop using", askStop: "Stop using the helper in this group?", askStopWhy: "The helper stops reading messages and answering, and then leaves the group by itself. To use it again, please invite it and turn it on again.",
    failed: "This wasn't saved. Please try again.", unsure: "We can't tell whether it was turned on. Please reload the page to see the current status.", unsureStop: "We can't tell whether this was saved. Please reload the page to see the current status.", changed: "This was just updated. Please check it before you continue.",
  },
} as const;
export type OwnerGroupSetupCopy = (typeof ownerGroupSetupCopy)["zh-TW"] | (typeof ownerGroupSetupCopy)["en"];
