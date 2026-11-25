/** B-128 / TEN-56-AC11. Approved Round 25 labels are also the persisted values. */
export const REPAIR_CATEGORIES = ["漏水", "電力", "冷氣", "熱水器", "門鎖", "其他"] as const;
export type RepairCategory = (typeof REPAIR_CATEGORIES)[number];
export const REPAIR_CATEGORY_TICKET_CATEGORY: Record<RepairCategory, "plumbing" | "electrical" | "hvac" | "appliance" | "other"> = {
  漏水: "plumbing",
  電力: "electrical",
  冷氣: "hvac",
  熱水器: "appliance",
  門鎖: "other",
  其他: "other",
};
export function isRepairCategory(value: unknown): value is RepairCategory {
  return typeof value === "string" && (REPAIR_CATEGORIES as readonly string[]).includes(value);
}
export const REPAIR_CATEGORY_LABEL = "類別（選填）";
export const REPAIR_CATEGORY_TIPS: Record<RepairCategory, string | null> = {
  漏水: "請先關閉附近的水源開關，並移開怕濕的物品。",
  電力: "跳電時請先檢查總開關。",
  冷氣: "冷氣不冷時，請先確認遙控器為冷氣模式，並清洗濾網。",
  熱水器: "熱水器不熱時，請先確認瓦斯開關已打開；電熱水器請確認電源。",
  門鎖: "電子鎖沒有反應時，請先更換電池。",
  其他: null,
};
