import { brandV4PublicEnabled } from "../brand-v4";
import { emailCodeCopy as ec } from "./invite-email-code";
import { makeT, type Locale } from "../../i18n";
import { inviteAcceptCopy } from "../../i18n/lanes/brand-v3-invite-accept";
import { brandV4InviteCopy } from "../../i18n/lanes/brand-v4-invite";
import { joinEmailCopy, staffStop } from "../../i18n/lanes/join-email-code";
import { lineTenantCopy } from "../../i18n/line-tenant";
import { SHOWN_TERMS_FIELD } from "../../lib/shown-terms";
import type { JoinView } from "./invite-join";
import { phoneAlias } from "./phone-return";
const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const logoV4 = (locale: Locale) => {
 const [name, width] = locale === "zh-TW" ? ["zh", 89] : ["en", 112]; // The logo of the sign-in page (BrandImage), 28 px high.
 return `<img src="/brand/v2/logo/lockup_${name}_color.svg" alt="${escape(inviteAcceptCopy(locale).brand)}" width="${width}" height="28">`;
};
/** Brand 4.0, for an invitation of a company with that switch: the frame of InviteFrameV4 (components/v4/invite.tsx) as text. Looks only: fields, ids,
 * ticks and sentences are the ones below, and the page's script finds them by id. `title` is for the eye only while the card has no heading of its own
 * (line-join.css). This page allows no style attribute, so the 4.0 values come from tokens.css through the class b4. */
function frameV4(locale: Locale, parts: { id?: string; testId?: string; title?: string; card: string }) {
 return `<link rel="stylesheet" href="/brand/v4/tokens.css"><link rel="stylesheet" href="/brand/v4/components.css"><link rel="stylesheet" href="/brand/v4/line-join.css"><div${parts.id ? ` id="${parts.id}"` : ""} class="b4 b4-line"${parts.testId ? ` data-testid="${parts.testId}"` : ""}><div class="b4-region"><div class="b4-gate"><div><p class="wm">${logoV4(locale)}</p>${parts.title ? `<h1 class="b4-h1 b4-line-title">${escape(parts.title)}</h1>` : ""}${parts.card}</div></div></div></div>`;
}
const factsV4 = (name: string, value: string) => `<dl class="b4-facts"><div><dt>${escape(name)}</dt><dd>${escape(value)}</dd></div></dl>`;
/** The box for the LINE account. In 4.0 its words stand beside it in one column. */
const lineConsent = (text: string, v4?: boolean) => v4 ? `<label class="b4-ck"><input type="checkbox" name="consent" required><span>${escape(text)}</span></label>`
 : `<label><input type="checkbox" name="consent" required>${escape(text)}</label>`;
