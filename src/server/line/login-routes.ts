import {
 cookieName, LEASE_COOKIE, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE,
 LINE_JOIN_RECOVERY_COOKIE, LINE_PKCE_COOKIE, LINE_SUBJECT_COOKIE, LINE_JOINED_COOKIE,
} from "@/lib/cookie-names";
import { phoneOutsideLine } from "@/lib/line-phone";
import { knownPermissionsHeader } from "@/lib/line-permissions";
import { openPhoneReturn, openPhoneTicks, phoneAlias, phoneCookieNames, phoneLoginFailure, phoneReturnFallback, phoneReturnPrefix, phoneReturnSeconds, phoneSlot, phoneState, phoneTicksSeconds, sealPhoneReturn, sealPhoneTicks } from "./phone-return";
import { sendInviteEmailCode } from "./invite-email-code";
import { inviteJoinPanel } from "./invite-join-panel";
import { buildLiffFlowPath } from "./liff-url";
import { vendorMatchContextOn } from "./vendor-match";
import { LINE_JOB_COOKIE } from "./vendor-scope";
import { NextResponse } from "next/server";
import { sessionCookie, SESSION_COOKIE } from "../auth";
import { staysAtStaffCompany } from "../joined-company";
import { ORG_COOKIE } from "../org-scope";
import { appCookieOptions, orgCookieOptions } from "../public-origin";
import { PORTAL_ROLE_COOKIE } from "../portal-role";
import { selectLinePortal } from "./portal";
import { readLineConfig } from "./config";
import { resolveLocalLineSecret } from "./secrets";
import { createLineCodeExchange } from "./oauth-exchange";
import type { SecretResolver } from "./webhook";
import { randomBytes } from "node:crypto";
import { JoinByEmailError, LineError, lineHash, rejectLine, type LinePersona } from "./login-token";
import { LineTermsError, requireShownTerms } from "./line-terms";
import { acceptLineLink, callbackLineLogin, createLineFlow, exchangeLineSession, flowOn, lineTransaction,
 inviteJoinViewOn, restartInviteJoin, listLineLinks, revokeLineIdentity, startLineLogin, pageAnswerAge, reportFriendship, preparePhoneLogin, recoverPhoneInvite, randomProof, stepUpLine, unlinkLine, type BrowserProof, type LineCodeExchange } from "./login-link";

export { LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE, LINE_JOIN_RECOVERY_COOKIE, LINE_PKCE_COOKIE };
export const privateHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
export function cookie(request: Request, key: string) {
 const name = cookieName(key);
 const parts = (request.headers.get("cookie") ?? "").split(";").map(p => p.trim());
 const values = parts.filter(p => p.startsWith(`${name}=`));
 if (values.length !== 1) return undefined;
 try { return decodeURIComponent(values[0].slice(name.length + 1)); } catch { return undefined; }
}
export function browserProof(request: Request, recoverJoin = false, slot?: string): BrowserProof {
 const names = slot ? phoneCookieNames(slot) : null;
 let browser = names ? cookie(request, names.browser) : cookie(request, LINE_BROWSER_COOKIE);
 let csrf = names ? cookie(request, names.csrf) : cookie(request, LINE_CSRF_COOKIE);
 if (!slot && !browser && !csrf && recoverJoin) {
  const saved = cookie(request, LINE_JOIN_RECOVERY_COOKIE);
  if (saved && /^[\w-]{43}\.[\w-]{43}$/.test(saved)) [browser, csrf] = saved.split(".");
 }
 if (!browser || !csrf || !/^[\w-]{43}$/.test(browser) || !/^[\w-]{43}$/.test(csrf)) rejectLine(403, "csrf");
 return slot ? { browser, csrf, phoneSlot: slot } : { browser, csrf };
}
export function lineCookie(response: NextResponse, key: string, value: string, httpOnly = true, maxAge = 300) {
 response.cookies.set(cookieName(key), value, { secure: true, httpOnly, sameSite: "lax", path: "/", maxAge });
}
/** Proof survives the 15-minute operation only to render/restart its still-valid invitation. */
export function joinRecoveryCookie(res: NextResponse, proof: BrowserProof) {
 lineCookie(res, LINE_JOIN_RECOVERY_COOKIE, `${proof.browser}.${proof.csrf}`, true, 1800);
}
type PortalScope = { orgId: string; persona: LinePersona; keepCompany?: string };
function response(body: unknown, status = 200, token?: string, scope?: PortalScope) {
 const res = NextResponse.json(body, { status, headers: privateHeaders });
 if (token) { const c = sessionCookie(token, false); res.cookies.set(c.name, c.value, { ...c.options, secure: true }); }
 if (scope) portalCookies(res, scope);
 return res;
}
function portalCookies(res: NextResponse, scope: PortalScope) {
 const options = { secure: true, httpOnly: true, sameSite: "lax" as const, path: "/" };
 res.cookies.set(cookieName(PORTAL_ROLE_COOKIE), scope.persona, options);
 res.cookies.set(cookieName(ORG_COOKIE), scope.keepCompany ?? scope.orgId, { ...orgCookieOptions(), secure: true });
 if (scope.keepCompany) return;
 // In the picker's own scope (actionPickLease), so that no other company's lease stays chosen.
 res.cookies.set(cookieName(LEASE_COOKIE), "", { ...appCookieOptions({ maxAge: 0 }), secure: true });
}
/** The company the next page would open. With two cookies of one name that is the last, as Next reads them. */
function rememberedCompany(request: Request) {
 const name = `${cookieName(ORG_COOKIE)}=`;
 return (request.headers.get("cookie") ?? "").split(";").map(part => part.trim()).filter(part => part.startsWith(name)).at(-1)?.slice(name.length);
}
export async function lineResponse(work: () => Promise<Response>) {
 try { return await work(); }
 // Not "invalid": the page would sign out of LINE for a fault that passes by itself.
 catch (error) { return error instanceof LineError && !error.unchecked ? response({ error: error.code, ...(["contact_company", "cannot_join", "staff_account", "staff_line"].includes(error.code) && error.company ? { company: error.company } : {}), ...(error.linked ? { linked: true } : {}), ...(error instanceof LineTermsError ? { terms: error.terms } : {}) }, error.status) : response({ error: "line_unavailable" }, 503); }
}
export function envGate() { if (!readLineConfig().platformEnabled) rejectLine(404, "not_found"); }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export async function body(request: Request) {
 if (!request.headers.get("content-type")?.startsWith("application/json")) rejectLine(400, "invalid_request");
 const raw = await request.text();
 if (raw.length > 16000) rejectLine(400, "invalid_request");
 let value: Record<string, unknown>;
 try { value = JSON.parse(raw); } catch { return rejectLine(400, "invalid_request"); }
 if (!value || typeof value !== "object" || Array.isArray(value)) rejectLine(400, "invalid_request");
 for (const [key, val] of Object.entries(value)) {
  if (typeof val !== "string" || val.length > (key === "idToken" ? 8192 : 1000)) rejectLine(400, "invalid_request");
  if (["orgId", "contactId", "identityId"].includes(key) && !uuid.test(val)) rejectLine(400, "invalid_request");
 }
 return value as Record<string, string>;
}
export function csrfCheck(request: Request, proof: BrowserProof, csrf: string | undefined) {
 if (request.headers.get("origin") !== new URL(request.url).origin || !csrf || csrf !== proof.csrf
  || (request.headers.get("sec-fetch-site") && !["same-origin", "none"].includes(request.headers.get("sec-fetch-site")!))) rejectLine(403, "csrf");
}
/** JSON flow admission: browser proof and same-origin CSRF precede minting. */
export async function createFlowForRequest(request: Request, b: Record<string, string>) {
 const proof = browserProof(request);
 if (!["login", "invite", "bind", "unlink"].includes(b.purpose)) rejectLine(400, "invalid_request");
 if (b.persona && !["tenant", "owner", "vendor"].includes(b.persona)) rejectLine(400, "invalid_request");
 csrfCheck(request, proof, b.csrf);
 const result = await createLineFlow({ ...b, purpose: b.purpose as "login" | "invite" | "bind" | "unlink",
  persona: b.persona as LinePersona, sessionToken: cookie(request, SESSION_COOKIE) }, proof);
 return { result, proof };
}
function auth(request: Request, input: Record<string, string> = {}) {
 return { sessionToken: cookie(request, SESSION_COOKIE), email: input.email, password: input.password, secondFactor: input.secondFactor };
}
function meta(request: Request) { return { ua: request.headers.get("user-agent"), ip: null }; }
type LineHandlerDeps = { resolveSecret?: SecretResolver; exchangeCode?: LineCodeExchange; sendJoinMail?: typeof import("../mail").sendMail };
function phoneSlots(request: Request) {
 const prefix = phoneReturnPrefix();
 return (request.headers.get("cookie") ?? "").split(";").map(pair => pair.trim().split("=")[0])
  .filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length)).filter(slot => /^[a-f0-9]{24}$/.test(slot));
}
/** PLT-75. The stable pair preserves browser admission limits. Snapshot it per attempt
 * so even two concurrent first visits (neither had cookies) can finish independently. */
