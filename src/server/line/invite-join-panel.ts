import { emailCodeCopy as ec } from "./invite-email-code";
import { makeT, type Locale } from "../../i18n";
import { inviteAcceptCopy } from "../../i18n/lanes/brand-v3-invite-accept";
import { joinEmailCopy, staffStop } from "../../i18n/lanes/join-email-code";
import { lineTenantCopy } from "../../i18n/line-tenant";
import { SHOWN_TERMS_FIELD } from "../../lib/shown-terms";
import type { JoinView } from "./invite-join";
import { phoneAlias } from "./phone-return";
const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** With the checksums of the texts behind its links, and the sentences for when nothing was saved: the page puts one in. */
function portalConsentCheckbox(locale: Locale, shown = "") {
 const t = makeT(locale);
 const sentences = (["both", "terms", "privacy", "unknown"] as const).map(change => ` data-${change}="${escape(t(`i_terms_changed_${change}`))}"`).join("");
 return `<input type="hidden" name="${SHOWN_TERMS_FIELD}" value="${escape(shown)}"><label><input type="checkbox" name="portalConsent" required><span>${escape(t("i_portal_consent_lead"))}<a href="/terms" target="_blank" rel="noopener noreferrer">${escape(t("i_portal_consent_terms"))}</a>${escape(t("i_portal_consent_and"))}<a href="/privacy" target="_blank" rel="noopener noreferrer">${escape(t("i_portal_consent_privacy"))}</a></span></label><p id="line-terms-changed" class="plt59-error" role="alert"${sentences} hidden></p>`;
}
/** The line under a last step. PLT-76-AC11: with a LINE account linked to another login, only that sentence and the way to Email stay. */
function lastStepStatus(config: { flow?: string | null; persona?: string }, locale: Locale) {
 const role = config.persona === "owner" ? "owner" : "tenant";
 const line = lineTenantCopy(locale), email = phoneAlias.test(config.flow ?? "")
  ? `<a id="line-email-way" class="inv-v3-btn pri" href="/accept/${config.flow}?mode=create" hidden>${escape(inviteAcceptCopy(locale).email)}</a>` : "";
 return `<p id="line-status" role="status" data-contact-company="${escape(line.contactCompany)}" data-cannot-join="${escape(joinEmailCopy(locale).cannotJoin)}" data-staff-account="${escape(staffStop(locale, role, false, "{company}"))}" data-staff-line="${escape(staffStop(locale, role, false, "{company}", "staffLine"))}" data-staff-linked="${escape(staffStop(locale, role, true, "", "staffLine"))}" data-unavailable="${escape(line.unavailable)}" data-linked="${escape(line.linked)}" data-by-email="${escape(line.byEmail)}" data-email-way="${escape(inviteAcceptCopy(locale).email)}" data-wait="${escape(makeT(locale)("i_portal_invite_locked"))}" hidden>${escape(line.unavailable)}</p>${email}`;
}
/** 身分: the role and where, a tenant's room or an owner's properties. */
function joinIdentityText(config: JoinView & { persona?: string }, c: ReturnType<typeof inviteAcceptCopy>) {
 const places = [config.joinIdentity ?? []].flat();
 return (config.persona === "owner" ? c.owner : c.tenant) + (places.length ? c.roleSep + places.join(c.placeSep) : "");
}
/** R38-LINE-NEW: only the server-verified AC0 / AC8 branch may render this card. */
export function inviteJoinPanel(config: JoinView & { persona?: string; verified?: boolean; company?: string; flow?: string | null }, locale: Locale): string | null {
 if (config.lineJoin && config.joinDead) {
  const c = inviteAcceptCopy(locale), t = makeT(locale);
  return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div id="plt59-join-panel" class="inv-v3 plt59-join" data-testid="plt59-line-dead"><header class="inv-v3-bar"><strong>${escape(c.brand)}</strong></header><div class="inv-v3-top"><h1>${escape(c.deadTitle)}</h1></div><main class="inv-v3-pad"><section class="inv-v3-card inv-v3-stack"><p>${escape(t("i_portal_invite_invalid"))}</p></section></main></div>`;
 }
 if (config.lineJoin && config.joinContactCompany) {
  const line = lineTenantCopy(locale);
  // PLT-76-AC13: the way on is the other one, by Email. Inside LINE without the invitation's address, the sentence alone says it.
  if (config.joinStaffLine) return `<p id="line-status" role="status">${escape(staffStop(locale, config.persona === "owner" ? "owner" : "tenant", true, "", "staffLine"))}</p>${phoneAlias.test(config.flow ?? "")
   ? `<a id="line-email-way" class="inv-v3-btn pri" href="/accept/${config.flow}?mode=create">${escape(inviteAcceptCopy(locale).email)}</a>` : ""}`;
  return `<p id="line-status" role="status">${escape(line.contactCompany.replace("{company}", config.company ?? ""))}</p>`;
 }
 if (config.lineJoin && config.joinExpired) return emailJoinPanel(config, locale);
 if (!config.verified) {
  if (!config.lineJoin) return null;
  const c = inviteAcceptCopy(locale), line = lineTenantCopy(locale);
  return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div class="inv-v3 plt59-join"><div class="inv-v3-top"><h1>${escape(c.title.replace("{company}",config.company ?? ""))}</h1></div><p id="line-status" role="status" data-contact-company="${escape(line.contactCompany)}" data-unavailable="${escape(line.unavailable)}" data-wait="${escape(makeT(locale)("i_portal_invite_locked"))}" hidden>${escape(line.unavailable)}</p></div>`;
 }
 if (config.lineJoin && config.emailCode) return emailJoinPanel(config, locale);
 if (config.joinWithoutCredentials !== true) return null;
 const c = inviteAcceptCopy(locale), line = lineTenantCopy(locale);
 const company = config.company ?? "";
 const replace = (value: string) => escape(value.replace("{company}", company));
 const identity = joinIdentityText(config, c);
 // PLT-76-AC11: no further card while the page finishes the join. The last step stays ready behind it if that fails.
 const finishing = config.joinTicked ? '<div id="line-finishing" aria-busy="true"><span class="line-entry-skeleton" aria-hidden="true"></span><span class="line-entry-skeleton short" aria-hidden="true"></span></div>' : "";
 return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div class="inv-v3 plt59-join" data-testid="plt59-line-new"><header class="inv-v3-bar"><strong>${escape(c.brand)}</strong><span>${replace(c.context)}</span></header><div class="inv-v3-top"><h1>${replace(c.title)}</h1></div><main class="inv-v3-pad"><section class="inv-v3-card">${finishing}<form id="line-confirm" class="inv-v3-stack" method="post" action="/api/line/invites/accept"${config.joinTicked ? " hidden" : ""}><h2 class="inv-v3-lead">${escape(c.lastStep)}</h2><p class="plt59-note">${replace(c.lead)}${locale === "en" ? "." : "。"}</p><p class="inv-v3-kv"><span>${escape(c.identity)}</span><b>${escape(identity)}</b></p><p class="plt59-note">${escape(c.lineJoinNote)}</p><label><input type="checkbox" name="consent" required>${escape(line.consent)}</label>${portalConsentCheckbox(locale, config.shownTerms)}<p id="line-consent-missing" class="plt59-error" role="alert" hidden>${escape(c.agreeMissing)}</p><button id="line-submit" class="inv-v3-btn pri" type="submit" disabled>${escape(c.agree)}</button></form>${lastStepStatus(config, locale)}</section></main></div>`;
}

/** Approved frames 1–6. Only masked destination leaves the server. */
function emailJoinPanel(config: JoinView & { persona?: string; company?: string; flow?: string | null }, locale: Locale) {
 const c = inviteAcceptCopy(locale), line = lineTenantCopy(locale), company = config.company ?? "";
 const replace = (value: string) => escape(value.replace("{company}", company));
 const v = config.emailCode, state = v?.state ?? "send", sending = state === "send";
 const locked = state === "code_locked" || state === "send_locked";
 const resendSeconds = Math.max(0, Math.ceil(((v?.resendAt ?? 0) - Date.now()) / 1000));
 const identity = `<p class="inv-v3-kv"><span>${escape(c.identity)}</span><b>${escape(joinIdentityText(config, c))}</b></p>`;
 const button = (id: string, text: string, disabled = false, primary = true) => `<button id="${id}" class="inv-v3-btn ${primary ? "pri" : "plt59-text"}" type="button"${disabled ? " disabled" : ""}>${escape(text)}</button>`;
 const resend = button("plt59-send", resendSeconds ? `重新寄送（${resendSeconds} 秒後）` : ec.resend, state === "send_locked" || v?.resendBlocked === true || resendSeconds > 0, locked);
 let card: string;
 if (config.joinExpired) card = `<h2 class="inv-v3-lead">${ec.expiredTitle}</h2><p>為了保護你的帳號，這次操作已失效，尚未加入${escape(company)}。</p>${button("plt59-restart",ec.restart)}`;
 else if (sending) card = `<h2 class="inv-v3-lead">${ec.sendTitle}</h2><p>為了確認是你本人，會寄 6 位數驗證碼到這個帳號的 Email：${escape(v!.maskedEmail)}。</p>${identity}<div id="plt59-send-actions" class="inv-v3-stack">${button("plt59-send",ec.send)}${button("plt59-not-mine",ec.notMine,false,false)}</div><p id="plt59-correct-email" hidden>請聯絡${escape(company)}更正邀請的 Email。</p>`;
 else card = `<h2 class="inv-v3-lead">${ec.codeTitle}</h2><p>驗證碼已寄到 ${escape(v!.maskedEmail)}，10 分鐘內有效。</p>${identity}`
  + (locked ? `<p class="plt59-error">${ec[state]}</p>${resend}`
   : `<form id="line-confirm" class="inv-v3-stack"><label>${ec.codeLabel}<input name="emailCode" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>`
    + (v!.requiresTotp ? `<label>${ec.totpLabel}<input name="secondFactor" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label><p>${ec.totpHelp}</p>` : "")
    + `<p id="plt59-code-error" class="plt59-error" role="alert"${state === "code" ? " hidden" : ""}>${state === "code_wrong" || state === "code_expired" ? ec[state] : ""}</p><p>${ec.spam}</p>${resend}<label><input type="checkbox" name="consent" required>${escape(line.consent)}</label>${portalConsentCheckbox(locale, config.shownTerms)}<button id="line-submit" class="inv-v3-btn pri" type="submit" disabled>${ec.confirm}</button></form>`);
 return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div id="plt59-join-panel" class="inv-v3 plt59-join" data-testid="plt59-line-${config.joinExpired ? "expired" : v!.requiresTotp && state === "code" ? "2fa" : state}"><header class="inv-v3-bar"><strong>${escape(c.brand)}</strong><span>${replace(c.context)}</span></header><div class="inv-v3-top"><h1>${replace(c.title)}</h1></div><main class="inv-v3-pad"><section class="inv-v3-card inv-v3-stack">${card}${lastStepStatus(config, locale)}</section></main></div>`;
}
