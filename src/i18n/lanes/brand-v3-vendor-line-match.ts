import { vendorLineMatchCopy as sharedCopy } from "./vendor-line-match";

// B-125 R16-TONE, 報修與廠商: only the Brand 3.0 V-LINK page uses these replacements.
export const vendorLineMatchCopy = {
  ...sharedCopy,
  title: "確認要歸入你帳號的工單",
  body: "以下尚未結案的工單將歸入你的帳號，請確認。",
  back: "先回到本案",
  // VEN-33: the list leads back to the job, not to the workbench.
  next: "繼續",
} as const;
