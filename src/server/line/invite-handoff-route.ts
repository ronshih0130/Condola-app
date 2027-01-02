import { NextResponse } from "next/server";
import { unifiedEntryAdmission, type EntryAdmission } from "./entry";
import { handoffHash, handoffScopesOn, redeemLiffHandoff } from "./invite-handoff";
import { inviteJoinPanel } from "./invite-join-panel";
import { joinLookOn, lineTransaction, randomProof, type BrowserProof } from "./login-link";
import { body, browserProof, cookie, csrfCheck, joinRecoveryCookie, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, lineCookie, lineResponse, privateHeaders } from "./login-routes";
import { rejectLine } from "./login-token";
import { resolveLocalLineSecret } from "./secrets";
import type { SecretResolver } from "./webhook";

export function createHandoffRedeemHandler(deps: { admission?: typeof unifiedEntryAdmission; resolve?: SecretResolver; enabled?: (admission: EntryAdmission) => Promise<boolean> } = {}) {
 return (request: Request) => lineResponse(async () => {
  const admission = await (deps.admission ?? unifiedEntryAdmission)().catch(() => null);
  const enabled = deps.enabled ?? (async (value: EntryAdmission) => (await lineTransaction(c => handoffScopesOn(c, value))).length > 0);
  if (!admission || !await enabled(admission).catch(() => false)) rejectLine(404, "not_found");
  const b = await body(request);
  if (Object.keys(b).some(key => !["code", "idToken", "csrf", "restart"].includes(key)) || (b.restart !== undefined && b.restart !== "true")) rejectLine(400, "invalid_request");
  let proof: BrowserProof, fresh = false;
  try { proof = browserProof(request, b.restart === "true"); } catch {
   // Same fresh-entry admission as /api/line/entry: no existing proof or flow is recovered.
   if (b.restart || b.csrf !== "" || request.headers.get("origin") !== new URL(request.url).origin
    || (request.headers.get("sec-fetch-site") && !["same-origin", "none"].includes(request.headers.get("sec-fetch-site")!))) rejectLine(403, "csrf");
   proof = { browser: randomProof(), csrf: randomProof() }; fresh = true;
  }
  if (!fresh) csrfCheck(request, proof, b.csrf);
  // Redemption commits durable admission before LINE verification or history access.
  const result = await redeemLiffHandoff({ code: b.code ?? "", idToken: b.idToken ?? "", restart: b.restart === "true" }, proof, admission, deps.resolve ?? resolveLocalLineSecret);
  const look = result.kind === "expired" ? await lineTransaction(c => joinLookOn(c, handoffHash(b.code ?? ""))).catch(() => ({})) : {};
  const response = NextResponse.json(result.kind === "expired" || result.kind === "dead" ? {
   kind: result.kind, csrf: proof.csrf, restartAllowed: result.kind === "expired" && result.restartAllowed === true,
   panel: inviteJoinPanel(result.kind === "dead" ? { lineJoin: true, joinDead: true } : { lineJoin: true, joinExpired: true, company: result.company, ...look }, cookie(request, "condola_locale") === "en" ? "en" : "zh-TW"),
  } : result, { headers: privateHeaders });
  if (result.kind === "flow" || result.kind === "expired" || result.kind === "home") {
   lineCookie(response, LINE_BROWSER_COOKIE, proof.browser, true, 900);
   lineCookie(response, LINE_CSRF_COOKIE, proof.csrf, false, 900);
   if (result.kind === "flow" || result.kind === "expired") joinRecoveryCookie(response, proof);
  }
  return response;
 });
}
export const redeemHandoffHandler = createHandoffRedeemHandler();
