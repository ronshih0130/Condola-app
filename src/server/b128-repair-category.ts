import { isRepairCategory, type RepairCategory } from "../lib/repair-category";
import { FlowError } from "./errors";

/** Undefined preserves legacy SQL; an empty selection is explicitly NULL. */
export function parseRepairCategory(value: unknown): RepairCategory | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (!isRepairCategory(value)) throw new FlowError("errors.generic");
  return value;
}

/** Refuse files and duplicate fields instead of silently coercing hostile input. */
export function repairCategoryInput(form: FormData): { repairCategory?: RepairCategory | null } {
  const values = form.getAll("repairCategory");
  if (!values.length) return {};
  if (values.length !== 1) throw new FlowError("errors.generic");
  return { repairCategory: parseRepairCategory(values[0]) };
}
