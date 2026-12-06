import type { Locale } from "../index";

// MGT-83 AC1–AC6, mf-inherit / mf-override / mf-overridden and S2-custodian.
// CoS 2026-12-05: custody only; new security deposits only. r16 formal wording.
const copy = {
  "zh-TW": {
    propertyTitle: "金流設定", ownerTitle: "押金由誰保管", row: "押金保管方",
    owner: "屋主自行保管", company: "公司保管",
    ownerDescription: "租客將押金匯給屋主", companyDescription: "租客將押金匯入公司帳戶",
    inherit: "沿用屋主", property: "本物件", missing: "尚未設定",
    missingHint: "尚未設定，補上屋主後即可沿用其設定。",
    ownerSetting: "屋主設定：", override: "覆寫", follow: "沿用",
    editStart: "覆寫部分設定", edit: "編輯設定", restoreAll: "全部恢復沿用屋主",
    preview: "押金保管方若覆寫，只影響之後新收的押金；已收押金的保管方不變。",
    ownerNote: "保管方依收款當時的設定。之後改設定，只影響之後收的押金。",
    cancel: "取消", saveProperty: "儲存物件設定", saveOwner: "儲存變更",
    updated: "已更新物件金流設定",
    restoreTitle: "恢復沿用屋主設定？",
    restoreBody: "之後新收的押金改依屋主設定的保管方；已收押金的保管方不變。",
    restore: "恢復沿用", failed: "沒有存成功，請再試一次。",
    conflict: "狀態已變更，請重新整理。", retry: "再試一次",
    loadError: "目前無法載入，請再試一次。",
    settingsTitle: "物件設定", financialEntry: "金流設定", billingEntry: "帳務設定",
    // CoS 12/05: head crumb from the approved 3.0 crumb pattern (owner side reuses brand-v3-invite-card ownerCrumb).
    propertyCrumb: "物件與租客 › 物件 › {name} › 金流設定",
  },
  en: {
    propertyTitle: "Payment settings", ownerTitle: "Who holds the security deposit", row: "Security deposit custodian",
    owner: "Owner holds the security deposit", company: "Company holds the security deposit",
    ownerDescription: "The tenant transfers the security deposit to the owner", companyDescription: "The tenant transfers the security deposit to the company account",
    inherit: "Inherit from owner", property: "This property", missing: "Not set",
    missingHint: "Not set. Add an owner to inherit their settings.",
    ownerSetting: "Owner setting: ", override: "Override", follow: "Inherit",
    editStart: "Override selected settings", edit: "Edit settings", restoreAll: "Restore all owner settings",
    preview: "Overriding the security deposit custodian only affects newly collected security deposits. Existing security deposits retain their custodian.",
    ownerNote: "The custodian is determined when a security deposit is collected. Changes only affect future security deposits.",
    cancel: "Cancel", saveProperty: "Save property settings", saveOwner: "Save changes",
    updated: "Property payment settings updated",
    restoreTitle: "Restore owner settings?",
    restoreBody: "New security deposits will follow the owner’s custodian setting. Existing security deposits retain their custodian.",
    restore: "Restore", failed: "Could not save. Please try again.",
    conflict: "The status has changed. Please refresh.", retry: "Try again",
    loadError: "Unable to load right now. Please try again.",
    settingsTitle: "Property settings", financialEntry: "Payment settings", billingEntry: "Billing settings",
    propertyCrumb: "Properties & tenants › Properties › {name} › Payment settings",
  },
};
export function brandV3CustodianCopy(locale: Locale) { return copy[locale]; }