async function prepareInvite(request: Request, b: Record<string, string>) {
 const origin = new URL(request.url).origin;
 if (b.purpose !== "invite" || !phoneOutsideLine(request.headers.get("user-agent") ?? "")
  || !/^[\w-]{43}$/.test(b.inviteToken) || (b.retry !== undefined && b.retry !== "true")
  || Object.keys(b).some(k => !["purpose", "inviteToken", "handoff", "csrf", "retry", "again"].includes(k))) rejectLine(400, "invalid_request");
 // PLT-76-AC11: only the window LINE moved to, or one that came from its card, may start the second trip.
 const from = b.again === undefined ? undefined : phoneAlias.exec(b.again)?.[1];
 if (b.again !== undefined) {
  if (!from) rejectLine(400, "invalid_request");
  const card = openPhoneReturn(from, cookie(request, phoneCookieNames(from).recovery));
  if (!card?.trip || card.token !== b.inviteToken) rejectLine(410, "flow_expired");
 }
 const browser = cookie(request, LINE_BROWSER_COOKIE), csrf = cookie(request, LINE_CSRF_COOKIE);
 let proof: BrowserProof;
 if (browser && csrf) {
  proof = browserProof(request);
  csrfCheck(request, proof, b.csrf);
 } else {
  // Fresh same-origin JSON only, never restore a missing proof for an existing flow.
  if (b.csrf !== (csrf ?? "") || request.headers.get("origin") !== origin
   || (request.headers.get("sec-fetch-site") && !["same-origin", "none"].includes(request.headers.get("sec-fetch-site")!))) rejectLine(403, "csrf");
  proof = { browser: randomProof(), csrf: randomProof() };
 }
 const prepared = await preparePhoneLogin(b.inviteToken, proof, origin, b.retry === "true", from !== undefined,
  request.headers.get(knownPermissionsHeader) === "profile");
 const slot = phoneSlot(prepared.state), names = phoneCookieNames(slot);
 const res = response({ url: prepared.url, expiresIn: prepared.cookieMaxAge }, 201);
 // Keep the newest previous tab. Cookie header order and recovery renewals do not indicate mint order.
 const previous = [];
 for (const prior of phoneSlots(request)) {
  if (prior === from) continue; // the page being shown
  const old = phoneCookieNames(prior);
  const saved = openPhoneReturn(prior, cookie(request, old.recovery));
  if (saved?.token === b.inviteToken) previous.push({ names: old, created: saved.created });
 }
 previous.sort((a, b) => b.created - a.created);
 for (const old of previous.slice(1)) {
  for (const key of Object.values(old.names)) lineCookie(res, key, "", key !== old.names.csrf, 0);
 }
 const ttl = prepared.cookieMaxAge;
 lineCookie(res, LINE_BROWSER_COOKIE, proof.browser, true, ttl);
 lineCookie(res, LINE_CSRF_COOKIE, proof.csrf, false, ttl);
 lineCookie(res, names.browser, proof.browser, true, ttl);
 lineCookie(res, names.csrf, proof.csrf, false, ttl);
 lineCookie(res, names.flow, prepared.flow, true, ttl);
 lineCookie(res, names.pkce, prepared.verifier, true, ttl);
 lineCookie(res, names.recovery, prepared.recovery, true, phoneReturnSeconds);
 return res;
}

