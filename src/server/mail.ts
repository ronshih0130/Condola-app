import { formatTaipeiDate } from "./time";

/** Workers-compatible mail. Cloudflare Email Sending is the default. Brevo and Resend are config-selected backups. */

export type MailProvider = "cloudflare" | "brevo" | "resend";

/** Cloudflare Email Sending sender on send.condola.app. */
export const CLOUDFLARE_FROM = { email: "noreply@send.condola.app", name: "租多啦 Condola" };
/** String form for providers that take a single From header. */
export const MAIL_FROM = "\"租多啦 Condola\" <noreply@send.condola.app>";
/** Brevo sender. Supabase already authenticates this address on smtp-relay.brevo.com. */
export const BREVO_FROM_NAME = "租多啦 Condola";
export const BREVO_FROM_EMAIL = "no-reply@condola.app";
export const SERVICE_EMAIL = "service@condola.app";

const permittedKinds = ["signing_notice", "signing_code", "joining_code", "signup_verification", "password_reset",
  "rent_due", "rent_overdue"] as const;
export type MailKind = typeof permittedKinds[number] | "team_invitation" | "reminder" | "report";

export type MailMessage = {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
};

export type MailResult =
  | { ok: true; messageId: string; provider: MailProvider }
  | { ok: false; skipped: true; reason: string; outcome?: "rejected" | "unknown" };

export const MAIL_RECIPIENT_REFUSED = "recipient not allowed";

// Reject controls and non-ASCII before trimming or case folding. Never interpret
// a display name, list, wildcard or local-part alias as a single mailbox.
function mailbox(raw: string): string | null {
  if (typeof raw !== "string" || /[^ -~]/.test(raw)) return null;
  const value = raw.trim().toLowerCase();
  const [local, domain, extra] = value.split("@");
  if (value.length > 254 || local.length > 64 || !domain || extra !== undefined) return null;
  if (!/^[a-z0-9_%+'-]+(?:\.[a-z0-9_%+'-]+)*$/.test(local)) return null;
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return value;
}

// Date.parse alone normalizes impossible dates and accepts local times without an offset.
function mailDeadline(value: string | undefined): number {
  const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/;
  const date = value && iso.exec(value)?.[1];
  if (!value || !date) return 0;
  const end = Date.parse(value);
  const now = Date.now();
  if (!(end > now && end <= now + 31 * 86_400_000)) return 0;
  return new Date(date).toISOString().slice(0, 10) === date ? end : 0;
}

const STAGING = ["staging", "staging-real"];

function refuse(): false {
  console.warn("mail skipped: recipient not allowed");
  return false;
}

/** The end of the period in which this address may receive this kind, or 0. Reads settings only. */
function listedUntil(to: string, kind: MailKind, environment: string | undefined): number {
  if (!["staging", "staging-real", "local", "development", "test"].includes(environment?.trim().toLowerCase() ?? "")) return 0;
  const until = mailDeadline(process.env.MAIL_ALLOWED_UNTIL);
  if (!until || !permittedKinds.some(allowed => kind === allowed)) return 0;
  const recipient = mailbox(to);
  const list = process.env.MAIL_ALLOWED_RECIPIENTS?.split(",").map(mailbox);
  return recipient && list && !list.includes(null) && list.includes(recipient) ? until : 0;
}

/** Settings only: spends nothing and is never the final check. */
export function mailRecipientListed(to: string, kind: MailKind): boolean {
  const environment = process.env.CONDOLA_ENV;
  return environment === "production" || listedUntil(to, kind, environment) > 0;
}

/** A deployed test environment will not send this. Read from settings alone, so it says nothing about whether an account exists. */
export function testMailWithheld(to: string, kind: MailKind): boolean {
  return STAGING.includes(process.env.CONDOLA_ENV?.trim().toLowerCase() ?? "") && !mailRecipientListed(to, kind);
}

