import { svc } from "./db";
import { sqlStateForLog } from "./errors";
import { mailReady, sendMail } from "./mail";
import { runDeliveryAttempts, type DeliveryAdapter } from "./notification-delivery";
import { reminderClock, type ReminderClock } from "./reminder-foundation";

/** Rent reminders to tenants by Email: 3 days before the due date and on the first day overdue. No other kind of mail. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Reminders of one company in one run. What is left over isn't sent on a later day. */
const RUN_LIMIT = 500;

/** The companies in platform_settings.rent_reminder_mail. Anything but a well-formed "on" is off. */
export function rentReminderMailOrgs(value: unknown): string[] {
  const setting = value && typeof value === "object" ? (value as { enabled?: unknown; allowed_org_ids?: unknown }) : {};
  const ids = setting.allowed_org_ids;
  if (setting.enabled !== true || !Array.isArray(ids) || !ids.every(id => typeof id === "string" && UUID.test(id))) return [];
  return [...new Set(ids as string[])];
}

/** The only real sender behind runDeliveryAttempts. It refuses every kind but the two rent reminders. */
export function rentReminderMailAdapter(send: typeof sendMail = sendMail): DeliveryAdapter {
  return {
    channel: "email",
    async deliver({ sourceKind, rentKind, message }) {
      if (sourceKind !== "b136_rent" || (rentKind !== "rent_due" && rentKind !== "rent_overdue") || !message?.subject || !message.html) {
        return { result: "failed", failureCode: "kind_refused" };
      }
      const { to, subject, html, text, replyTo } = message;
      const sent = await send({ to, subject, html, text, replyTo }, rentKind);
      if (sent.ok) return { result: "accepted", providerRef: sent.messageId };
      return sent.outcome === "unknown" ? { result: "unknown", failureCode: "mail_unknown" } : { result: "failed", failureCode: "mail_refused" };
    },
  };
}

/** Another transaction holds a row for a moment. Safe to repeat: what a provider may already have is never claimed again. */
async function whenFree<T>(work: () => Promise<T>): Promise<T> {
  for (let left = 2; ; left--) {
    try { return await work(); } catch (error) { if (!left || !["55P03", "57014"].includes(sqlStateForLog(error) ?? "")) throw error; }
  }
}

function logFailure(step: string, error: unknown) {
  console.error("rent_reminder_mail_failed", { step, code: sqlStateForLog(error) ?? "unknown" });
}

const off = { planned: 0, processed: 0, accepted: 0, failed: 0 };

/** Never throws, so the older reminders after it always run. */
export async function runRentReminderMail(at: ReminderClock = () => new Date(),
  { ready = mailReady, adapter = rentReminderMailAdapter() }: { ready?: typeof mailReady; adapter?: DeliveryAdapter } = {}) {
  const now = reminderClock(at);
  let orgs: string[];
  try {
    orgs = rentReminderMailOrgs((await svc(null, c => c.query<{ value: unknown }>(
      "SELECT value FROM public.platform_settings WHERE key='rent_reminder_mail'"))).rows[0]?.value);
    if (!orgs.length) return { ...off, skipped: "off" };
    if (!(await ready()).ok) return { ...off, skipped: "mail not ready" };
  } catch (error) {
    logFailure("setting", error);
    return { ...off, skipped: "unreadable" };
  }
  const result = { ...off };
  const counted: DeliveryAdapter = {
    channel: "email",
    async deliver(request) {
      const outcome = await adapter.deliver(request);
      if (outcome.result === "accepted") result.accepted++;
      return outcome;
    },
  };
  for (const org of orgs) {
    try {
      const bills = (await svc(null, c => c.query<{ id: string }>(
        `SELECT i.id::text FROM public.invoices i JOIN public.organizations o ON o.id=i.org_id
         JOIN pg_catalog.pg_timezone_names z ON z.name=o.timezone
         WHERE i.org_id=$1 AND i.status IN ('open','partially_paid') AND i.balance_minor>0
           AND ($2::timestamptz AT TIME ZONE z.name)::date-i.due_date IN (-3,1)
         ORDER BY i.due_date,i.id LIMIT $3`, [org, now().toISOString(), RUN_LIMIT]))).rows;
      for (const bill of bills) {
        try {
          const planned = await whenFree(() => svc(null, async c => (await c.query<{ id: string | null }>(
            "SELECT app.rent_reminder_mail_schedule($1,$2,$3)::text AS id", [org, bill.id, now().toISOString()])).rows[0]?.id));
          if (planned) result.planned++;
        } catch (error) { result.failed++; logFailure("plan", error); }
      }
      if (bills.length === RUN_LIMIT) console.error("rent_reminder_mail_limit_reached");
      // One mail that can't be written down doesn't cost the others theirs. It stays claimed, so the next pass skips it.
      for (let left = 5; left > 0; left--) {
        try {
          result.processed += await runDeliveryAttempts(org, counted, RUN_LIMIT, { only: "b136_rent" });
          break;
        } catch (error) {
          result.failed++;
          logFailure("send", error);
          if (!sqlStateForLog(error)) break; // Not from the database: a refused kind.
        }
      }
    } catch (error) { result.failed++; logFailure("bills", error); }
  }
  return { ...result, skipped: null as string | null };
}
