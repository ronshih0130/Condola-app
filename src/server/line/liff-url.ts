import type { Client } from "pg";
import { TENANT_PAGES } from "./handoff-return";
import { liffPath, rejectLine, returnPath, type LinePersona } from "./login-token";
import { vendorTokenAcceptable } from "../vendor-repair-rules";

export type LiffMode = "legacy" | "unified";
export const LINE_PERSONAS = ["tenant", "owner", "vendor"] as const;
export const LINE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const LIFF_ID = /^[0-9]{6,20}-[A-Za-z0-9_-]{1,64}$/;
/** Both neutral entry and phone preparation must be able to resume on the same unique platform channel. */
export async function unifiedChannelOn(c: Client) {
 const channels = (await c.query<{ id: string; liff_id: string; login_channel_id: string; login_channel_secret_ref: string; line_provider_id: string }>(
  `SELECT id,liff_id,login_channel_id,login_channel_secret_ref,line_provider_id
   FROM line_channels WHERE mode='platform_default' AND is_active AND tenant_config_verified_at IS NOT NULL LIMIT 2`)).rows;
 return channels.length === 1 && LIFF_ID.test(channels[0].liff_id ?? "") ? channels[0] : null;
}
export function vendorJobPath(value: string): boolean {
 return /^\/v\/[A-Za-z0-9_-]{43,497}$/.test(value) && vendorTokenAcceptable(value.slice(3)) && !/[?%#\\\r\n]/.test(value);
}
export function liffReturnPath(portal: LinePersona, value?: string) {
 if (value !== undefined && (value.length > 500 || /[%#\\\r\n]/.test(value))) rejectLine(400, "invalid_request");
 if (portal === "vendor" && value && vendorJobPath(value)) return value;
 return returnPath(portal, value);
}
/** A routing hint only. The entry and the destination independently recheck authority. */
export function buildLiffUrl(input: { liffId: string; portal?: never; orgId?: never; next?: never; mode?: never }
 | { liffId: string; portal: LinePersona; orgId: string; next?: string; mode?: LiffMode }
 | { liffId: string; portal: "tenant"; orgId?: never; next: string; mode?: "unified" }) {
 if (!LIFF_ID.test(input.liffId)) rejectLine(400, "invalid_request");
 if (input.portal === undefined && input.orgId === undefined && input.next === undefined && input.mode === undefined)
  return `https://liff.line.me/${input.liffId}`;
 if (!input.portal || !LINE_PERSONAS.includes(input.portal)) rejectLine(400, "invalid_request");
 if (input.orgId === undefined) {
  if (input.portal !== "tenant" || input.next === undefined || !TENANT_PAGES.includes(input.next) || input.mode === "legacy") rejectLine(400, "invalid_request");
  return `https://liff.line.me/${input.liffId}?${new URLSearchParams({ portal: input.portal, next: input.next })}`;
 }
 if (!LINE_UUID.test(input.orgId)) rejectLine(400, "invalid_request");
 if (input.next !== undefined) liffReturnPath(input.portal, input.next);
 const params = new URLSearchParams({ ...(input.mode === "legacy" ? {} : { portal: input.portal }), org: input.orgId });
 if (input.next !== undefined) params.set("next", input.next);
 return `https://liff.line.me/${input.liffId}?${params}`;
}
/** The outside-LINE card may reuse this URL builder; it must not mint or redeem on render. */
export function buildLiffHandoffUrl(liffId: string, code: string) {
 if (!LIFF_ID.test(liffId) || !/^[A-Za-z0-9_-]{43}$/.test(code)) rejectLine(400, "invalid_request");
 return `https://liff.line.me/${liffId}?${new URLSearchParams({ handoff: code })}`;
}
export function buildLiffFlowPath(persona: LinePersona, flow: string, mode: LiffMode = "unified") {
 if (!LINE_PERSONAS.includes(persona) || !/^[\w-]{43}$/.test(flow)) rejectLine(400, "invalid_request");
 return mode === "unified" ? `/liff?${new URLSearchParams({ portal: persona, flow })}` : `${liffPath(persona)}?flow=${encodeURIComponent(flow)}`;
}
export async function lineEntryConfigOn(c: Client, orgId: string, persona: LinePersona) {
 const row = (await c.query<{ channelId: string; liffId: string | null; mode: LiffMode }>(
  'SELECT channel_id AS "channelId",liff_id AS "liffId",mode FROM app.b033_liff_entry_config($1,$2)', [orgId, persona])).rows[0];
 if (!row) rejectLine(404, "not_found");
 return row;
}
/** Pushes preserve the legacy ID even with portal OFF or a reservation's unselected channel.
 * Missing unified configuration is an unavailable link, not an exception before B-033 fallback. */
export async function linePushEntryOn(c: Client, orgId: string, persona: LinePersona, channelId: string | null, legacyId: string | null) {
 // Producer transactions may have no statement limit; bound the new metadata/config reads too.
 await c.query("SET LOCAL lock_timeout='3s'");
 await c.query("SET LOCAL statement_timeout='8s'");
 const enabled = (await c.query<{ enabled: boolean }>("SELECT app.b033_unified_enabled($1) AS enabled", [orgId])).rows[0]?.enabled === true;
 if (!enabled) return { mode: "legacy" as const, liffId: legacyId };
 const row = (await c.query<{ channelId: string; liffId: string | null }>(
  'SELECT channel_id AS "channelId",liff_id AS "liffId" FROM app.b033_liff_entry_config($1,$2)', [orgId, persona])).rows[0];
 return { mode: "unified" as const, liffId: row?.channelId === channelId && LIFF_ID.test(row.liffId ?? "") ? row.liffId : null };
}
export const LINE_REDIRECT_KEYS = ["code", "state", "liffClientId", "liffRedirectUri", "error", "error_description", "friendship_status_changed"] as const;
export type LiffSelectors = { kind: "handoff"; handoff: string } | { kind: "bare" } | { kind: "persona"; portal: LinePersona; next?: string } | { kind: "flow"; portal: LinePersona; flow: string }
 | { kind: "portal"; portal: LinePersona; org: string; next?: string; mode?: "manage" };
/** Parse restored app parameters once, only AFTER SDK init. SDK keys are not routing authority. */
export function parseLiffSelectors(query: string, alias?: LinePersona): LiffSelectors {
 if (query.length > 4096 || /[\r\n#]/.test(query)) rejectLine(400, "invalid_request");
 const params = new URLSearchParams(query);
 for (const key of params.keys()) {
  if (key.startsWith("liff.") || LINE_REDIRECT_KEYS.some(redirectKey => redirectKey === key)) continue;
  if (!["portal", "org", "next", "flow", "mode", "handoff"].includes(key) || params.getAll(key).length !== 1) rejectLine(400, "invalid_request");
 }
 if (params.has("liff.state")) rejectLine(400, "invalid_request");
 if (params.has("handoff")) {
  const handoff = params.get("handoff")!;
  if (alias || ["portal", "org", "next", "flow", "mode"].some(key => params.has(key)) || !/^[A-Za-z0-9_-]{43}$/.test(handoff))
   rejectLine(400, "invalid_request");
  return { kind: "handoff", handoff };
 }
 const portal = params.get("portal") ?? alias;
 if (portal === undefined) {
  if (["org", "next", "flow", "mode"].some(key => params.has(key))) rejectLine(400, "invalid_request");
  return { kind: "bare" };
 }
 if (!LINE_PERSONAS.includes(portal as LinePersona) || alias && alias !== portal) rejectLine(400, "invalid_request");
 if (params.has("flow")) {
  if (["org", "next", "mode"].some(key => params.has(key)) || !/^[\w-]{43}$/.test(params.get("flow")!)) rejectLine(400, "invalid_request");
  return { kind: "flow", portal: portal as LinePersona, flow: params.get("flow")! };
 }
 const org = params.get("org");
 const next = params.get("next") ?? undefined;
 if (org === null && !params.has("mode")) {
  if (next === undefined) return { kind: "persona", portal: portal as LinePersona };
  if (!alias && portal === "tenant" && TENANT_PAGES.includes(next)) return { kind: "persona", portal, next };
 }
 if (!org || !LINE_UUID.test(org) || params.has("mode") && (portal === "vendor" || params.get("mode") !== "manage")) rejectLine(400, "invalid_request");
 if (next !== undefined) liffReturnPath(portal as LinePersona, next);
 return { kind: "portal", portal: portal as LinePersona, org, ...(next !== undefined ? { next } : {}), ...(params.has("mode") ? { mode: "manage" } : {}) };
}
