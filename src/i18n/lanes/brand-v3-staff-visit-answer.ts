import type { Locale } from "../index";

// MGT-205-AC1 to AC7 (adopted with its strings, CoS 2026-12-22): staff write down when the tenant is home. Both languages
// are verbatim from the story's table. The tenant's page reads `tenant*`, the vendor's page `vendor`, staff the rest.
const copy = {
  "zh-TW": {
    question: "師傅到訪時，租客會在家嗎？",
    home: "租客表示會在家",
    notAsked: "尚未詢問租客",
    slotsLabel: "方便的時段（可以多選）",
    nobodyHome: "租客不在家時，目前無法在此安排進屋。請與租客約一個有人在家的時段。",
    whichTenant: "是哪一位租客報修？",
    unknown: "尚未確認租客何時在家。確認後，廠商才能約時間。",
    record: "記下租客的回覆",
    recorded: "租客會在家・{slots}（{staff}於 {date} 記下）",
    tenantRecorded: "{company}已依你的回覆，記下你方便的時段：{slots}。",
    tenantChange: "修改時段",
    vendor: "租客會在家，方便 {slots}（{company}記下）",
    agreedNotJoined: "{name}尚未加入租多啦，不會收到通知。請告知對方到訪時間。",
    offeredNotJoined: "{name}尚未加入租多啦。請打電話確認，再記下約好的時間。",
    authorisedEntry: "租客選擇授權進入，目前無法在此約定時間。請聯絡租客，請對方在報修頁按「取消授權進入」，並選擇在家的時段。",
  },
  en: {
    question: "Will the tenant be home for the visit?",
    home: "The tenant says they'll be home",
    notAsked: "I haven't asked yet",
    slotsLabel: "Times that suit them (choose any)",
    nobodyHome: "Entry while nobody is home can't be arranged here yet. Agree on a time when someone is home.",
    whichTenant: "Which tenant reported this?",
    unknown: "We don't know yet when the tenant is home. The vendor can offer a time once we do.",
    record: "Record the tenant's answer",
    recorded: "The tenant will be home: {slots} (recorded by {staff} on {date})",
    tenantRecorded: "{company} recorded the times you said suit you: {slots}.",
    tenantChange: "Change times",
    vendor: "The tenant will be home: {slots} (recorded by {company})",
    agreedNotJoined: "{name} hasn't joined and won't be notified. Please tell them the visit time.",
    offeredNotJoined: "{name} hasn't joined. Call them to confirm, then record the agreed time.",
    authorisedEntry: "The tenant allowed entry while away. A time can't be agreed here yet. Ask them to cancel that on the repair page and choose times when they're home.",
  },
};
export type StaffVisitAnswerCopy = typeof copy["zh-TW"];
export function staffVisitAnswerCopy(locale: Locale): StaffVisitAnswerCopy { return copy[locale]; }
