import type { Locale } from "../index";

// MGT-178 room page (hub stories.md MGT-178, screens.md Round 49, room-1214 frames 1–5).
// Copy card APPROVED, Ron 12/14 ~23:30 PT 「照這樣核准 (Recommended)」: vacant (room / unit), noTenant, title, saved,
// labelRequired, labelTaken, areaPositive. The others are earlier approved strings this story cites:
// amountPositive and fixFields (R30-MO), saveFailed + retry (GS-02), saving (「儲存中…」), optional 「（選填）」,
// unitNumber 「單位號碼」 (MGT-79-AC7); noTenantLease 「此租約尚未指定租客。」 (stories.md lease page line 1 item 6, the
// room page's sentence with 租約 as the subject; used for a 整層 unit, which is not a 房間). English pending Design.
const zh = {
  vacantRoom: "此房間待出租。",
  vacantUnit: "此單位待出租。",
  noTenant: "此房間的租約尚未指定租客。",
  noTenantLease: "此租約尚未指定租客。",
  title: "房間資料",
  saved: "房間資料已儲存",
  labelRequired: "請輸入房號。",
  labelTaken: "此房號已在使用。",
  areaPositive: "坪數要大於 0。",
  amountPositive: "金額要大於 0。",
  fixFields: "還有欄位要修正。",
  saveFailed: "沒有存成功，請再試一次。",
  retry: "再試一次",
  saving: "儲存中…",
  optional: "（選填）",
  unitNumber: "單位號碼",
};
const en: typeof zh = {
  vacantRoom: "This room is available.",
  vacantUnit: "This unit is available.",
  noTenant: "This room's lease has no tenant yet.",
  noTenantLease: "This lease has no tenant yet.",
  title: "Room details",
  saved: "Room details saved",
  labelRequired: "Enter a room number.",
  labelTaken: "This room number is already in use.",
  areaPositive: "Area must be more than 0.",
  amountPositive: "Amount must be more than 0.",
  fixFields: "Some fields still need fixing.",
  saveFailed: "Couldn't save. Please try again.",
  retry: "Try again",
  saving: "Saving…",
  optional: "(optional)",
  unitNumber: "Unit number",
};
export const mgt178Copy = (locale: Locale) => locale === "zh-TW" ? zh : en;
