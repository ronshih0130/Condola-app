import { cookieName, LINE_SUBJECT_COOKIE } from "@/lib/cookie-names";
import { NextResponse } from "next/server";
import type { Client } from "pg";
import { makeT } from "@/i18n";
import { notificationSwitchCopy } from "@/i18n/lanes/brand-v3-notification-switch";
import { vendorCaseCopy } from "@/i18n/lanes/brand-v3-vendor-case";
import { vendorLineConnectCopy } from "@/i18n/lanes/brand-v3-vendor-line-connect";
import { vendorTokenCopy } from "@/i18n/lanes/brand-v3-vendor-token";
import { SESSION_COOKIE } from "../auth";
import { brandV2Enabled } from "../brand-v2";
import { appendConsentOn, buildStoredConsent, writeConsentSql } from "../consent";
import { HOLD_LIMIT } from "../person-lock";
import { shownTerms } from "../shown-terms";
import { vendorTokenBrand } from "../vendor-token-brand";
import { applyFriendshipOn } from "./friend-check";
import { credentialsOn, lineSessionOn, lineTransaction, refreshVerifiedRecipientOn, restoreSubjectOn, sessionOn, type LineFlow } from "./login-link";
import { body, browserProof, cookie, csrfCheck, envGate, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE, lineCookie, lineResponse, privateHeaders } from "./login-routes";
import { requireShownTerms } from "./line-terms";
import { LineError, rejectLine } from "./login-token";
import { resolveLocalLineSecret } from "./secrets";
import { vendorMatchContextOn, vendorMatchReviewOn } from "./vendor-match";
import { vendorSessionCookies } from "./vendor-match-routes";
import { vendorOwnAccountOn } from "./vendor-scope";
import type { SecretResolver } from "./webhook";

const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const meta = (r: Request) => ({ ua: r.headers.get("user-agent"), ip: null });
const redirect = (location: string) => new NextResponse(null, { status: 303, headers: { ...privateHeaders, Location: location } });

/** The visit to LINE that this browser started from a job. Nothing else opens the page. */
async function connectOn(c: Client, request: Request) {
 const context = await vendorMatchContextOn(c, cookie(request, LINE_FLOW_COOKIE) ?? "", browserProof(request), true);
 if (context.purpose !== "connect" || !context.jobToken) rejectLine(404, "not_found");
 return { ...context, jobToken: context.jobToken };
}
const open = (f: LineFlow) => !f.consumed_at && !!f.verified_hash && f.expires_at.getTime() > Date.now();

