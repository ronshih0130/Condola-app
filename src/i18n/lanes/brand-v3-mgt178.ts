import type { Locale } from "../index";

// MGT-178 room page (hub stories.md MGT-178, screens.md Round 49, room-1214 frames 1–5).
// Copy card APPROVED, Ron 12/14 ~23:30 PT 「照這樣核准 (Recommended)」: vacant (room / unit), noTenant, title, saved,
// labelRequired, labelTaken, areaPositive. The others are earlier approved strings this story cites:
// amountPositive and fixFields (R30-MO), saveFailed + retry (GS-02), saving (「儲存中…」), optional 「（選填）」,
// unitNumber 「單位號碼」 (MGT-79-AC7); noTenantUnit 「此單位的租約尚未指定租客。」 (Ron 2026-12-15 「可以」 via CoS; mirrors
// the room page's 「此房間的租約尚未指定租客。」 for a 整層 unit, which is not a 房間). English pending Design.
const zh = {
  vacantRoom: "此房間待出租。",
  vacantUnit: "此單位待出租。",
  noTenant: "此房間的租約尚未指定租客。",
  noTenantUnit: "此單位的租約尚未指定租客。",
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
  // Ron 2026-12-28 (via CoS): the difference between the choices has to be clear. The words are the CoS's and Design's of that day.
  electricity: { unset: "未設定", meter: "各房獨立電表", reading: "依電表度數", included: "含在租金", direct: "租客自繳台電", even: "平均分攤" },
  electricityEven: "由各房平均分攤整張帳單時，請到「編輯物件」設定。",
  // Ron 2026-12-29 09:42 PT (via CoS): the room's own way, its home's and the import's mark are said separately. The two labels are the
  // CoS's of that day: the first only while the room really follows its home; the second names the mark and promises nothing about billing.
  electricityHome: "沿用整戶電費方式",
  electricityImported: "匯入標記",
};
const en: typeof zh = {
  vacantRoom: "This room is available.",
  vacantUnit: "This unit is available.",
  noTenant: "This room's lease has no tenant yet.",
  noTenantUnit: "This unit's lease has no tenant yet.",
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
  electricity: { unset: "Not set", meter: "A meter for each room", reading: "By meter reading", included: "Included in the rent", direct: "Tenant pays Taipower", even: "Even split" },
  electricityEven: "To split one whole bill evenly between the rooms, go to “Edit property”.",
  electricityHome: "Follows the home's way of charging",
  electricityImported: "Mark from the import",
};
export const mgt178Copy = (locale: Locale) => locale === "zh-TW" ? zh : en;
