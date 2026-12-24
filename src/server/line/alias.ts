import { NextResponse } from "next/server";
import { createLiffBootstrap } from "./bootstrap";
import { createUnifiedLiffHandlers, unifiedEntryAdmission } from "./entry";
import { readLineConfig } from "./config";
import { channelOn, flowOn, lineTransaction } from "./login-link";
import { browserProof, lineResponse, privateHeaders } from "./login-routes";
import { LINE_REDIRECT_KEYS, LINE_UUID, parseLiffSelectors } from "./liff-url";
import { lineHash, LineError, type LinePersona } from "./login-token";
import { lineTenantCopy } from "../../i18n/line-tenant";

/** Known-persona metadata gate. No request getters, cookies or URL parsing while OFF. */
export async function legacyPortalAdmission(persona: LinePersona) {
 if (!readLineConfig().platformEnabled) return false;
 try { return await lineTransaction(async c => Boolean((await c.query("SELECT 1 FROM organizations WHERE app.b033_portal_enabled(id,$1) LIMIT 1", [persona])).rowCount)); }
 catch { return false; }
}
export function createLegacyLiffAlias(persona: LinePersona, deps: { admission?: typeof legacyPortalAdmission; unified?: typeof unifiedEntryAdmission; legacy?: ReturnType<typeof createLiffBootstrap> } = {}) {
 const old = deps.legacy ?? createLiffBootstrap(persona);
 return (request: Request) => lineResponse(async () => {
  if (!await (deps.admission ?? legacyPortalAdmission)(persona).catch(() => false)) return new NextResponse(`<a href="/login">${lineTenantCopy("zh-TW").fallback}</a>`, { status: 404, headers: { ...privateHeaders, "Content-Type": "text/html; charset=utf-8" } });
  const admission = await (deps.unified ?? unifiedEntryAdmission)().catch(() => null);
  if (!admission) return old(request);
  const url = new URL(request.url);
  if (url.searchParams.has("handoff")) throw new LineError(400, "invalid_request");
  // Resolve only the historical org/flow hint before selecting the parser. A rollout in
  // another org must not change legacy key tolerance or B-035 channel-before-proof order.
  const flow = url.searchParams.get("flow"), orgHint = url.searchParams.get("org");
  const sdkRedirect = [...url.searchParams.keys()].some(key => key.startsWith("liff.") || LINE_REDIRECT_KEYS.some(redirectKey => redirectKey === key));
  if (persona !== "vendor" && !url.searchParams.has("flow") && !url.searchParams.has("org") && !sdkRedirect) {
   parseLiffSelectors(url.search, persona);
   return new NextResponse(null, { status: 303, headers: { ...privateHeaders, Location: `/liff?portal=${persona}` } });
  }
  const unified = await lineTransaction(async c => {
   const org = flow ? (await c.query<{ org_id: string; persona: string; kind: string }>(
    "SELECT org_id,persona,kind FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(flow)])).rows[0] : null;
   if (flow && (!org || org.persona !== persona || org.kind === "esign_identity")) return false;
   const id = org?.org_id ?? orgHint;
   if (!id || !LINE_UUID.test(id)) return false;
   return (await c.query<{ enabled: boolean }>("SELECT app.b033_unified_enabled($1) AS enabled", [id])).rows[0]?.enabled === true;
  });
  if (!unified) {
   // An SDK primary or login redirect may have no restored org. Let the SDK initialize before forwarding.
   if (!flow && !orgHint && sdkRedirect)
    return createUnifiedLiffHandlers({ admission: async () => admission, legacyPersona: persona }).GET(request);
   return old(request);
  }
  if (sdkRedirect) return createUnifiedLiffHandlers({ admission: async () => admission, legacyPersona: persona }).GET(request);
  const route = parseLiffSelectors(url.search, persona);
  if (route.kind === "bare" || route.kind === "persona" || route.kind === "handoff") return old(request);
  const mode = await lineTransaction(async c => {
   if (route.kind === "portal") return (await channelOn(c, route.org, persona)).mode;
   // The vendor's channel gate must precede access to browser proof, just as in B-035.
   if (persona === "vendor") {
    const f = (await c.query<{ org_id: string }>("SELECT org_id FROM app.b033_line_flows WHERE flow_hash=$1", [lineHash(route.flow)])).rows[0];
    if (!f) throw new LineError(404, "not_found");
    await channelOn(c, f.org_id, persona);
   }
   const f = await flowOn(c, route.flow, browserProof(request));
   if (f.persona !== persona) throw new LineError(404, "not_found");
   return (await channelOn(c, f.org_id, persona)).mode;
  }).catch(error => {
   // The page itself shows the company's sentence (PLT-74-AC5).
   if (route.kind === "flow" && error instanceof LineError && error.code === "contact_company") return "unified" as const;
   if (route.kind === "flow" && error instanceof LineError && [401,403,409,410].includes(error.status)) return "lost" as const;
   throw error;
  });
  if (mode === "lost") return new NextResponse(null, { status: 303, headers: { ...privateHeaders, Location: "/login" } });
  if (mode !== "unified") return old(request);
  const params = new URLSearchParams(url.search);
  params.set("portal", persona);
  return new NextResponse(null, { status: 303, headers: { ...privateHeaders, Location: `/liff?${params}` } });
 });
}
