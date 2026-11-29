import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { Client } from "pg";
import { makeT, type Locale } from "../../i18n";
import { SESSION_COOKIE } from "../auth";
import { consentCoversCurrent, type StoredConsent } from "../consent";
import { ORG_COOKIE } from "../org-scope";
import { PORTAL_ROLE_COOKIE } from "../portal-role";
import { unifiedEntryAdmission, type BoundContext } from "./entry";
import { createLineFlow, lineTransaction, randomProof, sessionOn, type BrowserProof } from "./login-link";
import { body, browserProof, cookie, csrfCheck, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, lineCookie, lineResponse, privateHeaders } from "./login-routes";
import { lineHash, rejectLine } from "./login-token";
import { buildLiffFlowPath } from "./liff-url";
import { brandV2Enabled } from "../brand-v2";

export const LINE_EXTERNAL_COOKIE = "condola_line_external";
export type SwitchRow = { ref: string; label: string; unit?: string; current: boolean; staff: boolean; sample?: boolean };
type Scope = { org_id: string; persona: string; identity_id: string; user_id: string; company: string; unit?: string; staff: boolean; sample?: boolean };
export function switchReference(scope: Pick<Scope, "org_id" | "persona" | "identity_id">, proof: BrowserProof, session: string, at = Date.now()) {
 const expiry = Math.floor(at / 1000) + 300;
 const mac = createHmac("sha256", proof.browser).update(JSON.stringify([proof.csrf, lineHash(session), scope.identity_id, scope.org_id, scope.persona, expiry])).digest("hex");
 return `${expiry}.${mac}`;
}
export function switchReferenceMatches(ref: string, scope: Pick<Scope, "org_id" | "persona" | "identity_id">, proof: BrowserProof, session: string, now = Date.now()) {
 if (!/^\d{10}\.[a-f0-9]{64}$/.test(ref)) return false;
 const expiry = Number(ref.split(".")[0]);
 if (expiry * 1000 <= now || expiry * 1000 > now + 300_000) return false;
 const expected = switchReference(scope, proof, session, (expiry - 300) * 1000);
 return timingSafeEqual(Buffer.from(ref), Buffer.from(expected));
}
export const staffExternalProof = (proof: BrowserProof, session: string) => createHmac("sha256", proof.browser).update(`external:${lineHash(session)}:${proof.csrf}`).digest("hex");
async function switchContexts(c: Client, sessionToken: string, channelId: string) {
 const session = await sessionOn(c, sessionToken);
 if (!session) rejectLine(401, "reauth_required");
 const consent = (await c.query<StoredConsent>("SELECT accepted_at::text,terms_version,privacy_version,source FROM consents WHERE user_id=$1 ORDER BY recorded_at DESC,id DESC LIMIT 1", [session.user_id])).rows[0];
 if (!consentCoversCurrent(consent ?? null)) rejectLine(403, "consent_required");
 const identity = (await c.query<{ id: string; line_channel_id: string; provider_user_hash: string }>(`SELECT i.id,i.line_channel_id,i.provider_user_hash
  FROM app.b033_line_sessions ls JOIN app.b033_line_identities i ON i.id=ls.identity_id AND i.user_id=$2
  WHERE ls.session_id=$1 AND i.line_channel_id=$3 AND i.status='linked' AND i.unlinked_at IS NULL`, [session.id, session.user_id, channelId])).rows[0];
 if (!identity) rejectLine(404, "not_found");
 const bound = (await c.query<BoundContext>("SELECT * FROM app.b033_liff_bound($1,$2)", [identity.line_channel_id, identity.provider_user_hash])).rows;
 if (!bound.length) rejectLine(404, "not_found");
 const contexts: Scope[] = [];
 for (const ctx of bound) {
  // Company/unit labels are read only after session + consent + current LINE binding admission.
  const company = (await c.query("SELECT name FROM organizations WHERE id=$1", [ctx.org_id])).rows[0]?.name ?? "";
  const units = ctx.persona === "tenant" ? (await c.query<{ unit: string }>(`SELECT DISTINCT concat_ws(' ',p.name,u.label,r.label) unit
   FROM lease_parties lp JOIN contacts ct ON ct.org_id=lp.org_id AND ct.id=lp.contact_id AND ct.user_id=$2 AND ct.archived_at IS NULL
   JOIN leases l ON l.org_id=lp.org_id AND l.id=lp.lease_id JOIN properties p ON p.org_id=l.org_id AND p.id=l.property_id
   JOIN units u ON u.org_id=l.org_id AND u.id=l.unit_id LEFT JOIN rooms r ON r.org_id=l.org_id AND r.id=l.target_room_id
   WHERE lp.org_id=$1 AND lp.role IN ('primary','co_tenant') AND l.status='active' ORDER BY unit`, [ctx.org_id, session.user_id])).rows.map(row => row.unit).join(" / ") : undefined;
  contexts.push({ ...ctx, company, unit: units, staff: false });
 }
 const staff = (await c.query<{ org_id: string; persona: string; company: string; sample_allowed: boolean }>(`SELECT m.org_id,m.role::text persona,o.name company,
  (m.role IN ('admin','manager','accountant') AND NOT EXISTS(SELECT 1 FROM app.b017_assignments a WHERE a.org_id=m.org_id AND a.user_id=m.user_id AND a.role_id IS NOT NULL)) sample_allowed
  FROM org_members m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=$1 AND m.status='active' AND o.environment='live'
  ORDER BY o.name,m.role`, [session.user_id])).rows;
 contexts.push(...staff.map(row => ({ ...row, identity_id: identity.id, user_id: session.user_id, staff: true })));
 const sample = staff.find(row => row.sample_allowed);
 if (sample) contexts.push({ ...sample, persona: "staff-sample", identity_id: identity.id, user_id: session.user_id, staff: true, sample: true });
 const preference = (await c.query<{ org_id: string; persona: string; show_switch: boolean }>("SELECT * FROM app.b033_liff_preference($1,$2)", [identity.line_channel_id, identity.provider_user_hash])).rows[0];
 return { contexts, preference };
}
export function sortSwitchContexts<T extends { staff: boolean; persona: string; org_id: string; company: string; sample?: boolean }>(rows: T[], currentOrg?: string) {
 const order: Record<string, number> = { tenant: 1, owner: 2, vendor: 3 };
 return [...rows].sort((a, b) => (a.sample ? 4 : a.staff ? 0 : order[a.persona]) - (b.sample ? 4 : b.staff ? 0 : order[b.persona])
  || Number(b.org_id === currentOrg) - Number(a.org_id === currentOrg) || a.company.localeCompare(b.company) || a.persona.localeCompare(b.persona));
}
export type LineSwitchView = { rows: SwitchRow[]; autoOpen: boolean; csrf: string };
export async function readLineSwitchView(request: Request, admission: NonNullable<Awaited<ReturnType<typeof unifiedEntryAdmission>>>, proof: BrowserProof): Promise<LineSwitchView> {
   const token = cookie(request, SESSION_COOKIE) ?? "";
   const result = await lineTransaction(c => switchContexts(c, token, admission.channel.id));
   const locale: Locale = cookie(request, "condola_locale") === "en" ? "en" : "zh-TW", t = makeT(locale);
   const currentOrg = cookie(request, ORG_COOKIE), currentPersona = cookie(request, PORTAL_ROLE_COOKIE);
   const rows: SwitchRow[] = sortSwitchContexts(result.contexts, currentOrg).map(scope => ({ ref: switchReference(scope, proof, token),
    label: scope.sample ? t("i_env_test") : `${t(scope.staff ? `i_role_${scope.persona}` : scope.persona === "tenant" ? "i_role_tenant" : scope.persona === "owner" ? "i_role_owner" : "i_expense_vendor")}・${scope.company}`,
    unit: scope.unit, staff: scope.staff, ...(scope.sample ? { sample: true } : {}), current: !scope.staff && scope.org_id === currentOrg && scope.persona === currentPersona }));
 return { rows, autoOpen: result.preference?.show_switch === true, csrf: proof.csrf };
}

