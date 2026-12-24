import { svc } from "./db";
import { sqlStateForLog } from "./errors";
import { mailReady, sendMail } from "./mail";
import { DELIVERY_DB_STEP_MS, DeliveryKindRefused, isBusy, pause, runDeliveryAttempts, within,
  type DeliveryAdapter, type DeliveryRun } from "./notification-delivery";
import { reminderClock, type ReminderClock } from "./reminder-foundation";

/** Rent reminders to tenants by Email: 3 days before the due date and on the first day overdue. No other kind of mail. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** People of one company who get a reminder in one run, when planning and when sending. The tenants of one bill stay
 * together, so the last bill can take it a person or two further. What is left over isn't sent on a later day. */
const RUN_LIMIT = 500;
/** The older staff mails and the LINE push job start after this step, so the whole step ends within this time. */
export const STEP_LIMIT_MS = 4 * 60_000;
/** The longest wait for one mail; less when the step is nearly over. */
export const MAIL_TIMEOUT_MS = 30_000;
const LEAST_MAIL_MS = 10_000;
/** After a mail: writing down its result, and giving back what was never handed over. */
const AFTER_MAIL_MS = 2 * DELIVERY_DB_STEP_MS;
const START_NEEDS_MS = DELIVERY_DB_STEP_MS + LEAST_MAIL_MS + AFTER_MAIL_MS;
const CLAIM_NEEDS_MS = 2 * DELIVERY_DB_STEP_MS + START_NEEDS_MS;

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

/** The connection failed, or the database closed it: nobody knows whether the step went through. */
function connectionLost(error: unknown) {
  const code = sqlStateForLog(error);
  return !code || code === "EPIPE" || /^(08|57P)/.test(code);
}

/** One database step. Tries again when another transaction holds a row (twice) or the connection was lost (once; `lostAnswer`).
 * Only for steps that are safe to repeat: what a provider may already have is never claimed again. */
async function step<T>(left: () => number, work: () => Promise<T>, lostAnswer?: () => void): Promise<T> {
  for (let busy = 0, lost = 0; ;) {
    try { return await within(Math.max(0, Math.min(DELIVERY_DB_STEP_MS, left())), work); } catch (error) {
      if (isBusy(error) ? ++busy > 2 : !connectionLost(error) || ++lost > 1) throw error;
      if (left() < DELIVERY_DB_STEP_MS + 1000) throw error;
      if (lost) lostAnswer?.();
      await pause();
    }
  }
}

function logFailure(step: string, error: unknown) {
  console.error("rent_reminder_mail_failed", { step, code: sqlStateForLog(error) ?? "unknown" });
}

const off = { planned: 0, processed: 0, accepted: 0, failed: 0 };

/** Never throws and never runs longer than STEP_LIMIT_MS, so the older reminders after it always start.
 * `planned` and `processed` count people: mails planned, and mails handed to the sender. */