/** VEN-33-AC2: LINE has said who this is. Until 「同意並開啟」 no account, no connection and no address exist. */
export const vendorConnectGET = (request: Request) => lineResponse(async () => {
 envGate();
 const visit = await lineTransaction(async c => {
  const context = await connectOn(c, request);
  return { ...context, own: open(context.f) ? await vendorOwnAccountOn(c, context.f, false) : null, signedIn: await sessionOn(c, cookie(request, SESSION_COOKIE), false, false) };
 }).catch(error => { if (error instanceof LineError && [403, 404].includes(error.status)) return null; throw error; });
 // Whoever took longer than the visit lasts, or opens this address by itself, starts at the vendor's own page.
 if (!visit) return redirect("/vendor-account");
 const { f, back, jobToken, own, signedIn } = visit;
 // Signing in can take longer than LINE's answer counts: then the job offers it again, without an error.
 if (!open(f)) return redirect(f.consumed_at || signedIn ? back : `${back}?line=error`);
 if (own?.taken) return redirect(`${back}?line=refused`);
 const brand = await vendorTokenBrand(jobToken, true, true);
 if (!brand) return redirect(back);
 const locale = cookie(request, "condola_locale") === "en" ? "en" : "zh-TW";
 const t = makeT(locale), copy = vendorLineConnectCopy(locale), shell = vendorTokenCopy(locale), wrong = vendorCaseCopy(locale);
 const company = brand.company, terms = (path: string, key: string) => `<a href="${path}" target="_blank" rel="noopener noreferrer">${escape(t(key))}</a>`;
 const data = JSON.stringify({ csrf: browserProof(request).csrf, flow: f.id, shownTerms: await shownTerms() }).replace(/</g, "\\u003c");
 const context = (brand.name.trim() ? shell.context : shell.contextNoName).replace("{name}", () => brand.name).replace("{company}", () => company);
 const box = (id: string, label: string) => `<div class="v-token-check"><input type="checkbox" id="${id}" required><label for="${id}">${label}</label></div>`;
 // The vendor has an account: it is theirs to connect. The card says no more about it: whoever holds the job's link can see this page.
 const asks = own && signedIn?.user_id !== own.id ? signedIn ? "other" : "signIn" : null;
 const signIn = `<h2>${escape(asks === "other" ? copy.otherTitle : copy.signInTitle)}</h2><p>${escape(asks === "other" ? copy.otherBody : copy.signInBody)}</p>${asks === "other" ? "" : `<a class="v-token-primary" href="/login?next=%2Fv%2Fconnect">${escape(t("i_sign_in"))}</a>`}<p><a class="v-token-text" href="${escape(back)}" referrerpolicy="no-referrer">${escape(copy.back)}</a></p>`;
 const agree = `<h2>${escape(copy.confirmTitle)}</h2><p>${escape(own ? copy.confirmBodyOwn : copy.confirmBody)}</p><form id="connect-form">${box("connect-terms", `${escape(t("i_portal_consent_lead"))}${terms("/terms", "i_portal_consent_terms")}${escape(t("i_portal_consent_and"))}${terms("/privacy", "i_portal_consent_privacy")}`)}${box("connect-line", escape(notificationSwitchCopy(locale).consentBody.replace("{company}", () => company)))}<button type="submit" class="v-token-primary">${escape(copy.agree)}</button><p id="connect-error" role="alert" hidden>${escape(wrong.saveError)}</p></form>`;
 const script = `<script type="application/json" id="connect-data">${data}</script><script src="/vendor-line-connect.js" defer></script>`;
 const res = new NextResponse(`<!doctype html><html lang="${locale === "en" ? "en" : "zh-TW"}" data-brand="v2" data-brand-v3><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><link rel="stylesheet" href="/brand/v2/theme.css"><link rel="stylesheet" href="/brand/v3/theme.css"><link rel="stylesheet" href="/brand/v3/vendor-token.css"><title>${escape(asks === "other" ? copy.otherTitle : asks ? copy.signInTitle : copy.confirmTitle)}</title></head><body><div class="v-token-v3"><header class="v-token-bar"><div><strong>${escape(shell.brand)}</strong><p>${escape(context)}</p></div></header><main class="v-token-main"><section class="v-token-card"><h1>${escape(brand.property || t("i_vendor_page_title"))}</h1>${asks ? signIn : agree}</section></main></div>${asks ? "" : script}</body></html>`, { headers: { ...privateHeaders, "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" } });
 // An hour to sign in: the browser still knows the job then, also when LINE's answer no longer counts.
 if (asks) {
  const proof = browserProof(request);
  lineCookie(res, LINE_BROWSER_COOKIE, proof.browser, true, 3600); lineCookie(res, LINE_CSRF_COOKIE, proof.csrf, false, 3600); lineCookie(res, LINE_FLOW_COOKIE, cookie(request, LINE_FLOW_COOKIE)!, true, 3600);
 }
 return res;
});

