import { can } from "./perms";
import type { Session } from "./types";

// MGT-139: the existing management route authority, not a new permission.
export function canGlobalSearch(s: Session) {
  return s.kind === "staff" && !s.needsSandbox && can(s, "props.view");
}
export function canSearchPhone(s: Session) {
  return canGlobalSearch(s) && (s.role === "admin" || s.role === "manager") && can(s, "tenants.contact");
}
export function canSearchOwners(s: Session) {
  return canGlobalSearch(s) && can(s, "props.edit");
}

/** Server-derived, serializable shell options; never a substitute for API admission. */
export function globalSearchShellOptions(s: Session) {
  return canGlobalSearch(s) ? {
    phone: canSearchPhone(s),
    scope: `${s.userId}:${s.orgId}:${s.environment}:${s.role}:${canSearchOwners(s)}:${s.customRole?.assigned ?? false}`,
  } : undefined;
}
