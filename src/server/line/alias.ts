import { NextResponse } from "next/server";
import { createLiffBootstrap } from "./bootstrap";
import { createUnifiedLiffHandlers, unifiedEntryAdmission } from "./entry";
import { readLineConfig } from "./config";
import { channelOn, flowOn, lineTransaction } from "./login-link";
import { browserProof, lineResponse, privateHeaders } from "./login-routes";
import { parseLiffSelectors } from "./liff-url";
import { LineError, type LinePersona } from "./login-token";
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
  // Old registered IDs initialize at their own endpoint; restored routing is read afterward.
  if ([...url.searchParams.keys()].some(key => key.startsWith("liff."))) return createUnifiedLiffHandlers({ admission: async () => admission, legacyPersona: persona }).GET(request);
  let route;
  try { route = parseLiffSelectors(url.search, persona); }
  catch (error) {
   if (!url.search) return old(request); // Historical generic fixed-persona fallback.
   throw error;
  }
  if (route.kind === "bare") return old(request);
  const mode = await lineTransaction(async c => {
   const org = route.kind === "flow" ? (await flowOn(c, route.flow, browserProof(request))).org_id : route.org;
   if (route.kind === "flow" && (await flowOn(c, route.flow, browserProof(request))).persona !== persona) throw new LineError(404, "not_found");
   return (await channelOn(c, org, persona)).mode;
  }).catch(error => {
   if (route.kind === "flow" && error instanceof LineError && [401,403,409,410].includes(error.status)) return "lost" as const;
   throw error;
  });
  if (mode === "lost") return new NextResponse(null, { status: 303, headers: { ...privateHeaders, Location: "/login" } });
  if (mode !== "unified") return old(request);
  const params = new URLSearchParams(url.search); params.set("portal", persona);
  return new NextResponse(null, { status: 303, headers: { ...privateHeaders, Location: `/liff?${params}` } });
 });
}
