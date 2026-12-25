import type { Locale } from "../index";

export const partnerConsentStrings = {
  "zh-TW": {
    title: "確認隱私權政策",
    summary: "本服務可能委託第三方 AI 服務協助處理資料。",
    checkbox: "我已閱讀並代表公司同意《隱私權政策》",
    accept: "同意並開始使用",
    logout: "登出",
    waiting: "等待公司管理員同意",
    privacy: "隱私權政策",
    version: "版本",
    effective: "生效日期",
    read: "閱讀全文",
    fallback: "暫無本語系版本",
    authority: "本人有權代表公司同意",
    required: "請勾選兩項確認後繼續。",
    changed: "《隱私權政策》已更新，因此尚未儲存你的同意。請重新閱讀後再勾選兩個方框。",
    unnamed: "尚未儲存你的同意。請閱讀《隱私權政策》後，再勾選兩項確認。",
    unavailable: "隱私權政策暫時無法顯示，請稍後再試。",
    history: "合規同意紀錄",
    time: "同意時間",
    consenter: "同意人",
  },
  en: {
    title: "Confirm the Privacy Policy",
    summary: "This service may engage third-party AI services to help process data.",
    checkbox: "I have read and agree to the Privacy Policy on behalf of the company.",
    accept: "Agree and start",
    logout: "Sign out",
    waiting: "Waiting for a company administrator to agree",
    privacy: "Privacy Policy",
    version: "Version",
    effective: "Effective date",
    read: "Read full text",
    fallback: "This language is not available yet",
    authority: "I am authorized to agree on behalf of the company.",
    required: "Check both boxes to continue.",
    changed: "The Privacy Policy has been updated, so your agreement wasn't saved. Please read it again, then check both boxes.",
    unnamed: "Your agreement wasn't saved. Please read the Privacy Policy, then check both boxes.",
    unavailable: "The Privacy Policy is unavailable. Please try again later.",
    history: "Compliance consent records",
    time: "Consent time",
    consenter: "Agreed by",
  },
} as const;

export function partnerConsentCopy(locale: Locale) {
  return partnerConsentStrings[locale];
}
