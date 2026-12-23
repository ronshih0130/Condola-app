import type { Locale } from "../index";

/** PLT-55-AC16: what staff read where a tenant without an Email address didn't get the LINE message, or may not have. */
export type LineNoteState = "refused" | "unclear";
const copy: Record<Locale, Record<"payment" | "visit", Record<LineNoteState, (tenant: string) => string>>> = {
  "zh-TW": {
    payment: {
      refused: tenant => `LINE 通知未送出，請直接告知${tenant}繳款結果。`,
      unclear: tenant => `無法確認 LINE 通知是否送出，請直接告知${tenant}繳款結果。`,
    },
    visit: {
      refused: tenant => `LINE 通知未送出，請直接告知${tenant}到場時間。`,
      unclear: tenant => `無法確認 LINE 通知是否送出，請直接告知${tenant}到場時間。`,
    },
  },
  en: {
    payment: {
      refused: tenant => `The LINE message wasn't sent. Please tell ${tenant} the payment result directly.`,
      unclear: tenant => `We can't confirm that the LINE message was sent. Please tell ${tenant} the payment result directly.`,
    },
    visit: {
      refused: tenant => `The LINE message wasn't sent. Please tell ${tenant} the visit time directly.`,
      unclear: tenant => `We can't confirm that the LINE message was sent. Please tell ${tenant} the visit time directly.`,
    },
  },
};
export const lineStaffNote = (locale: Locale, about: "payment" | "visit", state: LineNoteState, tenant: string) => copy[locale][about][state](tenant);