/** Only the explicit production Worker sends without a list and a daily limit. */
export function mailLimited(): boolean {
  return process.env.CONDOLA_ENV !== "production";
}

/** "limit": today's slots are used up. "over": more Emails at once than a whole day allows. "failed": the counter could
 * not answer. None of them sends anything. */
export type MailRefusal = "recipient" | "limit" | "over" | "failed";
/** Slots taken before the Emails are written, one address each. `due`: slots of written Emails that no provider has yet.
 * Whoever takes a hold ends with releaseMail, unless the send follows at once. */
export type MailHold = { day: string; addresses: string[]; due: number; closed?: true };
const today = () => formatTaipeiDate(new Date(Date.now()));

/** Every address and every slot, or nothing. */
async function takeSlots(addresses: string[], kind: MailKind): Promise<"ok" | MailRefusal> {
  const environment = process.env.CONDOLA_ENV;
  if (environment === "production" || !addresses.length) return "ok";
  const ends = addresses.map(to => listedUntil(to, kind, environment));
  if (ends.some(until => !until)) { refuse(); return "recipient"; }
  try {
    const { takeMailSlots } = await import("./mail-limit");
    const taken = await takeMailSlots(Math.min(...ends), addresses.length);
    if (taken === "ok") return "ok";
    refuse();
    return taken === "full" ? "limit" : taken;
  } catch { refuse(); return "failed"; }
}