/** PLT-76-AC11. The boxes of the one card, for the attempt its button leads to. Nothing is recorded here. */
async function tickInvite(request: Request, b: Record<string, string>) {
 if (b.purpose !== "invite" || !phoneState.test(b.state ?? "") || !["true", "false"].includes(b.agreed)
  || Object.keys(b).some(k => !["purpose", "handoff", "state", "agreed", "shownTerms", "csrf"].includes(k))) rejectLine(400, "invalid_request");
 const slot = phoneSlot(b.state), names = phoneCookieNames(slot), proof = browserProof(request, false, slot);
 csrfCheck(request, proof, b.csrf);
 const card = openPhoneReturn(slot, cookie(request, names.recovery));
 if (card?.trip !== 2) rejectLine(403, "csrf");
 const agreed = b.agreed === "true";
 if (agreed) {
  await requireShownTerms(b.shownTerms);
  await lineTransaction(async c => {
   if ((await flowOn(c, cookie(request, names.flow) ?? "", proof)).verified_hash) rejectLine(409, "already_consumed");
  });
 }
 const res = response({ agreed });
 lineCookie(res, names.ticks, agreed ? sealPhoneTicks(slot, card.token, b.shownTerms) : "", true, agreed ? phoneTicksSeconds : 0);
 return res;
}
/** Ticks this window may still use: same attempt, same invitation, under 15 minutes old. Whether their texts are still
 * the served ones is for the caller: the page asks again, the join refuses. */
export function phoneTicks(request: Request, slot: string) {
 const names = phoneCookieNames(slot), card = openPhoneReturn(slot, cookie(request, names.recovery));
 const ticks = openPhoneTicks(slot, cookie(request, names.ticks));
 return card?.trip === 2 && ticks?.invite === lineHash(card.token) ? ticks : null;
}

/** The address is opened as a page. */
function opensPage(request: Request) {
 const mode = request.headers.get("sec-fetch-mode"), dest = request.headers.get("sec-fetch-dest");
 return request.method === "GET" && (request.headers.get("accept") ?? "").includes("text/html")
  && (!mode || mode === "navigate") && (!dest || dest === "document");
}
/** Loaded ahead of a visit that may never happen. */
function loadsAhead(request: Request) {
 return ["sec-purpose", "purpose", "x-purpose", "x-moz"].some(name => /prefetch|prerender|preview/i.test(request.headers.get(name) ?? ""));
}
function unfinishedReturn(origin: string) {
 return new NextResponse(null, { status: 303, headers: { ...privateHeaders, Location: new URL(phoneReturnFallback, origin).toString() } });
}

async function phoneCallback(request: Request, url: URL, resolve: SecretResolver, exchange: LineCodeExchange) {
 const state = url.searchParams.get("state") ?? "";
 // PLT-75-AC7: a missing, damaged or other journey's state never opens an invitation this browser happens to
 // hold. The ordinary route decides: the neutral page for a person, an error for a script.
 if (!phoneState.test(state)) return null;
 const slot = phoneSlot(state), names = phoneCookieNames(slot);
 const redirect = (path: string) => new NextResponse(null, { status: 303, headers: {
  ...privateHeaders, Location: new URL(path, url.origin).toString(),
 } });
 const single = url.searchParams.getAll("state").length === 1;
 if (!phoneSlots(request).includes(slot)) {
  // Absence is stricter than failure to decode. Partial, empty or duplicated
  // proof must never downgrade a bound callback into an invitation transfer.
  const present = (request.headers.get("cookie") ?? "").split(";").map(pair => pair.split("=")[0].trim());
  if (Object.values(names).some(name => present.includes(name))) return redirect(phoneLoginFailure);
  // Continuing here closes the earlier attempt, so it waits for a page visit. Anything else changes nothing.
  if (!opensPage(request) || loadsAhead(request) || !single || url.searchParams.has("error")) return redirect(phoneReturnFallback);
  try {
   const token = await recoverPhoneInvite(state);
   if (!token) return redirect(phoneReturnFallback);
   const res = redirect("/accept/line-" + slot + "?line=again");
   lineCookie(res, names.recovery, sealPhoneReturn(slot, token, Date.now(), 1), true, phoneReturnSeconds);
   return res;
  } catch { return redirect(phoneReturnFallback); }
 }
 const invited = openPhoneReturn(slot, cookie(request, names.recovery));
 if (!invited) return redirect(phoneLoginFailure);
 // PLT-76-AC11: a second trip that ends too late goes to the neutral page, never back to the card.
 const card = invited.trip === 2;
 const back = card ? phoneReturnFallback : "/accept/line-" + slot;
 const failed = "/accept/line-" + slot + "?line=incomplete";
 const flow = cookie(request, names.flow);
 if (!flow) return redirect(!single ? phoneReturnFallback : invited.trip === 1 ? back + "?line=again" : back);
 // Any website can open this address in the person's browser. A repeated state is not LINE's answer: go back
 // without charging, or that site could use up the invitation's attempts.
 if (!single) return redirect(failed);
 const codes = url.searchParams.getAll("code");
 const finish = (path: string) => {
  const res = redirect(path);
  lineCookie(res, names.pkce, "", true, 0);
  if (card && !path.startsWith("/liff?")) lineCookie(res, names.ticks, "", true, 0);
  return res;
 };
 try {
  // Missing or malformed proof can count against this flow but cannot authenticate.
  let proof: BrowserProof;
  try { proof = browserProof(request, false, slot); }
  catch { proof = { browser: "", csrf: "", phoneSlot: slot }; }
  const verifier = cookie(request, names.pkce) ?? "";
  const result = await callbackLineLogin({ flow, state: codes.length <= 1 ? state : "", verifier, origin: url.origin,
   code: codes[0], error: url.searchParams.has("error") ? "cancelled" : undefined },
   proof, resolve, exchange, meta(request), auth(request));
  if (result.next === "/liff?join=" + slot) {
   const res = finish(result.next);
   if (!("cookieMaxAge" in result && result.cookieMaxAge)) return res;
   lineCookie(res, names.browser, proof.browser, true, result.cookieMaxAge);
   lineCookie(res, names.csrf, proof.csrf, false, result.cookieMaxAge);
   lineCookie(res, names.flow, flow, true, result.cookieMaxAge);
   if ("subject" in result && result.subject) lineCookie(res, names.subject, result.subject, true, result.cookieMaxAge);
   lineCookie(res, names.recovery, sealPhoneReturn(slot, invited.token, invited.created, invited.trip), true, phoneReturnSeconds);
   return res;
  }
 } catch (error) {
  if (error instanceof LineError && ["flow_expired", "already_consumed", "invite_expired", "not_found", "contact_company"].includes(error.code)) return finish(back);
 }
 return finish(failed);
}

