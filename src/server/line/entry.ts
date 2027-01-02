import { cookieName, LINE_EXTERNAL_COOKIE } from "@/lib/cookie-names";
import { phoneCookieNames, phoneCsrfPrefix } from "./phone-return";
import { inviteJoinPanel } from "./invite-join-panel";
import { lineTermsRefusal } from "./line-terms";
import { lineInviteJoinOn, type JoinView } from "./invite-join";
import { lineStaffContexts, sortSwitchContexts } from "./context-order";
import { NextResponse } from "next/server";
import { makeT, type Locale } from "../../i18n";
import { brandV3TenantHomeCopy } from "../../i18n/lanes/brand-v3-tenant-home";
import { lineManageReauthCopy, lineTenantCopy } from "../../i18n/line-tenant";
import { SESSION_COOKIE } from "../auth";
import { brandV2Enabled } from "../brand-v2";
import { hashVendorToken } from "../vendor-repair-rules";
import { readLineConfig } from "./config";
import { channelOn, createLineFlow, flowOn, inviteJoinViewOn, joinLookOn, lineTransaction, randomProof, sessionOn, type BrowserProof, type LineFlow } from "./login-link";
import { body, browserProof, cookie, csrfCheck, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, lineCookie, joinRecoveryCookie, lineResponse, phoneTicks, privateHeaders } from "./login-routes";
import { LineError, lineHash, rejectLine, verifyLoginToken, type LinePersona } from "./login-token";
import { unifiedChannelOn, parseLiffSelectors, type LiffSelectors } from "./liff-url";
import { resolveLocalLineSecret } from "./secrets";
import { vendorScopeOn } from "./vendor-scope";
import { providerUserHash, type SecretResolver } from "./webhook";
import { HELPER_SHEET_PATH, helperSheetLiffId } from "./helper/sheet-done";
import { rememberVerifiedRecipientOn } from "./recipient";
import { FRIEND_CHECK_POSSIBLE, friendCheckOn } from "./friend-check";

export type EntryAdmission = { scopes: { org_id: string; persona: LinePersona }[];
 channel: { id: string; liff_id: string; login_channel_id: string; login_channel_secret_ref: string; line_provider_id: string } };