/** With the checksums of the texts behind its links, and the sentences for when nothing was saved: the page puts one in. */
function portalConsentCheckbox(locale: Locale, shown = "") {
 const t = makeT(locale);
 const sentences = (["both", "terms", "privacy", "unknown"] as const).map(change => ` data-${change}="${escape(t(`i_terms_changed_${change}`))}"`).join("");
 return (v4?: boolean) => `<input type="hidden" name="${SHOWN_TERMS_FIELD}" value="${escape(shown)}"><label${v4 ? ' class="b4-ck"' : ""}><input type="checkbox" name="portalConsent" required><span>${escape(t("i_portal_consent_lead"))}<a href="/terms" target="_blank" rel="noopener noreferrer">${escape(t("i_portal_consent_terms"))}</a>${escape(t("i_portal_consent_and"))}<a href="/privacy" target="_blank" rel="noopener noreferrer">${escape(t("i_portal_consent_privacy"))}</a></span></label><p id="line-terms-changed" class="${v4 ? "b4-err" : "plt59-error"}" role="alert"${sentences} hidden></p>`;
}
const priClass = (v4?: boolean) => v4 ? "b4-btn pri wide" : "inv-v3-btn pri";
const noteClass = (v4?: boolean) => v4 ? ' class="b4-note"' : "";
/** The line under a last step. PLT-76-AC11: with a LINE account linked to another login, only that sentence and the way to Email stay. */
function lastStepStatus(config: { flow?: string | null; persona?: string; brandV4?: true }, locale: Locale) {
 const role = config.persona === "owner" ? "owner" : "tenant";
 const line = lineTenantCopy(locale), email = phoneAlias.test(config.flow ?? "")
  ? `<a id="line-email-way" class="${priClass(config.brandV4)}" href="/accept/${config.flow}?mode=create" hidden>${escape(inviteAcceptCopy(locale).email)}</a>` : "";
 return `<p id="line-status"${noteClass(config.brandV4)} role="status" data-contact-company="${escape(line.contactCompany)}" data-cannot-join="${escape(joinEmailCopy(locale).cannotJoin)}" data-staff-account="${escape(staffStop(locale, role, false, "{company}"))}" data-staff-line="${escape(staffStop(locale, role, false, "{company}", "staffLine"))}" data-staff-linked="${escape(staffStop(locale, role, true, "", "staffLine"))}" data-unavailable="${escape(line.unavailable)}" data-linked="${escape(line.linked)}" data-by-email="${escape(line.byEmail)}" data-email-way="${escape(inviteAcceptCopy(locale).email)}" data-wait="${escape(makeT(locale)("i_portal_invite_locked"))}" hidden>${escape(line.unavailable)}</p>${email}`;
}
/** 身分: the role and where, a tenant's room or an owner's properties. */
function joinIdentityText(config: JoinView & { persona?: string }, c: ReturnType<typeof inviteAcceptCopy>, sep: string = c.roleSep) {
 const places = [config.joinIdentity ?? []].flat();
 return (config.persona === "owner" ? c.owner : c.tenant) + (places.length ? sep + places.join(c.placeSep) : "");
}
/** R38-LINE-NEW: only the server-verified AC0 / AC8 branch may render this card. */
export function inviteJoinPanel(config: JoinView & { persona?: string; verified?: boolean; company?: string; flow?: string | null }, locale: Locale): string | null {
 if (config.lineJoin && config.joinDead) {
  const c = inviteAcceptCopy(locale), t = makeT(locale);
  // A dead invitation names no company, so it follows the site-wide switch, as /accept/[token] does.
  if (config.brandV4 || brandV4PublicEnabled()) return frameV4(locale, { id: "plt59-join-panel", testId: "plt59-line-dead", card: `<h1 class="b4-h1">${escape(c.deadTitle)}</h1><p>${escape(t("i_portal_invite_invalid"))}</p>` });
  return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div id="plt59-join-panel" class="inv-v3 plt59-join" data-testid="plt59-line-dead"><header class="inv-v3-bar"><strong>${escape(c.brand)}</strong></header><div class="inv-v3-top"><h1>${escape(c.deadTitle)}</h1></div><main class="inv-v3-pad"><section class="inv-v3-card inv-v3-stack"><p>${escape(t("i_portal_invite_invalid"))}</p></section></main></div>`;
 }
 if (config.lineJoin && config.joinContactCompany) {
  const line = lineTenantCopy(locale);
  // PLT-76-AC13: the way on is the other one, by Email. Inside LINE without the invitation's address, the sentence alone says it.
  if (config.joinStaffLine) {
   const stop = `<p id="line-status" role="status">${escape(staffStop(locale, config.persona === "owner" ? "owner" : "tenant", true, "", "staffLine"))}</p>${phoneAlias.test(config.flow ?? "")
    ? `<a id="line-email-way" class="${priClass(config.brandV4)}" href="/accept/${config.flow}?mode=create">${escape(inviteAcceptCopy(locale).email)}</a>` : ""}`;
   return config.brandV4 ? frameV4(locale, { card: `<section class="b4-line-card">${stop}</section>` }) : stop;
  }
  const ask = `<p id="line-status"${config.brandV4 ? ' class="b4-h1"' : ""} role="status">${escape(line.contactCompany.replace("{company}", config.company ?? ""))}</p>`;
  return config.brandV4 ? frameV4(locale, { card: `<section class="b4-line-card">${ask}</section>` }) : ask;
 }
 if (config.lineJoin && config.joinExpired) return emailJoinPanel(config, locale);
 if (!config.verified) {
  if (!config.lineJoin) return null;
  const c = inviteAcceptCopy(locale), line = lineTenantCopy(locale), title = c.title.replace("{company}",config.company ?? "");
  const status = `<p id="line-status"${noteClass(config.brandV4)} role="status" data-contact-company="${escape(line.contactCompany)}" data-unavailable="${escape(line.unavailable)}" data-wait="${escape(makeT(locale)("i_portal_invite_locked"))}" hidden>${escape(line.unavailable)}</p>`;
  // The status line sits beside the title: whatever hides the title for it does so in both looks.
  if (config.brandV4) return frameV4(locale, { card: `<section class="b4-line-card"><h1 class="b4-h1">${escape(title)}</h1>${status}</section>` });
  return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div class="inv-v3 plt59-join"><div class="inv-v3-top"><h1>${escape(title)}</h1></div>${status}</div>`;
 }
 if (config.lineJoin && config.emailCode) return emailJoinPanel(config, locale);
 if (config.joinWithoutCredentials !== true) return null;
 const c = inviteAcceptCopy(locale), line = lineTenantCopy(locale);
 const company = config.company ?? "";
 const replace = (value: string) => escape(value.replace("{company}", company));
 const identity = joinIdentityText(config, c);
 // PLT-76-AC11: no further card while the page finishes the join. The last step stays ready behind it if that fails.
 const finishing = config.joinTicked ? '<div id="line-finishing" aria-busy="true"><span class="line-entry-skeleton" aria-hidden="true"></span><span class="line-entry-skeleton short" aria-hidden="true"></span></div>' : "";
 if (config.brandV4) return frameV4(locale, { testId: "plt59-line-new", title: c.title.replace("{company}", company),
  card: `<section class="b4-line-card">${finishing}<form id="line-confirm" class="b4-form" method="post" action="/api/line/invites/accept"${config.joinTicked ? " hidden" : ""}><h2 class="b4-h1 b4-line-lead">${escape(c.lastStep)}</h2><p>${replace(c.lead)}${locale === "en" ? "." : "。"}</p>${factsV4(c.identity, joinIdentityText(config, c, brandV4InviteCopy(locale).roleSep))}<p class="b4-m b4-t">${escape(c.lineJoinNote)}</p>${lineConsent(line.consent, true)}${portalConsentCheckbox(locale, config.shownTerms)(true)}<p id="line-consent-missing" class="b4-err" role="alert" hidden>${escape(c.agreeMissing)}</p><button id="line-submit" class="${priClass(true)}" type="submit" disabled>${escape(c.agree)}</button></form>${lastStepStatus(config, locale)}</section>` });
 return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div class="inv-v3 plt59-join" data-testid="plt59-line-new"><header class="inv-v3-bar"><strong>${escape(c.brand)}</strong><span>${replace(c.context)}</span></header><div class="inv-v3-top"><h1>${replace(c.title)}</h1></div><main class="inv-v3-pad"><section class="inv-v3-card">${finishing}<form id="line-confirm" class="inv-v3-stack" method="post" action="/api/line/invites/accept"${config.joinTicked ? " hidden" : ""}><h2 class="inv-v3-lead">${escape(c.lastStep)}</h2><p class="plt59-note">${replace(c.lead)}${locale === "en" ? "." : "。"}</p><p class="inv-v3-kv"><span>${escape(c.identity)}</span><b>${escape(identity)}</b></p><p class="plt59-note">${escape(c.lineJoinNote)}</p>${lineConsent(line.consent)}${portalConsentCheckbox(locale, config.shownTerms)()}<p id="line-consent-missing" class="plt59-error" role="alert" hidden>${escape(c.agreeMissing)}</p><button id="line-submit" class="inv-v3-btn pri" type="submit" disabled>${escape(c.agree)}</button></form>${lastStepStatus(config, locale)}</section></main></div>`;
}

/** Approved frames 1–6. Only masked destination leaves the server. */
function emailJoinPanel(config: JoinView & { persona?: string; company?: string; flow?: string | null }, locale: Locale) {
 const v4 = config.brandV4, css = v4 ? { lead: "b4-h1 b4-line-lead", stack: "b4-form", acts: "b4-line-acts", err: "b4-err", text: "b4-lk" } : { lead: "inv-v3-lead", stack: "inv-v3-stack", acts: "inv-v3-stack", err: "plt59-error", text: "inv-v3-btn plt59-text" };
 const small = v4 ? ' class="b4-help"' : "", field = v4 ? ' class="b4-f"' : "", input = v4 ? 'class="b4-inp" ' : "";
 const c = inviteAcceptCopy(locale), line = lineTenantCopy(locale), company = config.company ?? "";
 const replace = (value: string) => escape(value.replace("{company}", company));
 const v = config.emailCode, state = v?.state ?? "send", sending = state === "send";
 const locked = state === "code_locked" || state === "send_locked";
 const resendSeconds = Math.max(0, Math.ceil(((v?.resendAt ?? 0) - Date.now()) / 1000));
 const identity = v4 ? factsV4(c.identity, joinIdentityText(config, c, brandV4InviteCopy(locale).roleSep)) : `<p class="inv-v3-kv"><span>${escape(c.identity)}</span><b>${escape(joinIdentityText(config, c))}</b></p>`;
 const button = (id: string, text: string, disabled = false, primary = true) => `<button id="${id}" class="${primary ? priClass(v4) : css.text}" type="button"${disabled ? " disabled" : ""}>${escape(text)}</button>`;
 const resend = button("plt59-send", resendSeconds ? `重新寄送（${resendSeconds} 秒後）` : ec.resend, state === "send_locked" || v?.resendBlocked === true || resendSeconds > 0, locked);
 let card: string;
 if (config.joinExpired) card = `<h2 class="${css.lead}">${ec.expiredTitle}</h2><p>為了保護你的帳號，這次操作已失效，尚未加入${escape(company)}。</p>${button("plt59-restart",ec.restart)}`;
 else if (sending) card = `<h2 class="${css.lead}">${ec.sendTitle}</h2><p>為了確認是你本人，會寄 6 位數驗證碼到這個帳號的 Email：${escape(v!.maskedEmail)}。</p>${identity}<div id="plt59-send-actions" class="${css.acts}">${button("plt59-send",ec.send)}${button("plt59-not-mine",ec.notMine,false,false)}</div><p id="plt59-correct-email"${noteClass(v4)} hidden>請聯絡${escape(company)}更正邀請的 Email。</p>`;
 else card = `<h2 class="${css.lead}">${ec.codeTitle}</h2><p>驗證碼已寄到 ${escape(v!.maskedEmail)}，10 分鐘內有效。</p>${identity}`
  + (locked ? `<p class="${v4 ? "b4-note danger" : css.err}">${ec[state]}</p>${resend}`
   : `<form id="line-confirm" class="${css.stack}"><label${field}>${ec.codeLabel}<input ${input}name="emailCode" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>`
    + (v!.requiresTotp ? `<label${field}>${ec.totpLabel}<input ${input}name="secondFactor" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label><p${small}>${ec.totpHelp}</p>` : "")
    + `<p id="plt59-code-error" class="${css.err}" role="alert"${state === "code" ? " hidden" : ""}>${state === "code_wrong" || state === "code_expired" ? ec[state] : ""}</p><p${small}>${ec.spam}</p>${resend}${lineConsent(line.consent, v4)}${portalConsentCheckbox(locale, config.shownTerms)(v4)}<button id="line-submit" class="${priClass(v4)}" type="submit" disabled>${ec.confirm}</button></form>`);
 const testId = `plt59-line-${config.joinExpired ? "expired" : v!.requiresTotp && state === "code" ? "2fa" : state}`;
 if (v4) return frameV4(locale, { id: "plt59-join-panel", testId, title: c.title.replace("{company}", company), card: `<section class="b4-line-card">${card}${lastStepStatus(config, locale)}</section>` });
 return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div id="plt59-join-panel" class="inv-v3 plt59-join" data-testid="${testId}"><header class="inv-v3-bar"><strong>${escape(c.brand)}</strong><span>${replace(c.context)}</span></header><div class="inv-v3-top"><h1>${replace(c.title)}</h1></div><main class="inv-v3-pad"><section class="inv-v3-card inv-v3-stack">${card}${lastStepStatus(config, locale)}</section></main></div>`;
}