/** GET entrypoints cannot reach consent writers; keep the factory separate from POST binding. */
export function createLineReadHandlers(deps: LineHandlerDeps = {}) {
 const resolve = deps.resolveSecret ?? resolveLocalLineSecret;
 const exchange = deps.exchangeCode ?? (async () => rejectLine(503, "line_unavailable"));
 return {
  start: (request: Request) => lineResponse(async () => {
   envGate(); const url = new URL(request.url), proof = browserProof(request), handle = url.searchParams.get("flow") ?? "";
   const result = await startLineLogin(handle, proof, url.origin);
   const res = new NextResponse(null, { status: 302, headers: { ...privateHeaders, Location: result.url } });
   lineCookie(res, LINE_FLOW_COOKIE, handle, true, result.cookieMaxAge); lineCookie(res, LINE_PKCE_COOKIE, result.verifier, true, result.cookieMaxAge);
   // Recovery is explicitly authorized by the effective flagged tenant-invite decision.
   if (result.joinRecovery && result.cookieMaxAge) { joinRecoveryCookie(res, proof); lineCookie(res, LINE_BROWSER_COOKIE, proof.browser, true, result.cookieMaxAge); lineCookie(res, LINE_CSRF_COOKIE, proof.csrf, false, result.cookieMaxAge); }
   return res;
  }),
  callback: (request: Request) => lineResponse(async () => {
   envGate(); const url = new URL(request.url);
   const phone = await phoneCallback(request, url, resolve, exchange);
   if (phone) return phone;
   // PLT-75-AC7. LINE may answer in another browser for every journey. A person then gets the neutral page;
   // scripts keep the error. Nothing is looked up, charged or explained before this browser's proof is complete.
   const held = [cookie(request, LINE_BROWSER_COOKIE), cookie(request, LINE_CSRF_COOKIE),
    cookie(request, LINE_FLOW_COOKIE), cookie(request, LINE_PKCE_COOKIE)];
   if (opensPage(request) && !held.every(value => /^[\w-]{43}$/.test(value ?? ""))) return unfinishedReturn(url.origin);
   const proof = browserProof(request);
   const result = await (async (): Promise<Awaited<ReturnType<typeof callbackLineLogin>>> => {
    try {
     const result = await callbackLineLogin({ flow: cookie(request, LINE_FLOW_COOKIE) ?? "", state: url.searchParams.get("state") ?? "",
      verifier: cookie(request, LINE_PKCE_COOKIE) ?? "", code: url.searchParams.get("code") ?? undefined,
      error: url.searchParams.get("error") ?? undefined, origin: url.origin }, proof, resolve, exchange, meta(request), auth(request));
     return result;
    } catch (error) {
     // Only a proof-bound B101 flow may recover to V-LINK; foreign/legacy flows keep their exact error contract.
     let match: Awaited<ReturnType<typeof vendorMatchContextOn>>;
     try { match = await lineTransaction(c => vendorMatchContextOn(c, cookie(request, LINE_FLOW_COOKIE) ?? "", proof, true)); }
     catch { throw error; }
     // VEN-33: somebody who came from a job goes back to it.
     return { next: match.purpose && match.jobToken ? `${match.back}?line=error` : "/v/link?error=1" };
    }
   })();
   const res = new NextResponse(null, { status: 303, headers: { ...privateHeaders, Location: new URL(result.next, url.origin).toString() } });
   if ("token" in result && result.token) { const co = sessionCookie(result.token, false); res.cookies.set(co.name, co.value, { ...co.options, secure: true }); }
   // A vendor job claim (B-035) is not an account session and sets no portal preferences.
   if ("jobClaim" in result) lineCookie(res, LINE_JOB_COOKIE, result.jobClaim);
   if ("orgId" in result && result.orgId && result.persona) portalCookies(res, { orgId: result.orgId, persona: result.persona });
   if ("subject" in result && result.subject) lineCookie(res, LINE_SUBJECT_COOKIE, result.subject, true, 900);
   if ("cookieMaxAge" in result && result.cookieMaxAge) {
    lineCookie(res, LINE_BROWSER_COOKIE, proof.browser, true, result.cookieMaxAge); lineCookie(res, LINE_CSRF_COOKIE, proof.csrf, false, result.cookieMaxAge);
    lineCookie(res, LINE_FLOW_COOKIE, cookie(request, LINE_FLOW_COOKIE)!, true, result.cookieMaxAge);
   }
   res.cookies.set(cookieName(LINE_PKCE_COOKIE), "", { path: "/", maxAge: 0 }); return res;
  }),
  links: (request: Request) => lineResponse(async () => { envGate(); return response(await listLineLinks(cookie(request, SESSION_COOKIE))); }),
 };
}