/** Shared OFF boundary: metadata only until an effective rollout + platform + portal scope exists. */
export async function unifiedEntryAdmission(scope?: { orgId: string; persona: LinePersona }): Promise<EntryAdmission | null> {
 if (!readLineConfig().platformEnabled) return null;
 try {
  return await lineTransaction(async c => {
   const scopes = (await c.query<EntryAdmission["scopes"][number]>(`SELECT o.id org_id,p.persona FROM organizations o
    CROSS JOIN (VALUES('tenant'),('owner'),('vendor')) p(persona)
    WHERE ($1::uuid IS NULL OR o.id=$1) AND ($2::text IS NULL OR p.persona=$2)
     AND app.b033_unified_enabled(o.id) AND app.b033_portal_enabled(o.id,p.persona)`, [scope?.orgId ?? null, scope?.persona ?? null])).rows;
   if (!scopes.length) return null;
   const channel = await unifiedChannelOn(c);
   return channel ? { scopes, channel } : null;
  });
 } catch { return null; }
}
export type BoundContext = { identity_id: string; user_id: string; org_id: string; persona: LinePersona; company?: string };
export function chooseBoundContext(rows: BoundContext[], last?: { org_id: string; persona: string }, staffCount = 0, persona?: LinePersona) {
 let contexts = [...new Map(rows.map(row => [`${row.user_id}:${row.org_id}:${row.persona}`, row])).values()];
 // Distinct principals cannot be merged, even if an unexpected database state exposes them.
 if (!contexts.length || new Set(contexts.map(row => row.user_id)).size !== 1) return null;
 if (persona) contexts = contexts.filter(row => row.persona === persona);
 if (!contexts.length) return null;
 const ordered = sortSwitchContexts(contexts.map(context => ({ ...context, company: context.company ?? "", staff: false, context })));
 const previous = last && contexts.find(row => row.org_id === last.org_id && row.persona === last.persona);
 return { context: previous || ordered[0].context, showSwitch: contexts.length + staffCount > 1 && !previous };
}
/** LINE's proof at the opening of the page. An old one is `invalid_line_token`, and the page may ask LINE once. */
async function entrySubject(ch: EntryAdmission["channel"], idToken: string, resolve: SecretResolver) {
 const secret = await resolve(ch.login_channel_secret_ref);
 if (!secret?.secret || !secret.identityPepper) rejectLine(503, "line_unavailable");
 return { subject: await verifyLoginToken(idToken, secret.secret, ch.login_channel_id), identityPepper: secret.identityPepper };
}
export async function resolveBoundLineEntry(admission: EntryAdmission, idToken: string, sessionToken?: string, resolve: SecretResolver = resolveLocalLineSecret, persona?: LinePersona, fallbackToBare = false) {
 const ch = admission.channel, { subject, identityPepper } = await entrySubject(ch, idToken, resolve);
 const hash = providerUserHash(ch.line_provider_id, subject, identityPepper);
 return lineTransaction(async c => {
  const rows = (await c.query<BoundContext>('SELECT ctx.*,o.name AS company FROM app.b033_liff_bound($1,$2) ctx JOIN organizations o ON o.id=ctx.org_id', [ch.id, hash])).rows;
  const last = (await c.query<{ org_id: string; persona: LinePersona }>('SELECT * FROM app.b033_liff_preference($1,$2)', [ch.id, hash])).rows[0];
  const preferred = fallbackToBare && !rows.some(row => row.persona === persona) ? undefined : persona;
  if (!chooseBoundContext(rows, last, 0, preferred)) return null;
  const staff = preferred ? [] : await lineStaffContexts(c, rows[0].user_id);
  const selected = chooseBoundContext(rows, last, staff.length, preferred)!;
  const session = await sessionOn(c, sessionToken);
  if (session && session.user_id !== selected.context.user_id) rejectLine(409, "account_mismatch");
  if (admission.scopes.some(scope => scope.org_id === selected.context.org_id && scope.persona === selected.context.persona)) {
   await rememberVerifiedRecipientOn(c, {
    orgId: selected.context.org_id, channelId: ch.id, persona: selected.context.persona,
    providerId: ch.line_provider_id, subject, identityPepper,
   });
  }
  return selected;
 });
}
export const escapeLineHtml = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export type PortalBootstrap = JoinView & { liffId: string; orgId?: string; persona: LinePersona; csrf: string; flow: string | null;
 purpose?: string; company?: string; contactId?: string; verified?: boolean; vendorMatch?: boolean; returnPath?: string; askFriend?: true; unified: true };
