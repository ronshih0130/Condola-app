import type { Session } from "../../../server/types";

/** components-basic-spec §8: the gallery is for company administrators only (「只有管理員看得到」). A native staff
 * admin, not an assigned custom role and not a tenant/owner portal session. Pure: reads nothing but the session. */
export function kitGalleryAdmitted(session: Pick<Session, "kind" | "role" | "customRole">): boolean {
  return session.kind === "staff" && session.role === "admin" && session.customRole?.assigned !== true;
}
