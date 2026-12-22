import { normalizePhone } from "../server/lease-rules";

export function normalizeContactPhone(value: string) {
  return normalizePhone(value.replace(/[\s()-]/g, ""));
}

/** MGT-160-AC10 / MGT-177-AC9. Compare the saved contact, never the (possibly older) delivery
 * snapshot. First fills are safe. Clearing an existing number retires it too. */
export function contactReplaced(field: "phone" | "email", before: string | null, after: string | null) {
  const saved = before?.trim(), next = after?.trim() ?? "";
  if (!saved) return false;
  return field === "email" ? saved.toLowerCase() !== next.toLowerCase()
    : (normalizeContactPhone(saved) ?? saved) !== (normalizeContactPhone(next) ?? next);
}