export function createLineHandlers(deps: LineHandlerDeps = {}) {
 const resolve = deps.resolveSecret ?? resolveLocalLineSecret;
 return {
  ...createLineReadHandlers(deps),
  portal: (request: Request) => lineResponse(async () => {
   envGate(); const b = await body(request);
   if (!b.orgId || !["tenant", "owner", "vendor"].includes(b.persona)) rejectLine(400, "invalid_request");
   const scope = { orgId: b.orgId, persona: b.persona as LinePersona };
   // Match flow endpoints: a disabled portal is absent even without browser cookies.
   await lineTransaction(async c => {
    if (!(await c.query("SELECT app.b033_portal_enabled($1,$2) enabled", [scope.orgId, scope.persona])).rows[0].enabled) rejectLine(404, "not_found");
   });
   csrfCheck(request, browserProof(request), b.csrf);
   const result = await selectLinePortal(cookie(request, SESSION_COOKIE), scope);
   return response(result, 200, undefined, scope);
  }),
  reauth: (request: Request) => lineResponse(async () => {
   envGate(); const b = await body(request), proof = browserProof(request);
   if (!b.orgId || !["tenant", "owner", "vendor"].includes(b.persona)) rejectLine(400, "invalid_request");
   csrfCheck(request, proof, b.csrf);
   return response(await stepUpLine({ ...auth(request, b), orgId: b.orgId, persona: b.persona as LinePersona }));
  }),
  flows: (request: Request) => lineResponse(async () => {
   envGate(); const b = await body(request);
   if (b.handoff === "authorize") return prepareInvite(request, b);
   if (b.handoff === "agree") return tickInvite(request, b);
   const { result, proof } = await createFlowForRequest(request, b);
   if (result.handoffUrl) return response({ handoffUrl: result.handoffUrl }, 201);
   const res = response({ flow: result.flow, expiresAt: result.expiresAt, liffUrl: buildLiffFlowPath(result.persona, result.flow, result.mode) }, 201);
   // Recovery is explicitly authorized by the effective flagged tenant-invite decision.
   if (result.joinRecovery && result.cookieMaxAge) { joinRecoveryCookie(res, proof); lineCookie(res, LINE_BROWSER_COOKIE, proof.browser, true, result.cookieMaxAge); lineCookie(res, LINE_CSRF_COOKIE, proof.csrf, false, result.cookieMaxAge); }
   return res;
  }),
  session: (request: Request) => lineResponse(async () => {
   envGate(); const b = await body(request), proof = browserProof(request);
   await lineTransaction(c => flowOn(c, b.flow ?? "", proof)); // portal OFF precedes CSRF and all writes
   csrfCheck(request, proof, b.csrf);
   const result = await exchangeLineSession(b.flow ?? "", proof, b.idToken ?? "", resolve, meta(request), auth(request, b));
   if ("jobClaim" in result) { const res = response({ next: result.next }); lineCookie(res, LINE_JOB_COOKIE, result.jobClaim); return res; }
   return "token" in result && result.token ? response({ next: result.next }, 200, result.token, result) : response(result);
  }),
  /** PLT-55. Always the same answer: the page has nothing to do with it, and joining or signing in never depends on it. */
  friendship: (request: Request) => lineResponse(async () => {
   envGate(); const b = await body(request), proof = browserProof(request); csrfCheck(request, proof, b.csrf);
   if (!["true", "false"].includes(b.friend) || Object.keys(b).some(k => !["flow", "idToken", "friend", "age", "csrf"].includes(k))) rejectLine(400, "invalid_request");
   const age = pageAnswerAge(b.age);
   if (age !== null) await reportFriendship(b.flow ?? "", proof, b.idToken ?? "", b.friend === "true", age, resolve);
   return response({ status: "ok" });
  }),
  bind: (request: Request) => link(request, "bind"),
  accept: async (request: Request) => {
   const res = await link(request, "invite");
   // PLT-76-AC11: ticks serve one join. Any answer uses them up, so a reload never joins by itself again.
   for (const slot of phoneSlots(request)) {
    const { ticks } = phoneCookieNames(slot);
    if (cookie(request, ticks) !== undefined) lineCookie(res as NextResponse, ticks, "", true, 0);
   }
   return res;
  },
  unlink: (request: Request, id: string) => lineResponse(async () => {
   envGate(); const b = await body(request), proof = browserProof(request); csrfCheck(request, proof, b.csrf);
   if (!uuid.test(id)) rejectLine(404, "not_found");
   return response(await unlinkLine(id, cookie(request, SESSION_COOKIE), b.reason ?? ""));
  }),
  revoke: (request: Request) => lineResponse(async () => {
   envGate(); const b = await body(request), proof = browserProof(request); csrfCheck(request, proof, b.csrf);
   return response(await revokeLineIdentity(cookie(request, SESSION_COOKIE), b.identityId));
  }),
 };
 /** PLT-59-AC10: the sentence and the way to the same invitation. A page inside LINE gets the invitation's private address with this
  * answer, the way an invitation opened on a phone keeps its own: sealed in a cookie, never in the answer. */
 function emailWay(error: JoinByEmailError, own?: string) {
  const slot = own ?? randomBytes(12).toString("hex");
  const res = response({ error: error.code, company: error.company, ...(own || error.invite ? { way: "line-" + slot } : {}) }, error.status);
  if (!own && error.invite) lineCookie(res, phoneCookieNames(slot).recovery, sealPhoneReturn(slot, error.invite), true, phoneReturnSeconds);
  return res;
 }
 /** PLT-74-AC9: whoever connects LINE sees it on their notifications page, where the company has one. */
 async function notificationsShowOn(request: Request, bound: { orgId: string; persona: LinePersona }) {
  if (bound.persona === "vendor") return false;
  const { admitNotificationPreferences } = await import("../notification-preferences");
  const identity = await admitNotificationPreferences(request).catch(() => null);
  return identity?.orgId === bound.orgId && identity.persona === bound.persona;
 }
 function link(request: Request, purpose: "bind" | "invite") {
  return lineResponse(async () => {
   envGate(); const b = await body(request);
   const slot = purpose === "invite" ? phoneAlias.exec(b.flow)?.[1] : undefined;
   const proof = browserProof(request, purpose === "invite" && b.emailAction === "restart", slot);
   if (slot) {
    if (b.emailAction === "restart" || b.idToken) rejectLine(400, "invalid_request");
    b.flow = cookie(request, phoneCookieNames(slot).flow) ?? "";
   }
   if (b.ticked !== undefined && (!slot || b.ticked !== "true" || Object.keys(b).some(k => !["flow", "ticked", "csrf"].includes(k)))) rejectLine(400, "invalid_request");
   await lineTransaction(c => flowOn(c, b.flow ?? "", proof, false, purpose === "invite" && b.emailAction === "restart")); csrfCheck(request, proof, b.csrf);
   if (purpose === "invite" && b.emailAction) {
    if (b.emailAction === "restart") {
     const restarted = await restartInviteJoin(b.flow ?? "", proof);
     const res = response(restarted); joinRecoveryCookie(res, proof);
     lineCookie(res, LINE_BROWSER_COOKIE, proof.browser, true, 900); lineCookie(res, LINE_CSRF_COOKIE, proof.csrf, false, 900);
     return res;
    }
    if (!["send", "view"].includes(b.emailAction)) rejectLine(400, "invalid_request");
    const view = b.emailAction === "send" ? await sendInviteEmailCode(b.flow ?? "", proof, deps.sendJoinMail) : await lineTransaction(async c => {
     const f = await flowOn(c, b.flow ?? "", proof);
     const join = await inviteJoinViewOn(c, b.flow ?? "", proof);
     const company = (await c.query("SELECT name FROM organizations WHERE id=$1", [f.org_id])).rows[0].name;
     if (join.joinContactCompany) rejectLine(409, "contact_company", company);
     if (!join.emailCode) rejectLine(404, "not_found");
     return { ...join, persona: f.persona, verified: true, company };
    });
    if (b.emailError === "send_locked" && view.emailCode?.resendBlocked) view.emailCode.state = "send_locked";
    return response({ emailCode: view.emailCode, panel: inviteJoinPanel(view, cookie(request, "condola_locale") === "en" ? "en" : "zh-TW") });
   }
   // The consent of the one card comes from its sealed ticks, never from the body.
   const ticks = slot && b.ticked ? phoneTicks(request, slot) : undefined;
   if (ticks === null) rejectLine(403, "consent_required");
   // Never from the body: only LINE's own answer to this browser sets this cookie.
   const subject = slot ? phoneCookieNames(slot).subject : cookieName(LINE_SUBJECT_COOKIE), sealedSubject = cookie(request, subject);
   const result = await acceptLineLink({ ...b, flow: b.flow ?? "", ...auth(request, b), sealedSubject,
    ...(ticks ? { consentTextKey: "line.binding.v1", portalConsent: "true" } : {}) }, proof, resolve, meta(request), purpose, ticks)
    .catch((error: unknown) => { if (error instanceof JoinByEmailError) return error; throw error; });
   if (result instanceof JoinByEmailError) return emailWay(result, slot);
   // Joining as an owner or tenant leaves a person who works at the remembered company there, as an Email join does.
   // The company is written again, so that a browser with two copies ends with the one it opens.
   const remembered = rememberedCompany(request);
   const keepCompany = purpose === "invite" && result.persona !== "vendor" && remembered !== result.orgId
    && await staysAtStaffCompany(result.token, remembered) ? remembered : undefined;
   const res = response(purpose === "bind" ? { linkId: result.linkId, status: result.status, ...(await notificationsShowOn(request, result) ? { next: result.persona === "owner" ? "/o/notifications" : "/t/notifications" } : {}) } : { next: result.next, linkId: result.linkId }, 200, result.token, { ...result, keepCompany });
   if (sealedSubject !== undefined) lineCookie(res, subject, "", true, 0);
   if (slot) {
    const names = phoneCookieNames(slot);
    for (const key of Object.values(names)) lineCookie(res, key, "", key !== names.csrf, 0);
   }
   if (result.joined) res.cookies.set(cookieName(LINE_JOINED_COOKIE), result.orgId, { secure: true, httpOnly: false, sameSite: "lax", path: "/", maxAge: 900 });
   return res;
  });
 }
}
export const lineReadHandlers = createLineReadHandlers({ exchangeCode: createLineCodeExchange() });
export const lineHandlers = createLineHandlers({ exchangeCode: createLineCodeExchange() });
