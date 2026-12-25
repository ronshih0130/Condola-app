import type { Locale } from "@/i18n";
import { joinEmailCopy } from "@/i18n/lanes/join-email-code";
import type { JoinAnswer, JoinError } from "@/lib/join-code";
import type { TermsRefusal } from "@/lib/shown-terms";
import { acceptInvite, joinTarget, type RequestMeta } from "./auth";
import { errorLogFields } from "./errors";
import { checkJoinCode, joinCodeCookie, joinCodeSlot, noteDelivery, openJoinCode, readJoinCode, reserveJoinCode, type HeldJoinCode, type JoinCodeView, type JoinInvitation } from "./join-code";
import { deliverJoinCode } from "./line/invite-email-code";
import { SERVICE_EMAIL, type MailMessage, type sendMail } from "./mail";
import { escapeHtml } from "./mail-copy";
import { passwordAcceptable } from "./password";
import { compareShownTerms } from "./shown-terms";

/**
 * PLT-81: joining by invitation with a new account, in two steps. "send" checks the form and mails a code; nothing is
 * saved but the code. "join" takes the code and makes everything at once. Free of Next's request APIs: the actions
 * keep the cookie (`hold`) and start the session.
 */
export type JoinRequest = { step: "send" | "resend" | "join"; token: string; email?: string; name?: string; password: string; confirm: string;
  consent: boolean; shown: string; code: string };
export type JoinContext = { meta: RequestMeta; sessionEmail: string; locale: Locale; held: HeldJoinCode | null; mail?: typeof sendMail };
type Accepted = Extract<Awaited<ReturnType<typeof acceptInvite>>, { ok: true } | { step: string }>;
/** `hold`: what the browser keeps from now on. Null: nothing. Absent: as it was. */
export type JoinOutcome = { answer: JoinAnswer | TermsRefusal; hold?: HeldJoinCode | null } | { closed: true } | { accepted: Accepted };

export function joinMail(to: string, code: string, company: string, locale: Locale): MailMessage {
  const copy = joinEmailCopy(locale), text = copy.mail.replace("{code}", code).replace("{company}", () => company);
  return { to, subject: copy.mailSubject, text, html: `<p>${escapeHtml(text)}</p>`, replyTo: SERVICE_EMAIL };
}

const form = (error: JoinError, more: Partial<JoinAnswer> = {}): JoinAnswer => ({ step: "form", error, ...more });
const card = (email: string, view: JoinCodeView, error?: JoinError): JoinAnswer => ({ step: "code", email, ...view, ...(error ? { error } : {}) });
const typed = (request: JoinRequest): JoinError | null =>
  request.password !== request.confirm ? "mismatch" : passwordAcceptable(request.password) ? null : "weak";
const JOIN_ERRORS: Partial<Record<string, JoinError>> = { timeout: "timeout", bound: "bound", failed: "failed", account: "account", required: "required",
  "errors.seatLimit": "seat" };

export async function joinByCode(request: JoinRequest, context: JoinContext): Promise<JoinOutcome> {
  const { held } = context;
  if (request.step === "send") {
    if (!request.consent) return { answer: form("consent") };
    const wrong = typed(request);
    if (wrong) return { answer: form(wrong) };
    if (request.name !== undefined && !request.name.trim()) return { answer: form("required") };
  } else {
    if (!held) return { answer: form("expired"), hold: null };
    // The boxes were ticked for the texts of then. After a release they are asked for again. This comes before the code: it
    // costs no try, and the browser keeps its code for the new tick.
    const refused = await compareShownTerms(held.shown);
    if (refused === "unknown") return { answer: form("expired"), hold: null };
    if (refused) return { answer: refused };
  }
  const target = await joinTarget(request.token, held && request.step !== "send" ? held.email : request.email ?? "", context.sessionEmail, context.meta);
  if (!target) return { closed: true };
  if (!target.ok) return target.error === "closed" ? { closed: true } : { answer: form(target.error) };
  const { invitation, email } = target;
  // Staff have entered another address meanwhile: the page shows that one.
  if (request.step !== "send" && email !== held!.email) return { answer: form("expired"), hold: null };
  return request.step === "join" ? join(request, context, held!, invitation) : send(request, context, target);
}

