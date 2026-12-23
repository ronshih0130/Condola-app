import type { Client } from "pg";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { svc } from "./db";
import { FlowError } from "./errors";
import { can } from "./perms";
import type { Session } from "./types";

/**
 * MGT-229: tenants who may not have received a payment reminder. app.rent_reminder_mail_missing decides who; it asks the
 * job's own rule and the line the job writes when it is through. Nothing is stored for the row: it is worked out on opening.
 */
export type RemindersNotSent = { state: "off" } | { state: "ready"; people: number; /** The latest day whose run didn't happen or broke off (YYYY-MM-DD). */ brokenOn: string | null };
export type ReminderNotSentRow = { leaseId: string; month: string; tenant: string; place: string; dueDate: string; daysLate: number; balance: string; currency: string };

/** MGT-229-AC5: the rights that show the same facts under a bill (MGT-216). */
export const remindersNotSentAllowed = (session: Session) => session.kind === "staff" && can(session, "stmt.view") && can(session, "props.view");
/** The setting names the company. Without it nothing is read; the database function asks the whole rule again. */
export function remindersNamed(value: unknown, orgId: string): boolean {
  const setting = value && typeof value === "object" ? value as { enabled?: unknown; allowed_org_ids?: unknown } : {};
  return setting.enabled === true && Array.isArray(setting.allowed_org_ids) && setting.allowed_org_ids.includes(orgId);
}

/** One row for the company and the time in these two parameters. Only the service may ask. */
export const remindersNotSentSql = (org: string, now: string) => `SELECT count(DISTINCT m.contact_id) FILTER (WHERE m.through)::int AS people,
  to_char(max(m.run_on) FILTER (WHERE NOT m.through), 'YYYY-MM-DD') AS "brokenOn" FROM app.rent_reminder_mail_missing(${org}, ${now}) m`;
/** In the caller's service transaction. */
export async function readRemindersNotSentOn(client: Client, orgId: string, now = new Date()): Promise<RemindersNotSent> {
  const row = (await client.query<{ people: number; brokenOn: string | null }>(remindersNotSentSql("$1", "$2"), [orgId, now.toISOString()])).rows[0];
  if (!row) throw new Error("Missing reminders not sent");
  return { state: "ready", ...row };
}
async function admitted(session: Session): Promise<Session> {
  const viewer = await guardEffectiveSession(session, "stmt.view");
  if (!remindersNotSentAllowed(viewer)) throw new FlowError("errors.forbidden");
  return viewer;
}
const READ = { readOnly: true } as const, LIMIT = "SET LOCAL statement_timeout = '2s'";
/** The row on its own, for a company with custom roles (today-page-load.ts reads it with the others). */
export async function remindersNotSentTurn(session: Session): Promise<RemindersNotSent> {
  const viewer = await admitted(session);
  return svc(null, async client => {
    await client.query(LIMIT);
    const setting = (await client.query<{ value: unknown }>("SELECT value FROM platform_settings WHERE key = 'rent_reminder_mail'")).rows[0];
    return remindersNamed(setting?.value, viewer.orgId) ? readRemindersNotSentOn(client, viewer.orgId) : { state: "off" as const };
  }, READ);
}

/** One row for each tenant and bill, the earliest due date first. The people come first, on their own: joined with the names
 * inside one plan, the function could be asked again for each row. */
const LIST_SQL = `WITH missing AS MATERIALIZED (SELECT DISTINCT m.invoice_id, m.lease_id, m.contact_id FROM app.rent_reminder_mail_missing($1, $2) m)
SELECT m.lease_id::text AS "leaseId", to_char(i.period_start, 'YYYY-MM') AS month, c.display_name AS tenant,
  pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place, to_char(i.due_date, 'YYYY-MM-DD') AS "dueDate",
  greatest(($2::timestamptz AT TIME ZONE pr.timezone)::date - i.due_date, 0) AS "daysLate", i.balance_minor::text AS balance, i.currency::text AS currency
 FROM missing m JOIN invoices i ON i.org_id = $1 AND i.id = m.invoice_id
 JOIN contacts c ON c.org_id = $1 AND c.id = m.contact_id
 JOIN leases l ON l.org_id = $1 AND l.id = m.lease_id
 JOIN properties pr ON pr.org_id = $1 AND pr.id = l.property_id
 JOIN units u ON u.org_id = $1 AND u.id = l.unit_id
 LEFT JOIN rooms r ON r.org_id = $1 AND r.id = l.target_room_id
 ORDER BY i.due_date, place, c.display_name, m.invoice_id, m.contact_id`;
export async function listRemindersNotSent(session: Session, now = new Date()): Promise<ReminderNotSentRow[]> {
  const viewer = await admitted(session);
  return svc(null, async client => {
    await client.query(LIMIT);
    return (await client.query<ReminderNotSentRow>(LIST_SQL, [viewer.orgId, now.toISOString()])).rows;
  }, READ);
}