/** Same approved B-034 binding controls. No owner existing-session chooser on explicit entry. */
export function lineEntryPanel(config: PortalBootstrap, locale: Locale) {
 const joinPanel = inviteJoinPanel(config, locale);
 if (joinPanel) return joinPanel;
 const t = makeT(locale), copy = lineTenantCopy(locale), esc = escapeLineHtml;
 const settings = ["bind", "manage"].includes(config.purpose ?? ""), confirm = settings || config.purpose === "invite";
 return `<h1>${esc(confirm ? copy.bind : t("i_login_title"))}</h1><a id="email-login" href="/login">${esc(copy.fallback)}</a>`
  + (confirm ? `<p>${esc(config.company ?? "")}</p><form id="line-confirm" method="post" action="/api/line/bind"><label>${esc(t("i_password"))}<input name="password" type="password" autocomplete="current-password" required></label><label>${esc(t("i_mfa_code"))}<input name="secondFactor" inputmode="numeric" autocomplete="one-time-code"></label><label><input type="checkbox" name="consent" required>${esc(copy.consent)}</label><button id="line-submit" type="submit" disabled>${esc(copy.bind)}</button></form>` : "")
  + (config.purpose === "manage" ? `<button id="line-unlink" type="button">${esc(copy.unlink)}</button><button id="line-revoke" type="button">${esc(copy.revoke)}</button>` : "")
  + `<p id="line-status" role="status" data-contact-company="${esc(copy.contactCompany)}" data-unavailable="${esc(copy.unavailable)}" data-wait="${esc(t("i_portal_invite_locked"))}"${settings ? ` data-password-wrong="${esc(t("i_portal_password_wrong"))}" data-other-account="${esc(copy.otherAccount)}"` : ""} hidden>${esc(copy.unavailable)}</p>`;
}
export async function resolveLiffEntry(input: { selectors: LiffSelectors; admission: EntryAdmission; proof: BrowserProof; idToken?: string; sessionToken?: string; recovered?: boolean;
 /** Back from LINE on a phone: the address names no role, so the attempt itself says who joins. */ phone?: true }, resolve: SecretResolver = resolveLocalLineSecret) {
 if (input.recovered && input.selectors.kind !== "flow") rejectLine(403, "csrf");
 if (input.selectors.kind === "handoff") rejectLine(400, "invalid_request");
 let selectors = input.selectors, selected: Awaited<ReturnType<typeof resolveBoundLineEntry>> = null;
 if (selectors.kind === "bare" || selectors.kind === "persona") {
  const next = selectors.kind === "persona" ? selectors.next : undefined;
  selected = await resolveBoundLineEntry(input.admission, input.idToken ?? "", input.sessionToken, resolve, selectors.kind === "persona" ? selectors.portal : undefined, next !== undefined);
  if (!selected) return { kind: "unavailable" as const };
  selectors = { kind: "portal", portal: selected.context.persona, org: selected.context.org_id, ...(selected.context.persona === "tenant" && next !== undefined ? { next } : {}) };
 }
 const route = selectors;
 const config = await lineTransaction(async c => {
  let f: LineFlow | null = null;
  try { f = route.kind === "flow" ? await flowOn(c, route.flow, input.proof, false, true) : null; } catch (error) {
   // PLT-74-AC5: LINE was turned off for owners while the card was open.
   if (route.kind !== "flow" || route.portal !== "owner" || !(error instanceof LineError) || error.code !== "contact_company") throw error;
   const closed: PortalBootstrap = { unified: true, liffId: input.admission.channel.liff_id, persona: "owner", csrf: input.proof.csrf,
    flow: route.flow, purpose: "invite", company: error.company, lineJoin: true, joinContactCompany: true, ...await joinLookOn(c, lineHash(route.flow)) };
   return { kind: "portal" as const, config: closed };
  }
  const portal = input.phone && f ? f.persona : route.portal;
  if (f && f.persona !== portal) rejectLine(404, "not_found");
  if (input.recovered && (!f || f.kind !== "invite" || f.expires_at.getTime() > Date.now()
   || !await lineInviteJoinOn(c, f.org_id, f.persona))) rejectLine(403, "csrf");
  const org = f?.org_id ?? (route.kind === "portal" ? route.org : "");
  if (!input.admission.scopes.some(scope => scope.org_id === org && scope.persona === portal)) rejectLine(404, "not_found");
  const ch = await channelOn(c, org, portal);
  if (ch.id !== input.admission.channel.id || ch.mode !== "unified" || !ch.liff_id) rejectLine(404, "not_found");
  if (route.kind === "portal" && route.portal === "vendor" && route.next?.startsWith("/v/")) {
   await vendorScopeOn(c, hashVendorToken(route.next.slice(3)), org);
   return { kind: "vendor_job" as const, next: route.next };
  }
  let contactId: string | undefined;
  if (route.kind === "portal" && route.mode === "manage") {
   const session = await sessionOn(c, input.sessionToken);
   if (!session) rejectLine(401, "reauth_required");
   contactId = (await c.query(`SELECT ct.id FROM contacts ct WHERE ct.org_id=$1 AND ct.archived_at IS NULL AND app.b033_contact_user(ct.org_id,ct.id,$3)=$2 ORDER BY ct.id LIMIT 1`, [org, session.user_id, portal])).rows[0]?.id;
   if (!contactId) rejectLine(404, "not_found");
  }
  const join = route.kind === "flow" ? await inviteJoinViewOn(c, route.flow, input.proof) : {};
  // #319: keep only routing and proof metadata when the invitation no longer authorizes organization data.
  if (route.kind === "flow" && join.joinDead) {
   const dead: PortalBootstrap = { unified: true, liffId: ch.liff_id, persona: portal, csrf: input.proof.csrf,
    flow: route.flow, purpose: f?.kind, lineJoin: true, joinDead: true };
   return { kind: "portal" as const, config: dead };
  }
  const { name: company = "", possible = false } = (await c.query<{ name?: string; possible?: boolean }>(
   `WITH company AS (SELECT name FROM organizations WHERE id=$1) SELECT name,${FRIEND_CHECK_POSSIBLE} AS possible FROM company`, [org])).rows[0] ?? {};
  // PLT-55: inside LINE only the page can ask whether this person has added the official account.
  const askFriend = possible && await friendCheckOn(c, org);
  const vendorMatch = f ? f.return_path === "/v/link" : route.portal === "vendor" && (await c.query("SELECT app.b101_enabled($1,$2) enabled", [org, brandV2Enabled()])).rows[0]?.enabled === true;
  const bootstrap: PortalBootstrap = { unified: true, liffId: ch.liff_id, orgId: org, persona: portal, csrf: input.proof.csrf,
   flow: route.kind === "flow" ? route.flow : null, purpose: f?.kind ?? (route.kind === "portal" && route.mode === "manage" ? "manage" : "login"),
   company, contactId, verified: Boolean(f?.verified_hash), vendorMatch, ...(route.kind === "portal" && route.next ? { returnPath: route.next } : {}) };
  if (route.kind === "flow") Object.assign(bootstrap, join);
  if (askFriend) bootstrap.askFriend = true;
  return { kind: "portal" as const, config: bootstrap };
 });
 // The address names a company or a sign-in that has begun. The page signs in with this proof next, so an old one is said here.
 // Who it is, and whether this company and role are theirs, is still decided by that sign-in (exchangeLineSession).
 if (config.kind === "portal" && !selected && input.idToken && config.config.purpose === "login" && !config.config.verified && !config.config.vendorMatch)
  await entrySubject(input.admission.channel, input.idToken, resolve);
 if (config.kind === "portal" && selected) {
  const f = await createLineFlow({ purpose: "login", orgId: selected.context.org_id, persona: selected.context.persona,
   ...(config.config.returnPath ? { returnPath: config.config.returnPath } : {}),
   ...(config.config.vendorMatch ? { vendorMatch: "true" } : {}) }, input.proof,
   { identityId: selected.context.identity_id, showSwitch: selected.showSwitch });
  config.config.flow = f.flow;
 }
 return config;
}
const absent = () => new NextResponse(null, { status: 404, headers: privateHeaders });
export function createUnifiedLiffHandlers(deps: { admission?: typeof unifiedEntryAdmission; resolve?: typeof resolveLiffEntry; legacyPersona?: LinePersona;
 /** PLT-78-AC4: the second LIFF app at /liff/sheet. Returns its own id, or null = there is no such address. */
 sheet?: () => string | null } = {}) {
 const admit = deps.admission ?? unifiedEntryAdmission, resolve = deps.resolve ?? resolveLiffEntry, sheetId = deps.sheet ?? helperSheetLiffId;
 return {
  GET: (request: Request) => lineResponse(async () => {
   const sheet = deps.sheet ? sheetId() : null; if (deps.sheet && !sheet) return absent();
   const admission = await admit().catch(() => null); if (!admission) return absent();
   let liffId = sheet ?? admission.channel.liff_id;
   if (deps.legacyPersona) {
    const legacy = await lineTransaction(async c => (await c.query<{ liff_id: string }>(`SELECT CASE $2 WHEN 'tenant' THEN liff_id_tenant WHEN 'owner' THEN liff_id_owner WHEN 'vendor' THEN liff_id_vendor END liff_id FROM line_channels WHERE id=$1`, [admission.channel.id, deps.legacyPersona])).rows[0]);
    if (!legacy?.liff_id) return absent();
    liffId = legacy.liff_id;
   }
   // Never parse/normalize the primary URL. Reuse valid cookies across SDK redirects.
   let proof: BrowserProof | undefined, recovered = false;
   try { proof = browserProof(request); } catch {
    try { proof = browserProof(request, true); recovered = true; } catch { /* Fresh proof waits until restored, non-flow POST. */ }
   }
   let externalStaff = false;
   const externalMarker = cookie(request, LINE_EXTERNAL_COOKIE);
   if (externalMarker && !sheet && proof && !recovered) {
    const { staffExternalProof } = await import("./switch");
    const token = cookie(request, SESSION_COOKIE) ?? "";
    if (externalMarker === staffExternalProof(proof, token)) externalStaff = await lineTransaction(async c => {
     const session = await sessionOn(c, token);
     return !!session && Boolean((await c.query("SELECT 1 FROM org_members WHERE user_id=$1 AND status='active' LIMIT 1", [session.user_id])).rowCount);
    });
   }
   const locale = cookie(request, "condola_locale") === "en" ? "en" : "zh-TW", copy = lineTenantCopy(locale);
   const fallbackPanel = `<a href="/login">${escapeLineHtml(copy.fallback)}</a><p id="line-status" role="status">${escapeLineHtml(copy.unavailable)}</p>`;
   const incomplete = (sentence: string) => `<p id="line-status" role="status">${escapeLineHtml(sentence)}</p><button type="button" id="line-again" class="line-primary">${escapeLineHtml(copy.login)}</button>`;
   const incompletePanel = `${incomplete(copy.incomplete)}<p><a href="/login">${escapeLineHtml(copy.fallback)}</a></p>`, incompleteJoinPanel = incomplete(copy.incompleteLineOnly);
   // The page's own sign-in belongs to somebody else than the LINE account. It never says to whom.
   const otherAccountPanel = `<p role="status">${escapeLineHtml(copy.signedInAsOther)}</p><form method="post" action="/api/auth/sign-out"><button type="submit">${escapeLineHtml(makeT(locale)("i_sign_out"))}</button></form>`;
   const loadCopy = brandV3TenantHomeCopy(locale);
   const loadFailedPanel = `<p role="status">${escapeLineHtml(loadCopy.readFailed)}</p><a id="line-load-retry" class="line-primary" href="${sheet ? "/liff/sheet" : "/liff"}">${escapeLineHtml(loadCopy.retry)}</a>`;
   const joinCsrfPrefix = !deps.legacyPersona && !sheet && request.headers.get("cookie")?.includes(phoneCsrfPrefix()) ? phoneCsrfPrefix() : undefined;
   const payload = JSON.stringify({ unified: true, ...(sheet ? { entry: "sheet" } : {}), externalStaff, fallbackPanel, incompletePanel, incompleteJoinPanel, otherAccountPanel, loadFailedPanel, liffId, joinCsrfPrefix, ...(deps.legacyPersona ? { alias: deps.legacyPersona } : {}), csrf: proof?.csrf ?? "", ...(recovered ? { recoveredProof: true } : {}), reauthCopy: lineManageReauthCopy() }).replace(/</g, "\\u003c");
   const html = `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><link rel="stylesheet" href="/brand/v2/theme.css"><link rel="stylesheet" href="/line-bootstrap.css"><title>${escapeLineHtml(makeT(locale)("i_login_title"))}</title></head><body><main class="auth-wrap"><div class="card pad" id="line-panel"><span class="line-entry-skeleton" aria-hidden="true"></span><span class="line-entry-skeleton short" aria-hidden="true"></span></div><noscript><div class="card pad">${fallbackPanel}</div></noscript></main><script type="application/json" id="line-bootstrap">${payload}</script><script src="/line-bootstrap.js" defer></script></body></html>`;
   const response = new NextResponse(html, { headers: { ...privateHeaders, "Content-Type": "text/html; charset=utf-8",
    // LIFF SDK (Ron 2026-11-28): allow only the LINE paths the pinned SDK loads itself (its extension scripts and
    // LUI bundle) and its translation host. LINE's analytics endpoint (uts) stays blocked on purpose.
    "Content-Security-Policy": "default-src 'none'; script-src 'self' https://static.line-scdn.net/liff/edge/2/ https://static.line-scdn.net/lui/edge/versions/1.13.0/; style-src 'self'; img-src 'self'; connect-src 'self' https://api.line.me https://access.line.me https://liff.line.me https://liffsdk.line-scdn.net; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" } });
   if (externalMarker && !sheet) response.cookies.set(cookieName(LINE_EXTERNAL_COOKIE), "", { path: "/liff", maxAge: 0, secure: true, httpOnly: true, sameSite: "lax" });
   if (proof && !recovered) { lineCookie(response, LINE_BROWSER_COOKIE, proof.browser); lineCookie(response, LINE_CSRF_COOKIE, proof.csrf, false); }
   return response;
  }),
  POST: (request: Request) => lineResponse(async () => {
   const admission = await admit().catch(() => null); if (!admission) return absent();
   const b = await body(request);
   if (Object.keys(b).some(key => !["query", "csrf", "idToken", "alias", "entry"].includes(key))) rejectLine(400, "invalid_request");
   if (b.alias !== undefined && !["tenant", "owner", "vendor"].includes(b.alias)) rejectLine(400, "invalid_request");
   // Only this exact callback marker can resume without the SDK. Resolve the real
   // handle from HttpOnly cookies and require the same browser and a verified invitation.
   const slot = /^\?join=([a-f0-9]{24})$/.exec(b.query)?.[1];
   if (slot && !deps.legacyPersona && b.alias === undefined && b.idToken === undefined && b.entry === undefined) {
    const proof = browserProof(request, false, slot);
    csrfCheck(request, proof, b.csrf);
    const flow = cookie(request, phoneCookieNames(slot).flow);
    if (!flow) rejectLine(403, "csrf");
    const result = await resolve({ selectors: { kind: "flow", portal: "tenant", flow }, admission, proof, phone: true });
    if (result.kind !== "portal" || result.config.purpose !== "invite" || !result.config.lineJoin
     || !result.config.verified || result.config.joinExpired || result.config.joinDead) rejectLine(404, "not_found");
    // PLT-76-AC11: both boxes were ticked in this window on the way to LINE, so the page finishes the join itself.
    const ticks = result.config.joinWithoutCredentials === true ? phoneTicks(request, slot) : null;
    // Ticked for another text than the one served now: the page says so and asks again. LINE's answer stays valid.
    const other = ticks ? await lineTermsRefusal(ticks.shown) : null;
    const config = { ...result.config, flow: "line-" + slot, ...(other ? { termsChange: other.change } : ticks ? { joinTicked: true as const } : {}) };
    const panel = lineEntryPanel(config, cookie(request, "condola_locale") === "en" ? "en" : "zh-TW");
    return NextResponse.json({ kind: "portal", config, panel }, { headers: privateHeaders });
   }
   const selectors = parseLiffSelectors(b.query ?? "", b.alias as LinePersona | undefined);
   if (selectors.kind === "handoff") rejectLine(400, "invalid_request");
   // The sheet starts one sign-in only: a tenant, one company, the helper's form. No flow, invitation or other page passes through it.
   if (b.entry !== undefined && (b.entry !== "sheet" || b.alias !== undefined || selectors.kind !== "portal" || selectors.portal !== "tenant" || selectors.mode
    || !selectors.next?.startsWith(`${HELPER_SHEET_PATH}?`))) rejectLine(400, "invalid_request");
   const sheet = b.entry === undefined ? null : sheetId(); if (b.entry !== undefined && !sheet) return absent();
   let proof: BrowserProof, fresh = false, recovered = false;
   try { proof = browserProof(request); } catch {
    if (selectors.kind === "flow") {
     proof = browserProof(request, true); recovered = true;
    } else {
     // A same-origin JSON request may establish fresh entry proof, never recover a stored flow.
     if (b.csrf !== "" || request.headers.get("origin") !== new URL(request.url).origin
      || (request.headers.get("sec-fetch-site") && !["same-origin", "none"].includes(request.headers.get("sec-fetch-site")!))) rejectLine(403, "csrf");
     proof = { browser: randomProof(), csrf: randomProof() }; fresh = true;
    }
   }
   if (!fresh) csrfCheck(request, proof, b.csrf);
   const result = await resolve({ selectors, admission, proof, recovered, idToken: b.idToken, sessionToken: cookie(request, SESSION_COOKIE) });
   if (sheet && result.kind === "portal") result.config = { ...result.config, liffId: sheet };
   const locale = cookie(request, "condola_locale") === "en" ? "en" : "zh-TW";
   const response = NextResponse.json(result.kind === "portal" ? { ...result, panel: lineEntryPanel(result.config, locale) } : result, { headers: privateHeaders });
   if (recovered && (result.kind !== "portal" || !result.config.lineJoin || !(result.config.joinExpired || result.config.joinDead))) rejectLine(403, "csrf");
   if (!recovered && result.kind === "portal" && (fresh || result.config.lineJoin)) { if (result.config.lineJoin) joinRecoveryCookie(response, proof); lineCookie(response, LINE_BROWSER_COOKIE, proof.browser, true, result.config.lineJoin ? 900 : 300); lineCookie(response, LINE_CSRF_COOKIE, proof.csrf, false, result.config.lineJoin ? 900 : 300); }
   return response;
  }),
 };
}
export const unifiedLiffHandlers = createUnifiedLiffHandlers();
export const sheetLiffHandlers = createUnifiedLiffHandlers({ sheet: helperSheetLiffId });