/** The addresses that `hold` does not cover today. Each held slot covers one Email. */
function uncovered(addresses: string[], hold: MailHold | undefined): string[] {
  const left = hold && !hold.closed && hold.day === today() ? [...hold.addresses] : [];
  return addresses.filter(to => {
    const at = left.indexOf(mailbox(to) ?? "");
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/** Take one slot for each address before anything is created: all or none. Adds only what `prior` does not cover. */
export async function holdMail(addresses: string[], kind: MailKind, prior?: MailHold): Promise<MailHold | MailRefusal> {
  const missing = uncovered(addresses, prior);
  const taken = await takeSlots(missing, kind);
  if (taken !== "ok") return taken;
  const day = today(), added = missing.flatMap(to => mailbox(to) ?? []);
  if (!prior || prior.closed || prior.day !== day) return { day, addresses: added, due: 0 };
  prior.addresses.push(...added);
  return prior;
}

/** Give back every slot whose Email never reached a provider. Never throws: a slot that cannot be given back stays spent. */
export async function releaseMail(...holds: (MailHold | undefined)[]): Promise<void> {
  for (const hold of holds) {
    if (!hold || hold.closed) continue;
    hold.closed = true; // A send that is still waiting has no slot any more.
    const count = hold.addresses.length + hold.due;
    if (!count) continue;
    try { await (await import("./mail-limit")).returnMailSlots(hold.day, count); }
    catch { console.warn("mail slots not returned"); }
  }
}

/** The Auth provider mails on request: its slot is spent when the request leaves. */
export function spendHeldAddress(to: string, hold: MailHold | undefined): boolean {
  if (!hold || uncovered([to], hold).length) return false;
  hold.addresses.splice(hold.addresses.indexOf(mailbox(to)!), 1);
  return true;
}

// Messages that have a slot. Each counts for one send.
const reserved = new WeakMap<MailMessage, MailHold>();
/** Pay for this message with a held slot, if there is one for its address. */
export function spendHeldSlot(message: MailMessage, hold: MailHold | undefined): boolean {
  if (reserved.has(message)) return true;
  if (!hold || !spendHeldAddress(message.to, hold)) return false;
  hold.due++;
  reserved.set(message, hold);
  return true;
}

/** One send to several people: every address and every slot, or nothing, before the first Email leaves. */
export async function reserveMailRecipients(messages: MailMessage[], kind: MailKind, hold?: MailHold): Promise<"ok" | MailRefusal> {
  if (!mailLimited()) return "ok";
  const missing = messages.filter(message => !spendHeldSlot(message, hold));
  const taken = await holdMail(missing.map(message => message.to), kind, hold);
  if (typeof taken === "string") return taken;
  for (const message of missing) spendHeldSlot(message, taken);
  return "ok";
}

/** Final, consuming check. Only the explicit production Worker is exempt. Covers app mail and GoTrue. */
export async function mailRecipientAllowed(to: string, kind: MailKind, configured = true): Promise<boolean> {
  const environment = process.env.CONDOLA_ENV;
  if (environment === "production") return true;
  const until = listedUntil(to, kind, environment);
  if (!until || !configured) return refuse();
  try {
    const { reserveMailSlot } = await import("./mail-limit");
    return await reserveMailSlot(until) || refuse();
  } catch {
    // No fallback on counter errors, including an uncertain commit. Never log exception details.
    return refuse();
  }
}

export type EmailAddress = string | { email: string; name?: string };

export type EmailSender = {
  send(message: {
    to: string;
    from: EmailAddress;
    subject: string;
    html?: string;
    text?: string;
    replyTo?: string;
  }): Promise<{ messageId?: string; error?: unknown; rejected?: boolean; ok?: boolean }>;
};

/** `undefined` uses the Worker binding. Tests pass a fake or null. */
let bindingOverride: EmailSender | null | undefined;

export function useEmailBinding(binding: EmailSender | null | undefined) {
  bindingOverride = binding;
}

export function mailProviderName(env: NodeJS.ProcessEnv = process.env): MailProvider {
  const name = env.MAIL_PROVIDER?.trim().toLowerCase();
  if (name === "brevo" || name === "resend") return name;
  return "cloudflare";
}

export function replyToAddress(contactEmail: string | null | undefined) {
  const email = (contactEmail ?? "").trim();
  return email || SERVICE_EMAIL;
}

async function resolveEmailBinding(): Promise<EmailSender | null> {
  if (bindingOverride !== undefined) return bindingOverride;
  try {
    const mod = (await import("@opennextjs/cloudflare")) as {
      getCloudflareContext: (options?: { async?: boolean }) => Promise<{ env: { EMAIL?: EmailSender } }>;
    };
    const ctx = await mod.getCloudflareContext({ async: true });
    const email = ctx.env.EMAIL;
    if (email && typeof email.send === "function") return email;
  } catch {
    // Previews and `next dev` have no send_email binding.
  }
  return null;
}

type Transport =
  | { ok: false; reason: string }
  | { ok: true; provider: "cloudflare"; binding: EmailSender }
  | { ok: true; provider: "brevo" | "resend"; apiKey: string };

async function resolveTransport(): Promise<Transport> {
  const provider = mailProviderName();
  if (provider === "cloudflare") {
    const binding = await resolveEmailBinding();
    return binding ? { ok: true, provider, binding } : { ok: false, reason: "EMAIL binding missing" };
  }
  const key = provider === "brevo" ? "BREVO_API_KEY" : "RESEND_API_KEY";
  const apiKey = provider === "brevo" ? process.env.BREVO_API_KEY : process.env.RESEND_API_KEY;
  return apiKey ? { ok: true, provider, apiKey } : { ok: false, reason: key + " missing" };
}

export async function mailReady(): Promise<{ ok: true; provider: MailProvider } | { ok: false; reason: string }> {
  const transport = await resolveTransport();
  return transport.ok ? { ok: true, provider: transport.provider } : transport;
}

async function sendCloudflare(message: MailMessage, binding: EmailSender): Promise<MailResult> {
  try {
    const result = await binding.send({
      to: message.to,
      from: CLOUDFLARE_FROM,
      subject: message.subject,
      html: message.html,
      text: message.text,
      replyTo: message.replyTo,
    });
    if (result && (result.error != null || result.rejected === true || result.ok === false)) {
      console.warn("mail skipped: EMAIL binding rejected");
      return { ok: false, skipped: true, reason: "cloudflare rejected", outcome: "rejected" };
    }
    const messageId = result?.messageId || "";
    if (!messageId) {
      console.warn("mail skipped: EMAIL binding returned no messageId");
      return { ok: false, skipped: true, reason: "no messageId", outcome: "rejected" };
    }
    console.info("mail sent");
    return { ok: true, messageId, provider: "cloudflare" };
  } catch {
    console.error("mail send failed");
    return { ok: false, skipped: true, reason: "send failed", outcome: "unknown" };
  }
}

async function sendBrevo(message: MailMessage, apiKey: string, fetchImpl: typeof fetch): Promise<MailResult> {
  try {
    // HTTPS transactional API. It delivers through the same Brevo relay
    // (smtp-relay.brevo.com) Supabase already uses. Workers have no raw SMTP socket.
    const response = await fetchImpl("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": apiKey, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        sender: { name: BREVO_FROM_NAME, email: BREVO_FROM_EMAIL },
        to: [{ email: message.to }],
        replyTo: message.replyTo ? { email: message.replyTo } : undefined,
        subject: message.subject,
        htmlContent: message.html,
        textContent: message.text,
      }),
    });
    const body = (await response.json().catch(() => ({}))) as { messageId?: string };
    if (!response.ok || !body.messageId) {
      console.warn("mail skipped: Brevo rejected the message");
      return { ok: false, skipped: true, reason: "brevo rejected", outcome: "rejected" };
    }
    console.info("mail sent");
    return { ok: true, messageId: body.messageId, provider: "brevo" };
  } catch {
    console.error("mail send failed");
    return { ok: false, skipped: true, reason: "send failed", outcome: "unknown" };
  }
}

