import { guardEffectiveSession } from "./b017-custom-role-governance";
import { brandLeasePanel } from "./b3-lease-panel";
import { dailyOpsPanelEnabledForOrg } from "./b057-daily-ops-flags";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import { displaySampleName } from "./sandbox-data";
import type { Session } from "./types";

/** Names by reason; each person stands in one list. `fillHref`: where this viewer may add a missing Email. */
export type RentReminderLeftOut = { notJoined: string[]; turnedOff: string[]; noEmail: string[]; fillHref: string | null };
const nobody = (): RentReminderLeftOut => ({ notJoined: [], turnedOff: [], noEmail: [], fillHref: null });
const forbidden = (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden";
const log = (error: unknown) => { if (!forbidden(error)) logServerError("rent_reminder_left_out", error); };

/** The job's own LINE check. It holds short locks and gives up when a setting is being saved: then nobody is named. */
async function reachedInLine(orgId: string, contactId: string): Promise<boolean> {
  try {
    return (await svc(null, client => client.query<{ reaches: boolean }>("SELECT app.rent_reminder_line_reaches($1,$2) AS reaches", [orgId, contactId]))).rows[0]?.reaches !== false;
  } catch (error) { log(error); return true; }
}

/** The panel on 租約 that adds a missing Email (MGT-113), when it is there and this viewer may save it. */
async function fillHrefFor(viewer: Session, leaseId: string): Promise<string | null> {
  try {
    if (!await dailyOpsPanelEnabledForOrg(viewer.orgId)) return null;
    const panel = await brandLeasePanel(viewer, leaseId);
    return panel.state === "ready" && panel.canFill ? `/m/leases?lease=${encodeURIComponent(leaseId)}` : null;
  } catch (error) { log(error); return null; }
}

/**
 * MGT-216: the tenants on this lease who get no rent reminder, main tenant first. The database function reads the reminder
 * job's own switches, days and recipients. For administrators, managers and accountants who may see the bills; for everybody
 * else nothing is read, and a failed read names nobody. That a tenant turned the notifications off is for viewers who may
 * see it on the tenant's page (tenants.contact, PLT-55-AC11). The page checks the lease itself.
 */
export async function tenantsWithoutRentReminder(session: Session, leaseId: string): Promise<RentReminderLeftOut> {
  try {
    if (session.kind !== "staff" || !isUuid(leaseId)) return nobody();
    const viewer = await guardEffectiveSession(session, "stmt.view");
    if (!["admin", "manager", "accountant"].includes(viewer.role ?? "") || !can(viewer, "stmt.view")) return nobody();
    const rows = (await svc(null, client => client.query<{ id: string; name: string; reason: string; line: boolean }>(
      `SELECT c.id::text AS id, c.display_name AS name, t.reason,
              t.line_bound AND o.feature_flags->'rent_reminders_v2' = 'true'::jsonb AS line
         FROM app.rent_reminder_mail_left_out($1,$2) t
         JOIN organizations o ON o.id = $1
         JOIN contacts c ON c.org_id = $1 AND c.id = t.contact_id
         JOIN LATERAL (SELECT CASE lp.role WHEN 'primary' THEN 0 ELSE 1 END AS place, lp.created_at FROM lease_parties lp
           WHERE lp.org_id = $1 AND lp.lease_id = $2 AND lp.contact_id = c.id AND lp.role IN ('primary', 'co_tenant') ORDER BY 1, 2 LIMIT 1) p ON true
        ORDER BY p.place, p.created_at, c.id`, [viewer.orgId, leaseId]), { readOnly: true })).rows;
    const out = nobody();
    for (const row of rows) {
      const name = displaySampleName(row.name);
      if (row.reason === "not_joined") out.notJoined.push(name);
      else if (row.reason === "turned_off") { if (can(viewer, "tenants.contact")) out.turnedOff.push(name); }
      // LINE carries rent reminders only while rent_reminders_v2 is on; the job's check decides.
      else if (row.reason === "no_email" && !(row.line && await reachedInLine(viewer.orgId, row.id))) out.noEmail.push(name);
    }
    if (out.noEmail.length) out.fillHref = await fillHrefFor(viewer, leaseId);
    return out;
  } catch (error) { log(error); return nobody(); }
}
