import { renewalV3Copy } from "../../../../i18n/lanes/brand-v3-renewal";
import { esignCopy, esignText } from "../../../../i18n/lanes/brand-v3-esign";
import { makeT, type Locale } from "../../../../i18n";
import type { CalendarMode } from "../../../../server/types";
import type { SigningFailureReason } from "../../../../server/esign/failure-v3";
import { paperSignedDay, paperTime } from "../../paper-contract/dates";
import type { EsignFlowV3 } from "../../../../server/esign/v3";
import type { OrgRole } from "../../../../server/types";

export type SigningView = Awaited<ReturnType<EsignFlowV3["view"]>>;
export type OnlineSigning = Extract<SigningView, { mode: "online" }>;
// The create wizard also renders these fields before a lease exists.
export type SendForm = Omit<Awaited<ReturnType<EsignFlowV3["sendForm"]>>, "preparedTerms"> & { preparedTerms?: string };
export type SigningLog = Awaited<ReturnType<EsignFlowV3["log"]>>;
import type { SigningResult } from "../../../../server/esign/failure-v3";
export type { SigningResult } from "../../../../server/esign/failure-v3";
export type SigningAction = (form: FormData) => Promise<SigningResult | Awaited<ReturnType<typeof import("../../../../server/esign/actions-v3").actionEsignSend3>>>;
export const staffSigningRole = (role: OrgRole | null) => role === "admin" || role === "manager";
/**
 * MGT-158-AC26: an imported lease's 簽約 card reads 「既有租約（匯入）」 with no 送出簽署. An online signing already open,
 * halted or completed on that lease (sent before B-126) keeps its own status card; none, voided or expired never offer a send.
 */
export const importedSigningShown = (view?: SigningView) => !view || view.mode === "none" || view.state === "voided" || view.state === "expired";
/** 匯入日 as the R25 frame shows it (11/24（二）): the org-local SQL day, never re-zoned. */
export function importedSigningDay(day: string, timezone: string, calendar: CalendarMode = "gregorian", locale: Locale = "zh-TW"): string {
  return paperSignedDay(day, { timezone, calendar, locale });
}
export const deadlineHelp = esignCopy().deadlineHelp;