async function send(request: JoinRequest, { held, locale, mail }: JoinContext, { invitation, email, firm }: { invitation: JoinInvitation; email: string; firm: string }): Promise<JoinOutcome> {
  const again = request.step === "resend";
  const hold = (id: string): HeldJoinCode => again ? { ...held!, id } : { id, email, shown: request.shown, agreedAt: Date.now(), token: request.token,
    ...(request.name === undefined ? {} : { name: request.name.trim() }) };
  const mine = held && held.email === email ? held : null;
  // Ticked again after a text changed: the code that is in the mailbox already goes on, without another mail.
  if (!again && mine && mine.shown !== request.shown) {
    const view = await readJoinCode(mine, invitation);
    if (view.state === "code") return { answer: card(email, view), hold: hold(mine.id) };
  }
  let reserved: Awaited<ReturnType<typeof reserveJoinCode>>;
  try {
    reserved = await reserveJoinCode(invitation, email);
  } catch (error) {
    console.error("join code not made", errorLogFields(error));
    return { answer: again ? card(email, await readJoinCode(mine!, invitation), "mail") : form("mail") };
  }
  if ("closed" in reserved) return { closed: true };
  if (!("id" in reserved)) {
    // The code that this browser asked for is still good: its card, without another mail.
    const view = mine && await readJoinCode(mine, invitation);
    if (again) return { answer: card(email, view!, "blocked" in reserved ? reserved.blocked : undefined) };
    if (view?.state === "code") return { answer: card(email, view), hold: hold(mine!.id) };
    return { answer: "blocked" in reserved ? form(reserved.blocked) : form("wait", { wait: reserved.wait }) };
  }
  const delivery = await deliverJoinCode(joinMail(email, reserved.code, firm, locale), mail);
  await noteDelivery(reserved.id, delivery);
  if (delivery === "failed") return { answer: form("mail"), hold: null };
  const next = hold(reserved.id);
  return { answer: card(email, await readJoinCode(next, invitation)), hold: next };
}

async function join(request: JoinRequest, { meta, sessionEmail }: JoinContext, held: HeldJoinCode, invitation: JoinInvitation): Promise<JoinOutcome> {
  const { email } = held;
  const again = async (error?: JoinError, state?: "code_wrong"): Promise<JoinOutcome> => {
    const view = await readJoinCode(held, invitation);
    return { answer: card(email, state && view.state === "code" ? { ...view, state } : view, error) };
  };
  const wrong = typed(request);
  if (wrong) return again(wrong);
  const checked = await checkJoinCode(held, invitation, request.code);
  if (checked !== "ok") return again(undefined, checked === "code_wrong" ? checked : undefined);
  const result = await acceptInvite(request.token, held.name ?? "", request.password, request.confirm, meta, email, sessionEmail, true, false,
    { id: held.id, email, code: request.code, agreedAt: new Date(held.agreedAt) });
  if (result.ok || "step" in result) return { accepted: result };
  if (result.error === "exists" || result.error === "line" || result.error === "company" || result.error === "staff_account" || result.error === "portal_account") return { answer: { step: result.error, email } };
  if (result.error === "code_expired") return again();
  const error = JOIN_ERRORS[result.error];
  return error ? again(error) : { closed: true };
}

/** For the invitation page, from its cookies. */
export async function heldJoinOn(jar: { get(name: string): { value: string } | undefined }, token: string, email: string, sessionEmail: string, ip: string | null) {
  const slot = joinCodeSlot(token), value = jar.get(joinCodeCookie(slot))?.value;
  return value ? heldJoinAnswer(openJoinCode(slot, value, token), email, sessionEmail, { ua: null, ip }) : null;
}

/** For a page that is loaded again: the card of the code this browser asked for, or null. No mail goes out. */
export async function heldJoinAnswer(held: HeldJoinCode | null, email: string, sessionEmail: string, meta: RequestMeta): Promise<JoinAnswer | null> {
  if (!held || (email && email.trim().toLowerCase() !== held.email) || await compareShownTerms(held.shown)) return null;
  const target = await joinTarget(held.token, held.email, sessionEmail, meta);
  if (!target?.ok || target.email !== held.email) return null;
  return card(held.email, await readJoinCode(held, target.invitation));
}
