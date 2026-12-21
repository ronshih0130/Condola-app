// B-042b 新增物件 (R2-UNIT-NEW; hub 07-brand/brand-3.0-1113/b042b-package-1214.md r2). Pure rules shared by the
// 3.0 form (inline errors, MGT-79-AC3: no request until step 1 is valid) and the server (which re-checks all of it).

export const B042B_MAX_ROOMS = 30; // MGT-80-AC2 (OQ-B042-09)
/** OQ-B042-07: a whole-unit 戶 with no 單位號碼 is stored as 「整戶」 (MGT-79-AC7). */
export const B042B_WHOLE_LABEL = "整戶";
export type B042bRentalMode = "whole_unit" | "by_room";
export type B042bOwnerMode = "existing" | "new" | "skip";

export type B042bStepOne = {
  name: string;
  /** The property picked from the 物件名稱 autocomplete: the new 戶 is created inside it. */
  existingPropertyId: string | null;
  unitLabel: string;
  rentalMode: B042bRentalMode | "";
  roomCount: number;
  rooms: readonly string[];
};
export type B042bStepOneErrors = Partial<Record<"name" | "rentalMode" | "roomCount" | "rooms", "required" | "range" | "duplicate">>;

/** MGT-80-AC1: 「房間 A」… chips; past 26 rooms the AC's other default, 1…N. */
export function b042bRoomLabels(count: number, prefix: string): string[] {
  const n = Math.max(0, Math.min(B042B_MAX_ROOMS, Math.trunc(count)));
  return Array.from({ length: n }, (_, index) => `${prefix} ${n <= 26 ? String.fromCharCode(65 + index) : String(index + 1)}`);
}

/** Keep the chips the user already renamed when the count changes; new chips get the default label. */
export function b042bResizeRooms(rooms: readonly string[], count: number, prefix: string): string[] {
  const defaults = b042bRoomLabels(count, prefix);
  const fresh = b042bRoomLabels(rooms.length, prefix);
  return defaults.map((label, index) => index < rooms.length && rooms[index] !== fresh[index] ? rooms[index] : label);
}

export function b042bStepOneErrors(step: B042bStepOne): B042bStepOneErrors {
  const errors: B042bStepOneErrors = {};
  if (!step.existingPropertyId && !step.name.trim()) errors.name = "required";
  if (step.rentalMode !== "whole_unit" && step.rentalMode !== "by_room") errors.rentalMode = "required";
  if (step.rentalMode === "by_room") {
    if (!Number.isInteger(step.roomCount) || step.roomCount < 1 || step.roomCount > B042B_MAX_ROOMS || step.rooms.length !== step.roomCount) {
      errors.roomCount = "range";
    } else {
      const labels = step.rooms.map(label => label.trim());
      if (labels.some(label => !label)) errors.rooms = "required";
      else if (new Set(labels).size !== labels.length) errors.rooms = "duplicate";
    }
  }
  return errors;
}

/** OQ-B042-07: 單位號碼, else 「整戶」 (整層) or the property's name (分房). uniqueUnitLabel suffixes a clash (整戶-2). */
export function b042bUnitLabel(unitLabel: string, rentalMode: B042bRentalMode, propertyName: string) {
  return unitLabel.trim() || (rentalMode === "whole_unit" ? B042B_WHOLE_LABEL : propertyName.trim());
}
