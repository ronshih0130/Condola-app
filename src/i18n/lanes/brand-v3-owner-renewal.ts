import type { Locale } from "../index";

// B-094 RO-RENEW R1 (OWN-36): approved tone-formal r16 copy; dates and amounts are display values. The failure line is the
// r16 form the CoS set for A3 on 2026-12-06 (「尚未儲存成功，請再試一次。」).
const copy = {
  "zh-TW": {
    question: "{tenant}的租約 {date} 到期，要續租嗎？",
    renew: "要續租",
    decline: "不續租",
    undecided: "尚未決定",
    ruleReason: "因為你的授權規則是「每次都問我」，才會徵詢你。",
    lowerRentReason: "新月租 {rent}，比現在低，依你的授權規則需由你決定。",
    renewed: "{tenant}續租到 {date}，月租 {rent}",
    renewedNoRent: "{tenant}續租到 {date}",
    moveOut: "{tenant} {date} 搬出，{company}會安排點交",
    tenantHidden: "租客",
    saveFailed: "尚未儲存成功，請再試一次。",
  },
  en: {
    question: "{tenant}'s lease ends on {date}. Renew it?",
    renew: "Renew",
    decline: "Don't renew",
    undecided: "Not decided yet",
    ruleReason: 'You’re being asked because your renewal rule is "Ask me every time".',
    lowerRentReason: "The new monthly rent of {rent} is lower than the current rent, so your renewal rule requires you to decide.",
    renewed: "{tenant} renewed until {date}, monthly rent {rent}",
    renewedNoRent: "{tenant} renewed until {date}",
    moveOut: "{tenant} moves out on {date}. {company} will arrange the handover.",
    tenantHidden: "Tenant",
    saveFailed: "Not saved yet. Please try again.",
  },
};
export function brandV3OwnerRenewalCopy(locale: Locale) {
  return copy[locale];
}
