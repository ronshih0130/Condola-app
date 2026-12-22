import { normalizePhone } from "../server/lease-rules";

export function normalizeContactPhone(value: string) {
  return normalizePhone(value.replace(/[\s()-]/g, ""));
}

export function contactEmailChanged(before: string | null, after: string | null) {
  return (before?.trim().toLowerCase() ?? "") !== (after?.trim().toLowerCase() ?? "");
}

/** MGT-160-AC10 / MGT-177-AC9. Compare the saved contact, never the (possibly older) delivery
 * snapshot. First fills keep the invitation. Clearing an existing number retires it too.
 * A changed email, even a first fill without a pending link, also resets an unused
 * wizard login to the address a fresh lease would get and retires old reset links.
 * A shared owner/tenant gets the same result through either editor. */
export function contactReplaced(field: "phone" | "email", before: string | null, after: string | null) {
  const saved = before?.trim(), next = after?.trim() ?? "";
  if (!saved) return false;
  return field === "email" ? contactEmailChanged(saved, next)
    : (normalizeContactPhone(saved) ?? saved) !== (normalizeContactPhone(next) ?? next);
}