export function createLineSwitchHandlers(deps: { admission?: typeof unifiedEntryAdmission } = {}) {
 const admit = deps.admission ?? unifiedEntryAdmission;
 return {
  GET: (request: Request) => lineResponse(async () => {
   const admission = await admit().catch(() => null);
   if (!admission) return new NextResponse(null, { status: 404, headers: privateHeaders });
   let proof: BrowserProof; try { proof = browserProof(request); } catch { proof = { browser: randomProof(), csrf: randomProof() }; }
   const view = await readLineSwitchView(request, admission, proof);
   const response = NextResponse.json(view, { headers: privateHeaders });
   lineCookie(response, LINE_BROWSER_COOKIE, proof.browser); lineCookie(response, LINE_CSRF_COOKIE, proof.csrf, false);
   return response;
  }),
  POST: (request: Request) => lineResponse(async () => {
   const admission = await admit().catch(() => null);
   if (!admission) return new NextResponse(null, { status: 404, headers: privateHeaders });
   const b = await body(request), proof = browserProof(request), token = cookie(request, SESSION_COOKIE) ?? "";
   csrfCheck(request, proof, b.csrf);
   if (!["select", "close"].includes(b.action) || Object.keys(b).some(key => !["action", "ref", "csrf"].includes(key))) rejectLine(400, "invalid_request");
   const scope = await lineTransaction(async c => {
    const { contexts } = await switchContexts(c, token, admission.channel.id);
    if (b.action === "close") { await c.query("SELECT app.b033_liff_dismiss($1)", [lineHash(token)]); return null; }
    const selected = contexts.find(ctx => switchReferenceMatches(b.ref ?? "", ctx, proof, token));
    if (!selected) rejectLine(404, "not_found");
    return selected;
   });
   if (!scope) return NextResponse.json({ closed: true }, { headers: privateHeaders });
   if (scope.staff) {
    // Return to the configured endpoint for SDK initialization; no staff portal is served inside LINE.
    const response = NextResponse.json({ next: "/liff" }, { headers: privateHeaders });
    response.cookies.set(LINE_EXTERNAL_COOKIE, staffExternalProof(proof, token), { secure: true, httpOnly: true, sameSite: "lax", path: "/liff", maxAge: 60 });
    return response;
   }
   const persona = scope.persona as BoundContext["persona"];
   const vendorMatch = persona === "vendor" && await lineTransaction(async c => (await c.query("SELECT app.b101_enabled($1,$2) enabled", [scope.org_id, brandV2Enabled()])).rows[0]?.enabled === true);
   const flow = await createLineFlow({ purpose: "login", orgId: scope.org_id, persona, ...(vendorMatch ? { vendorMatch: "true" } : {}) }, proof, { identityId: scope.identity_id });
   return NextResponse.json({ next: buildLiffFlowPath(persona, flow.flow, flow.mode) }, { headers: privateHeaders });
  }),
 };
}
export const lineSwitchHandlers = createLineSwitchHandlers();
