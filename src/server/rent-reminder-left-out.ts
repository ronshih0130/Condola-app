import { guardEffectiveSession } from "./b017-custom-role-governance";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { displaySampleName } from "./sandbox-data";
import type { Session } from "./types";

/**
 * MGT-216: the names of the tenants on this lease who get no rent reminder mail because they haven't joined, main tenant
 * first. The database function reads the reminder job's own switch and recipients. For administrators, managers and
 * accountants who may see the bills; everybody else, and a failed read, gets nobody. The page checks the lease itself.
 */
export async function tenantsWithoutRentReminder(session: Session, leaseId: string): Promise<string[]> {
  try {
    if (session.kind !== "staff" || !isUuid(leaseId)) return [];
    const viewer = await guardEffectiveSession(session, "stmt.view");
    if (!["admin", "manager", "accountant"].includes(viewer.role ?? "") || !can(viewer, "stmt.view")) return [];
    const rows = (await svc(null, client => client.query<{ name: string }>(
      `SELECT c.display_name AS name FROM app.rent_reminder_mail_left_out($1,$2) AS t(id)
         JOIN contacts c ON c.org_id = $1 AND c.id = t.id
         JOIN lease_parties lp ON lp.org_id = $1 AND lp.lease_id = $2 AND lp.contact_id = c.id AND lp.role IN ('primary', 'co_tenant')
        ORDER BY CASE lp.role WHEN 'primary' THEN 0 ELSE 1 END, lp.created_at, lp.id`, [viewer.orgId, leaseId]), { readOnly: true })).rows;
    return rows.map(row => displaySampleName(row.name));
  } catch (error) {
    if (!(error instanceof FlowError && error.key === "errors.forbidden")) logServerError("rent_reminder_left_out", error);
    return [];
  }
}
