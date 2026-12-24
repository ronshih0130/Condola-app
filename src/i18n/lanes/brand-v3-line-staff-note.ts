import type { Locale } from "../index";

/** PLT-55-AC16, AC16a and AC16c: what staff read where somebody didn't get the LINE message, or may not have. */
export type LineNoteState = "refused" | "unclear";
/** A payment result, an agreed visit time, the question about a time, the same agreed time for the vendor, an estimate for the owner, a reopened repair for
 * the vendor, a handover record for the tenant. */
export type LineNoteAbout = "payment" | "visit" | "question" | "confirmed" | "approval" | "reopened" | "handover";
const lead: Record<Locale, Record<LineNoteState, string>> = {
  "zh-TW": { refused: "LINE 通知未送出", unclear: "無法確認 LINE 通知是否送出" },
  en: { refused: "The LINE message wasn't sent.", unclear: "We can't confirm that the LINE message was sent." },
};
const ask: Record<Locale, Record<LineNoteAbout, (person: string) => string>> = {
  "zh-TW": {
    payment: person => `請直接告知${person}繳款結果。`,
    visit: person => `請直接告知${person}到場時間。`,
    question: person => `請直接聯絡${person}確認到場時間。`,
    confirmed: person => `請直接告知${person}到場時間已確認。`,
    approval: person => `請直接聯絡${person}核准估價。`,
    reopened: person => `請直接告知${person}本案已重開。`,
    handover: person => `請直接聯絡${person}查看點交紀錄。`,
  },
  en: {
    payment: person => `Please tell ${person} the payment result directly.`,
    visit: person => `Please tell ${person} the visit time directly.`,
    question: person => `Please contact ${person} directly to confirm the visit time.`,
    confirmed: person => `Please tell ${person} directly that the visit time is confirmed.`,
    approval: person => `Please contact ${person} directly about approving the estimate.`,
    reopened: person => `Please tell ${person} directly that this repair was reopened.`,
    handover: person => `Please contact ${person} directly about the handover record.`,
  },
};
export const lineStaffNote = (locale: Locale, about: LineNoteAbout, state: LineNoteState, person: string) =>
  `${lead[locale][state]}${locale === "en" ? " " : "，"}${ask[locale][about](person)}`;
