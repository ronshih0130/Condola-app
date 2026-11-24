import type { Locale } from "../index";

// B-114 (TEN-58): RT-HO-CARD, RT-HO, RT-HO-DIS, R10-HO-PHASES and the R10-HO-CAP line, Brand 3.0 round 8 / round 10.
// zh-TW is verbatim from the approved stories and frames (P52):
// - TEN-58-AC1…AC7: stories.md TEN-58 (Ron 2026-11-18 「照這樣核准」); frames 「租客・首頁：點交紀錄請你看」,
//   「租客・點交紀錄（看、補照片、回覆）」 and 「租客・有不同意見」 (brand-3.0.html 4738-4768); 「點交」 as the 我的租約 entry is
//   the frame's own 「更多 › 我的租約 › 點交」 (fnote 4748). TEN-58-AC3 ≤ 2000 (Ron Q10 「A」).
// - TEN-58-AC9 (Ron round 10 batch 「Approve, all A」): the photos-full line, verbatim.
// - TEN-58-AC10 (Ron Q29 「a」): 「點交」, 「退租點交」, 「入住點交」, 「{日期}・已回覆」, 「待你看」.
// - 「這裡暫時讀不到，請再試一次。」 / 「再試一次」 are the shared approved O-STATES pair.
// R10-HO-CAP's 「照片 8／8」, 「寫下你看到的情況」 and 「2000 字以內」 are not in its new-words list: not used (design note O-9).
// No English wording is approved for this lane, so `en` carries the zh-TW strings (design note O-6).
const zh = {
  phase: { move_in: "入住", move_out: "退租" },
  card: "{company}留了{phase}點交紀錄，請你看一下。",
  go: "去看",
  title: "{phase}點交紀錄",
  heading: "{phase}點交",
  version: "第 {n} 版",
  recorded: "{date} {company}・記錄",
  confirm: "沒問題",
  disagree: "有不同意見",
  addPhotos: "補照片",
  disclaimer: "回「沒問題」只代表你看過這份紀錄，不代表同意任何扣款。",
  note: "說明",
  required: "必填",
  photosOptional: "照片（選填）",
  send: "送出",
  cancel: "取消",
  replied: "你 {date} 回覆：{response}",
  reupload: "重新上傳",
  photoFull: "這次點交的照片已經滿 8 張，不能再加。要補充請用文字說明。",
  empty: "還沒有點交紀錄。",
  readFailed: "目前無法載入，請再試一次。",
  retry: "再試一次",
  listTitle: "點交",
  listReplied: "{date}・已回覆",
  listPending: "待你查看",
  entry: "點交",
};
export type TenantHandoverCopy = typeof zh;
const copy: Record<Locale, TenantHandoverCopy> = { "zh-TW": zh, en: zh };
export function brandV3TenantHandoverCopy(locale: Locale): TenantHandoverCopy { return copy[locale] ?? zh; }
/** RT-HO dates: M/D, as the frame shows 「11/30」 (same as RT-HOME). */
export const handoverShortDate = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
