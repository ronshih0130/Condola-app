// MGT-179 物件頁「新增房間」 (hub 07-brand/brand-3.0-1113/stories.md MGT-179; room-1214 frame 6). zh-TW only, every value
// quoted from an approved source; English is pending Design, so en shows these too (as B-042b). No new strings (P52).
// The words that already have keys stay there: 「新增房間」 s_5035250 (R19 Q12), 「房號」 i_room_no, 「房型」 i_room_type,
// 「單位」 i_unit_label, 「取消」 i_cancel; the 房型 option words are propertyCopy's (MGT-178-AC4, `brand-v3-property.ts`).
export const mgt179Copy = {
  // MGT-179 copy card 1, APPROVED Ron 12/14 ~23:30 PT 「照這樣核准 (Recommended)」.
  title: "新增房間・{物件}",
  // MGT-179-AC2 cites MGT-178-AC4's errors: MGT-178 copy card 5 and 6 (APPROVED 12/14), 「還有欄位要修正。」 (approved).
  labelRequired: "請輸入房號。",
  labelTaken: "此房號已在使用。",
  fixFields: "還有欄位要修正。",
  // MGT-178-AC4 「儲存中…」; GS-02 「沒有存成功，請再試一次。」 + 「再試一次」.
  saving: "儲存中…",
  failed: "沒有存成功，請再試一次。",
  retry: "再試一次",
  // Frame 6 「房型 （選填）」.
  optional: "（選填）",
  // Frame 6's empty 房型 option, and PLT-58-AC7's 「—」.
  empty: "—",
  // MGT-179-AC3: the approved create-flows toast 「已建立 {房間}」 (mockup u-*: 「已建立 3F」).
  created: "已建立 {房間}",
} as const;