/** MGT-158-AC22: exclusive end-of-day instant -> the date the sender actually picked (DST safe). */
export function pickedSigningDate(exclusive: string | null, timezone: string): string {
  if (!exclusive) return "";
  const at = new Date(Date.parse(exclusive) - 1);
  if (!Number.isFinite(at.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  return ["year", "month", "day"].map(key => parts.find(p => p.type === key)?.value).join("-");
}
export function signingTime(at: string | null, timezone: string, calendar: CalendarMode = "gregorian", locale: Locale = "zh-TW"): string {
  return at ? paperTime(at, { timezone, calendar, locale }) : "—";
}
export type Refusal = SigningFailureReason;
/** MGT-158-AC24 / TEN-60-AC5; all other failures use GS-02, never error text. */
export function refusalSentence(reason: string | undefined, name = "", company = "", seconds?: number, locale: Locale = "zh-TW"): string {
  const c = esignCopy(locale);
  switch (reason) {
    case "held": return c.held;
    case "stale": return renewalV3Copy(locale).stale;
    case "open": return c.openFailure;
    case "tenant": case "owner": return esignText(c.partyFailure, { role: reason === "tenant" ? c.tenant : c.owner });
    case "company": return name && company ? esignText(c.companyFailure, { name, company }) : c.saveFailure;
    case "deadline": return c.deadlineFailure;
    case "resend_too_soon": return seconds && seconds > 0 ? esignText(c.resendSoon, { n: Math.ceil(seconds) }) : c.saveFailure;
    case "join_closed": return makeT(locale)("i_join_invite_closed");
    case "join_email_tenant": return makeT(locale)("i_join_email_signing_tenant");
    case "join_email_owner": return makeT(locale)("i_join_email_signing_owner");
    case "resend_limit": return company ? esignText(c.resendLimit, { company }) : c.saveFailure;
    case "recipient": return c.recipientFailure;
    case "mail_limit": return c.mailLimitFailure;
    case "mail_signers": return c.mailSignersFailure;
    default: return c.saveFailure;
  }
}
/** The new-lease form: a refusal by the daily limit of test Emails saves no lease, and says so first. */
export function createRefusalSentence(reason: string | undefined, name = "", company = "", locale: Locale = "zh-TW"): string {
  const sentence = refusalSentence(reason, name, company, undefined, locale);
  return reason === "mail_limit" || reason === "mail_signers" ? esignCopy(locale).leaseNotCreated + (locale === "en" ? " " : "") + sentence : sentence;
}
export function sendRefusal(form: SendForm, pair: string, signer: string, date: string, view: SigningView): Refusal | null {
  if (view.mode === "online" && ["open", "halted"].includes(view.state)) return "open";
  if (!form.tenants.length) return "tenant";
  if (pair === "owner_tenant" && !form.owners.length) return "owner";
  if (pair === "company_tenant" && !form.companySigners.some(s => s.id === signer)) return "company";
  if (date > form.organization.maximum) return "deadline";
  return null;
}
export function signingLead(view: OnlineSigning, timezone: string, ownerSelf: boolean, calendar: CalendarMode = "gregorian", locale: Locale = "zh-TW"): string {
  const c = esignCopy(locale), picked = pickedSigningDate(view.signBy, timezone);
  const date = picked ? paperSignedDay(picked, { timezone, calendar, locale: "zh-TW" }) : "";
  if (view.state === "completed") return c.completedLead;
  if (view.state === "expired") return date ? esignText(c.expiredLead, { date }) : "";
  if (view.state === "halted") {
    const names = view.signers.filter(s => s.haltedBy).map(s => s.name).filter(Boolean).join("、");
    if (!names || !view.halted) return "";
    return esignText(view.halted === "objection" ? c.objectionLead : c.identityLead, { name: names });
  }
  if (view.selfSign && !ownerSelf) {
    const company = view.signers.find(s => s.role === "company")?.represents;
    return company ? esignText(c.selfLead, { company }) : "";
  }
  const pending = view.signers.filter(s => s.status !== "signed");
  const name = pending.map(s => s.name).join("、");
  return name && date ? esignText(pending.every(s => s.status === "pending_join") ? c.joinLead : c.waitingLead, { name, date }) : "";
}

/** MGT-158-AC4 / R14-SIGN-LOG: display only recognized device/browser families, never raw evidence. */
export function signingDeviceLabel(agent: string | null): string | null {
  if (!agent || agent.startsWith("session:")) return null;
  const device = /\biPhone\b/i.test(agent) ? "iPhone"
    : /\biPad\b/i.test(agent) ? "iPad"
    : /\bAndroid\b/i.test(agent) ? "Android"
    : /\b(?:Macintosh|Mac OS X|Mac)\b/i.test(agent) ? "Mac"
    : /\bWindows\b/i.test(agent) ? "Windows" : null;
  // Embedded browsers and Chromium derivatives also contain Safari/Chrome tokens.
  const browser = /\bLine\//i.test(agent) ? esignCopy().lineBrowser
    : /\b(?:Edg|Edge|EdgA|EdgiOS)\//i.test(agent) ? "Edge"
    : /\b(?:Firefox|FxiOS)\//i.test(agent) ? "Firefox"
    : /\b(?:Chrome|CriOS)\//i.test(agent) ? "Chrome"
    : /\bSafari\b/i.test(agent) ? "Safari" : null;
  return device && browser ? `${device}・${browser}` : null;
}

/** MGT-172 multipart: keep the browser-selected File across action refusal/reset.
 * No document means no signing fields at all, not a zero-byte PDF. */
export function writeWizardSigningFields(form: FormData, file: File | null, pair: string, companySigner: string, date: string, foreign: readonly string[]) {
  for (const key of ["pdf","pair","companySignerId","signBy","foreign"]) form.delete(key);
  if (!file) return;
  form.set("pdf",file);
  form.set("pair",pair);
  if (pair === "company_tenant" && companySigner) form.set("companySignerId",companySigner);
  form.set("signBy",date);
  for (const id of foreign) form.append("foreign",id);
}
