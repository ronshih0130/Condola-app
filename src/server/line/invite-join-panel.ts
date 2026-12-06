import type { Locale } from "../../i18n";
import { inviteAcceptCopy } from "../../i18n/lanes/brand-v3-invite-accept";
import { lineTenantCopy } from "../../i18n/line-tenant";
import type { JoinView } from "./invite-join";
const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** R38-LINE-NEW: only the server-verified AC0 / AC8 branch may render this card. */
export function inviteJoinPanel(config: JoinView & { verified?: boolean; company?: string }, locale: Locale): string | null {
 if (!config.verified || config.joinWithoutCredentials !== true) return null;
 const c = inviteAcceptCopy(locale), line = lineTenantCopy(locale);
 const company = config.company ?? "";
 const replace = (value: string) => escape(value.replace("{company}", company));
 const identity = c.tenant + (config.joinIdentity ? c.roleSep + config.joinIdentity : "");
 return `<link rel="stylesheet" href="/brand/v3/invite-accept.css"><link rel="stylesheet" href="/line-join.css"><div class="inv-v3 plt59-join" data-testid="plt59-line-new"><header class="inv-v3-bar"><strong>${escape(c.brand)}</strong><span>${replace(c.context)}</span></header><div class="inv-v3-top"><h1>${replace(c.title)}</h1></div><main class="inv-v3-pad"><section class="inv-v3-card"><form id="line-confirm" class="inv-v3-stack" method="post" action="/api/line/invites/accept"><h2 class="inv-v3-lead">${replace(c.lead)}</h2><p class="inv-v3-kv"><span>${escape(c.identity)}</span><b>${escape(identity)}</b></p><p class="plt59-note">${escape(c.lineJoinNote)}</p><label><input type="checkbox" name="consent" required>${escape(line.consent)}</label><button id="line-submit" class="inv-v3-btn pri" type="submit" disabled>${escape(c.line)}</button></form><p id="line-status" role="status" hidden>${escape(line.unavailable)}</p></section></main></div>`;
}