export async function runRentReminderMail(at: ReminderClock = () => new Date(),
  { ready = mailReady, adapter = rentReminderMailAdapter(), limit = RUN_LIMIT, elapsed = Date.now }:
  { ready?: typeof mailReady; adapter?: DeliveryAdapter; limit?: number; elapsed?: () => number } = {}) {
  const now = reminderClock(at), end = elapsed() + STEP_LIMIT_MS;
  const left = () => end - elapsed(), timeLeft = () => left() >= CLAIM_NEEDS_MS;
  let orgs: string[];
  try {
    orgs = rentReminderMailOrgs((await step(left, () => svc(null, c => c.query<{ value: unknown }>(
      "SELECT value FROM public.platform_settings WHERE key='rent_reminder_mail'")))).rows[0]?.value);
    if (!orgs.length) return { ...off, skipped: "off" };
    if (!(await ready()).ok) return { ...off, skipped: "mail not ready" };
  } catch (error) {
    logFailure("setting", error);
    return { ...off, skipped: "unreadable" };
  }
  const result = { ...off }, out = { companies: 0, bills: 0, mails: 0 };
  let broken = false, unsure = 0; // Bills whose number of planned mails is not known.
  const fail = (name: string, error: unknown) => { result.failed++; logFailure(name, error); };
  for (const org of orgs) {
    if (!timeLeft()) { out.companies++; continue; }
    let bills: { id: string }[], through = true, leftOver = 0; // MGT-229: `through` = this company's day is finished; no line is written otherwise.
    const start = now(); // The day whose bills these are, also when the run passes midnight.
    try {
      bills = (await step(left, () => svc(null, c => c.query<{ id: string }>(
        `SELECT i.id::text FROM public.invoices i JOIN public.organizations o ON o.id=i.org_id
         JOIN pg_catalog.pg_timezone_names z ON z.name=o.timezone
         WHERE i.org_id=$1 AND i.status IN ('open','partially_paid') AND i.balance_minor>0
           AND ($2::timestamptz AT TIME ZONE z.name)::date-i.due_date IN (-3,1)
         ORDER BY i.due_date,i.id`, [org, start.toISOString()])))).rows;
    } catch (error) { fail("bills", error); broken = true; out.companies++; continue; }
    let planned = 0;
    for (const [index, bill] of bills.entries()) {
      if (planned >= limit || !timeLeft()) {
        out.bills += bills.length - index;
        if (planned >= limit) leftOver = bills.length - index; else through = false;
        break;
      }
      try {
        let repeated = false;
        const people = await step(left, () => svc(null, async c => (await c.query<{ people: number | null }>(
          "SELECT app.rent_reminder_mail_schedule($1,$2,$3) AS people", [org, bill.id, now().toISOString()])).rows[0]?.people ?? null),
          () => { repeated = true; });
        // "Nothing planned" on the second try can also mean that the first one planned it and its answer was lost.
        if (people === null && repeated) { unsure++; broken = true; through = false; }
        planned += people ?? 0;
      } catch (error) { fail("plan", error); broken = true; through = false; out.bills++; }
    }
    result.planned += planned;
    const plannedAt = now();
    const before = result.processed, sentBefore = result.accepted, most = Math.max(limit, planned);
    const unstarted: { id: string; token: string }[] = [];
    let stopped = false;
    const run: DeliveryRun = {
      mayClaim: () => !(stopped = result.processed - before >= most || !timeLeft()),
      mayStart: () => !(stopped = left() < START_NEEDS_MS),
      mailMs: () => left() - AFTER_MAIL_MS,
      handedOver(outcome) {
        result.processed++;
        if (outcome.result === "accepted") result.accepted++;
      },
      giveBack(id, token, error) {
        unstarted.push({ id, token });
        if (error) { fail("start", error); broken = true; }
      },
    };
    // One mail that can't be written down, or one lost connection, doesn't cost the others theirs. What was started stays
    // claimed, so the next pass skips it. Two lost connections in a row end the run of this company.
    let lostAt = -1, done = false;
    for (let passes = 5; passes > 0 && !done; passes--) {
      try {
        await runDeliveryAttempts(org, adapter, most, { only: "b136_rent", adapterTimeoutMs: MAIL_TIMEOUT_MS, run });
        done = true;
      } catch (error) {
        fail("send", error);
        if (error instanceof DeliveryKindRefused) break;
        if (connectionLost(error)) {
          if (lostAt === result.processed) break;
          lostAt = result.processed;
          if (timeLeft()) await pause();
        }
      }
    }
    if (!done || lostAt >= 0) broken = true;
    if (!done || (stopped && result.processed - before < most)) through = false;
    if (unstarted.length) {
      try {
        await step(left, () => svc(null, c => c.query("SELECT app.rent_reminder_mail_release($1,$2::uuid[],$3::text[])",
          [org, unstarted.map(claim => claim.id), unstarted.map(claim => claim.token)])));
      } catch (error) { fail("give back", error); } // The next run puts it back.
    }
    // After a lost connection a row may be claimed without this run knowing its token, so count by the plan there too.
    out.mails += Math.max(unstarted.length, stopped || !done || lostAt >= 0 ? planned - (result.processed - before) : 0);
    // Last, so that a run that ends here leaves no line. Each mail's own result stands in its row already.
    if (through) {
      const sent = result.accepted - sentBefore;
      try {
        await step(left, () => svc(null, c => c.query("SELECT app.rent_reminder_mail_through($1,$2,$3,$4,$5,$6)",
          [org, start.toISOString(), plannedAt.toISOString(), sent, result.processed - before - sent, leftOver])));
      } catch (error) { fail("through", error); }
    }
  }
  if (out.companies || out.bills || out.mails || unsure) {
    console.error("rent_reminder_mail_left_out", { reason: !timeLeft() ? "time" : broken ? "error" : "limit", ...out, planned: result.planned, sent: result.accepted, ...(unsure ? { unsure } : {}) });
  }
  return { ...result, skipped: null as string | null };
}