async function sendResend(message: MailMessage, apiKey: string, fetchImpl: typeof fetch): Promise<MailResult> {
  try {
    const response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: MAIL_FROM,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        reply_to: message.replyTo,
      }),
    });
    const body = (await response.json().catch(() => ({}))) as { id?: string };
    if (!response.ok || !body.id) {
      console.warn("mail skipped: Resend rejected the message");
      return { ok: false, skipped: true, reason: "resend rejected", outcome: "rejected" };
    }
    console.info("mail sent");
    return { ok: true, messageId: body.id, provider: "resend" };
  } catch {
    console.error("mail send failed");
    return { ok: false, skipped: true, reason: "send failed", outcome: "unknown" };
  }
}

export async function sendMail(message: MailMessage, kind: MailKind, fetchImpl: typeof fetch = fetch): Promise<MailResult> {
  // Pin the recipient across binding resolution and the independent counter write.
  const checked = { ...message };
  const held = reserved.get(message);
  reserved.delete(message);
  const transport = await resolveTransport();
  if (!(held ? mailRecipientListed(checked.to, kind) : await mailRecipientAllowed(checked.to, kind, transport.ok))) {
    return { ok: false, skipped: true, reason: MAIL_RECIPIENT_REFUSED, outcome: "rejected" };
  }
  if (!transport.ok) {
    console.warn("mail skipped: " + transport.reason);
    return { ok: false, skipped: true, reason: transport.reason };
  }
  if (held) {
    if (held.closed) { refuse(); return { ok: false, skipped: true, reason: MAIL_RECIPIENT_REFUSED, outcome: "rejected" }; }
    held.due--; // From here the provider has it: spent, whatever it answers.
  }
  // Staging mail reaches real inboxes, so its subject says that it is a test.
  if (STAGING.includes(process.env.CONDOLA_ENV?.trim().toLowerCase() ?? "")) checked.subject = "[測試] " + checked.subject;
  if (transport.provider === "cloudflare") return sendCloudflare(checked, transport.binding);
  if (transport.provider === "brevo") return sendBrevo(checked, transport.apiKey, fetchImpl);
  return sendResend(checked, transport.apiKey, fetchImpl);
}