type Outcome = { next: string; token?: string; orgId?: string };
/** The connection, both consents and the address to send to: all of them, or nothing. */
async function agreeOn(c: Client, request: Request, f: LineFlow, jobId: string | undefined, back: string, resolve: SecretResolver): Promise<Outcome> {
 // Before the LINE account and the person are taken: nothing is asked of anybody while they are held (person-lock.ts).
 await restoreSubjectOn(c, f, cookie(request, LINE_SUBJECT_COOKIE), resolve);
 const own = await vendorOwnAccountOn(c, f, true);
 await c.query("SAVEPOINT connect");
 let userId: string, identityId: string;
 try {
  ({ userId, identityId } = (await c.query<{ result: { userId: string; identityId: string } }>(`SELECT ${HOLD_LIMIT}, app.b101_match($1,$2) result`, [f.id, brandV2Enabled()])).rows[0].result);
 } catch (error) {
  const { code, message } = error as { code?: string; message?: string };
  if (code !== "P0033" && code !== "23505" && code !== "23514") throw error;
  // Somebody else was faster, or this LINE account got another role meanwhile (AC6). The job stays as it is.
  await c.query("ROLLBACK TO SAVEPOINT connect");
  await c.query("UPDATE app.b033_line_flows SET consumed_at=now() WHERE id=$1", [f.id]);
  return { next: message === "not_found" ? back : `${back}?line=refused` };
 }
 const sessionToken = cookie(request, SESSION_COOKIE), existing = await sessionOn(c, sessionToken);
 // Nothing of the above stays. The page opens again and leads to the sign-in.
 if (own && existing?.user_id !== userId) rejectLine(409, "reauth_required");
 if (!(await c.query<{ agreed: boolean }>("SELECT app.ven33_agree($1) AS agreed", [f.id])).rows[0].agreed) rejectLine(409, "identity_conflict");
 const record = buildStoredConsent("portal");
 await appendConsentOn(c, userId, record);
 await writeConsentSql(userId, record, c);
 await applyFriendshipOn(c, f);
 await refreshVerifiedRecipientOn(c, f);
 // Signed in, unless this browser belongs to somebody else. What can't be signed in stays connected all the same.
 let token: string | undefined;
 if (!existing || existing.user_id === userId) {
  await c.query("SAVEPOINT signed_in");
  try {
   await credentialsOn(c, userId, { sessionToken }, false);
   token = await lineSessionOn(c, f, userId, identityId, meta(request), sessionToken);
  } catch { token = undefined; await c.query("ROLLBACK TO SAVEPOINT signed_in"); }
 }
 // VEN-31's list only when there is something else to look at.
 const review = await vendorMatchReviewOn(c, f, "list");
 if (review.jobs.some(job => job.id !== jobId)) return { next: "/v/link", token, orgId: review.orgId };
 if (review.jobs.length) await vendorMatchReviewOn(c, f, "confirm", undefined, review.snapshot);
 else await vendorMatchReviewOn(c, f, "skip");
 return { next: `${back}?line=connected`, token, orgId: review.orgId };
}

export const makeVendorConnectPOST = (resolve: SecretResolver) => (request: Request) => lineResponse(async () => {
 envGate();
 const b = await body(request), proof = browserProof(request); csrfCheck(request, proof, b.csrf);
 if (Object.keys(b).some(k => !["csrf", "flow", "terms", "line", "shownTerms"].includes(k)) || !uuid.test(b.flow ?? "")) rejectLine(400, "invalid_request");
 // Two boxes, never one for the other. The text on the page is the text that is kept.
 if (b.terms !== "true" || b.line !== "true") rejectLine(403, "consent_required");
 await requireShownTerms(b.shownTerms);
 const result = await lineTransaction<Outcome>(async c => {
  const { f, jobId, back } = await connectOn(c, request);
  if (f.id !== b.flow) rejectLine(404, "not_found");
  // Pressed twice: the first one decided.
  if (f.consumed_at) return { next: back };
  if (!open(f)) return { next: `${back}?line=error` };
  return agreeOn(c, request, f, jobId, back, resolve);
 });
 const res = NextResponse.json({ next: result.next }, { headers: privateHeaders });
 res.cookies.set(cookieName(LINE_SUBJECT_COOKIE), "", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
 if (result.token) vendorSessionCookies(res, result.token, result.orgId!);
 return res;
});
export const vendorConnectPOST = makeVendorConnectPOST(resolveLocalLineSecret);
