import { vendorLinkGlobalEnabledOn } from "./vendor-repair";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { withClient } from "./db";
import { mapDbError } from "./errors";
import { isUuid } from "./repair-rules";
import { hashVendorToken, vendorTokenAcceptable } from "./vendor-repair-rules";
import type { Session } from "./types";
import type { Client } from "pg";
import { createHash } from "node:crypto";

export type CenterKind = "rent_due" | "rent_overdue" | "rent_manual" | "payment_confirmed" | "payment_rejected" | "payment_reversed" | "vendor_job_assigned";
/**
 * B001-S3-bell: e-sign bell kinds (migration 20261124100000, behind org esign_bell). They are not CenterKind: no list
 * sentence is recorded for them yet (design note r1 OQ-1), so the list pages skip them and only open (mark read +
 * destination) carries them. Adding the sentences later moves them into the list without a reader change.
 */
export const ESIGN_CENTER_KINDS = ["esign_sign_requested", "esign_signer_assigned", "esign_objected", "esign_identity_failed"] as const;
export type EsignCenterKind = (typeof ESIGN_CENTER_KINDS)[number];
const LISTED_KINDS: readonly string[] = ["rent_due", "rent_overdue", "rent_manual", "payment_confirmed", "payment_rejected", "payment_reversed", "vendor_job_assigned"] satisfies readonly CenterKind[];
const listed = (kind: string | null): kind is CenterKind => kind !== null && LISTED_KINDS.includes(kind);
export type CenterItem = { recipient_id:string; kind:CenterKind; occurred_at:string; read_at:string|null };
export type CenterAdmission = "enabled" | "disabled" | "busy" | "denied";
export class CenterBusyError extends Error { constructor(){super("Notification temporarily unavailable");} }
export class CenterDeniedError extends Error { constructor(){super("Notification unavailable");} }
const signature="app.b028_center_session_enabled(uuid,uuid,text,uuid,text,text)";
function args(session:Session) {
  if (!["staff","tenant","owner"].includes(session.kind) || !isUuid(session.sessionId) || session.needsSandbox) throw new CenterDeniedError();
  return [session.orgId,session.liveOrgId,session.environment,session.sessionId,session.kind,session.role];
}
type Attempt<T>={kind:"ok";value:T}|{kind:"busy"}|{kind:"denied"};
/** Center-only: every retry uses a fresh transaction and the real gateway reauthorizes. */
async function centerCall<T>(userId:string|null, query:(client:Client)=>Promise<T>):Promise<Attempt<T>> {
  for(let attempt=0;attempt<2;attempt++) {
    const result=await withClient(async client=>{
      let begun=false,committing=false,gatewayStarted=false;
      try {
        await client.query("BEGIN"); begun=true;
        if(userId) await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true)`,[userId]);
        else await client.query(`SELECT set_config('request.jwt.claim.role','service_role',true)`);
        await client.query("SET LOCAL ROLE service_role");
        gatewayStarted=true; const value=await query(client);
        committing=true; await client.query("COMMIT"); begun=false;
        return {kind:"ok",value} as const;
      } catch(error) {
        if(begun) {
          try { await client.query("ROLLBACK"); } catch(rollbackError) { throw mapDbError(rollbackError); }
        }
        if(error instanceof CenterDeniedError) return {kind:"denied"} as const;
        const code=typeof error==="object" && error!==null && "code" in error ? (error as {code?:unknown}).code : undefined;
        if(begun && gatewayStarted && !committing && code==="55P03") return {kind:"busy"} as const;
        if(begun && gatewayStarted && !committing && code==="42501" && error instanceof Error && error.message==="Notification unavailable") return {kind:"denied"} as const;
        throw mapDbError(error);
      }
    });
    if(result.kind!=="busy" || attempt===1) return result;
  }
  throw new Error("Notification unavailable");
}
export async function centerSessionAdmission(session:Session):Promise<CenterAdmission> {
  session = await guardEffectiveSession(session, null);
  let parameters:unknown[];
  try {parameters=args(session);} catch(error) {if(error instanceof CenterDeniedError) return "denied"; throw error;}
  const result=await centerCall(session.userId,async c=>{
    if (!(await c.query<{ok:boolean}>(`SELECT to_regprocedure($1) IS NOT NULL AS ok`,[signature])).rows[0].ok) return false;
    return (await c.query<{enabled:boolean}>(`SELECT app.b028_center_session_enabled($1,$2,$3,$4,$5,$6) AS enabled`,parameters)).rows[0].enabled;
  });
  return result.kind==="ok" ? (result.value ? "enabled" : "disabled") : result.kind;
}
export async function centerSessionEnabled(session:Session) {
  const state=await centerSessionAdmission(session); if(state==="busy") throw new CenterBusyError(); return state==="enabled";
}
export type CenterPage = {items:CenterItem[]; continuation:string|null; readOnly?:boolean};
type CenterRow = {recipient_id:string|null; kind:CenterKind|EsignCenterKind|null; occurred_at:string|null; read_at:string|null; continuation:string|null};
function page(rows:CenterRow[]):CenterPage {
  return {items:rows.filter((r):r is CenterRow & CenterItem=>Boolean(r.recipient_id && listed(r.kind) && r.occurred_at)),continuation:rows.find(r=>r.continuation)?.continuation ?? null};
}
export async function centerSessionItems(session:Session, mark:string|null=null,cursor?:string) {
  session = await guardEffectiveSession(session, null);
  if ((mark !== null && !isUuid(mark)) || (cursor && !isUuid(cursor))) throw new CenterDeniedError();
  const parameters=args(session);
  const result=await centerCall(session.userId,async c=>page((await c.query<CenterRow>(`SELECT recipient_id::text,kind,occurred_at::text,read_at::text,continuation::text FROM app.b028_center_session($1,$2,$3,$4,$5,$6,$7,$8)`,[...parameters,mark,cursor ?? null])).rows));
  if(result.kind==="busy") throw new CenterBusyError(); if(result.kind==="denied") throw new CenterDeniedError(); return result.value;
}
export async function centerVendorAdmission(token:string):Promise<CenterAdmission> {
  if (!vendorTokenAcceptable(token)) return "denied";
  const result=await centerCall(null,async c=>{
    if (!(await c.query<{ok:boolean}>(`SELECT to_regprocedure('app.b028_center_vendor_enabled(text)') IS NOT NULL AS ok`)).rows[0].ok) return false;
    return (await c.query<{enabled:boolean}>(`SELECT app.b028_center_vendor_enabled($1) AS enabled`,[hashVendorToken(token)])).rows[0].enabled;
  });
  return result.kind==="ok" ? (result.value ? "enabled" : "disabled") : result.kind;
}
export async function centerVendorEnabled(token:string) {
  const state=await centerVendorAdmission(token); if(state==="busy") throw new CenterBusyError(); return state==="enabled";
}
export async function centerVendorItems(token:string, mark:string|null=null,cursor?:string) {
  if (!vendorTokenAcceptable(token) || (mark!==null && !isUuid(mark)) || (cursor && !isUuid(cursor))) throw new CenterDeniedError();
  // platform_settings.vendor_link global gate; the B-026 gateway still applies the
  // org flag. OFF: the B-028 gateway exactly as before. ON: the B-026 sibling
  // gateway (same single round trip) decides closed-job read-only inside the
  // gateway, so no extra policy query runs (BLK-MAC-13).
  const result=await centerCall(null,async c=>{
    const enhanced=await vendorLinkGlobalEnabledOn(c);
    if(!enhanced) return page((await c.query<CenterRow>(`SELECT recipient_id::text,kind,occurred_at::text,read_at::text,continuation::text FROM app.b028_center_vendor($1,$2,$3)`,[hashVendorToken(token),mark,cursor ?? null])).rows);
    const rows=(await c.query<CenterRow & {read_only:boolean|null}>(`SELECT recipient_id::text,kind,occurred_at::text,read_at::text,continuation::text,read_only FROM app.b026_center_vendor($1,$2,$3)`,[hashVendorToken(token),mark,cursor ?? null])).rows;
    const readOnly=rows.some(row=>row.read_only===true);
    // Strip the gateway-only column so delegated pages equal the B-028 shape exactly.
    const result=page(rows.map(({read_only:_readOnly,...row})=>row));
    return readOnly ? {...result,readOnly:true} : result;
  });
  if(result.kind==="busy") throw new CenterBusyError(); if(result.kind==="denied") throw new CenterDeniedError(); return result.value;
}

// ---------- B-064 (WB-4): 3.0 lists, open = mark + destination, signed-in vendor account ----------
// Separate from the legacy readers above, which stay byte-for-byte; the legacy pages keep calling them.

export type CenterRowV3 = CenterItem & { place: string | null; unit_label: string | null; org_timezone: string | null };
/** An opened row: any center kind, e-sign included (B001-S3-bell). */
export type CenterOpenedRow = Omit<CenterRowV3, "kind"> & { kind: CenterKind | EsignCenterKind };
export type CenterPageV3 = { items: CenterRowV3[]; continuation: string | null };
export type CenterDestination = {
  kind: "rent" | "payment" | "repair" | "esign"; ref: string; lease: string | null; unit: string | null; room: string | null;
  property: string | null; month: string | null;
};
export type CenterOpened = { item: CenterOpenedRow; destination: CenterDestination | null };
type GatewayRowV3 = CenterRow & { place: string | null; unit_label: string | null; org_timezone: string | null;
  dest_kind: CenterDestination["kind"] | null; dest_ref: string | null; dest_lease: string | null; dest_unit: string | null;
  dest_room: string | null; dest_property: string | null; dest_month: string | null };
const V3_COLUMNS = `recipient_id::text,kind,occurred_at::text,read_at::text,continuation::text,place,unit_label,org_timezone,
  dest_kind,dest_ref::text,dest_lease::text,dest_unit::text,dest_room::text,dest_property::text,dest_month`;

/**
 * B-064 only: centerCall plus one difference. A 42501 'Notification unavailable' raised BY COMMIT (the deferred
 * re-checks, e.g. app.b064_vendor_account_mark_commit for a job that expired meanwhile) is `denied`, not an
 * error: the failed COMMIT has already rolled the transaction back, so no read persists. centerCall is unchanged.
 */
async function centerOpenCall<T>(userId: string | null, query: (client: Client) => Promise<T>): Promise<Attempt<T>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await withClient(async client => {
      let begun = false, committing = false, gatewayStarted = false;
      try {
        await client.query("BEGIN"); begun = true;
        if (userId) await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true)`, [userId]);
        else await client.query(`SELECT set_config('request.jwt.claim.role','service_role',true)`);
        await client.query("SET LOCAL ROLE service_role");
        gatewayStarted = true; const value = await query(client);
        committing = true; await client.query("COMMIT"); begun = false;
        return { kind: "ok", value } as const;
      } catch (error) {
        const commitFailed = committing;
        if (begun && !commitFailed) {
          try { await client.query("ROLLBACK"); } catch (rollbackError) { throw mapDbError(rollbackError); }
        }
        if (error instanceof CenterDeniedError) return { kind: "denied" } as const;
        const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
        const unavailable = code === "42501" && error instanceof Error && error.message === "Notification unavailable";
        if (commitFailed && unavailable) return { kind: "denied" } as const;
        if (begun && gatewayStarted && !committing && code === "55P03") return { kind: "busy" } as const;
        if (begun && gatewayStarted && !committing && unavailable) return { kind: "denied" } as const;
        throw mapDbError(error);
      }
    });
    if (result.kind !== "busy" || attempt === 1) return result;
  }
  throw new Error("Notification unavailable");
}
function pageV3(rows: GatewayRowV3[]): CenterPageV3 {
  return {
    items: rows.filter(r => Boolean(r.recipient_id && listed(r.kind) && r.occurred_at)).map(r => ({ recipient_id: r.recipient_id!, kind: r.kind as CenterKind,
      occurred_at: r.occurred_at!, read_at: r.read_at, place: r.place, unit_label: r.unit_label, org_timezone: r.org_timezone })),
    continuation: rows.find(r => r.continuation)?.continuation ?? null,
  };
}
const openedKind = (kind: string | null): kind is CenterKind | EsignCenterKind =>
  listed(kind) || (kind !== null && (ESIGN_CENTER_KINDS as readonly string[]).includes(kind));
function opened(rows: GatewayRowV3[]): CenterOpened | null {
  const row = rows.find(r => r.recipient_id);
  if (!row || rows.filter(r => r.recipient_id).length !== 1) return null;
  if (!row.recipient_id || !openedKind(row.kind) || !row.occurred_at) return null;
  const item: CenterOpenedRow = { recipient_id: row.recipient_id, kind: row.kind, occurred_at: row.occurred_at, read_at: row.read_at,
    place: row.place, unit_label: row.unit_label, org_timezone: row.org_timezone };
  const destination = row.dest_kind && row.dest_ref ? { kind: row.dest_kind, ref: row.dest_ref, lease: row.dest_lease, unit: row.dest_unit,
    room: row.dest_room, property: row.dest_property, month: row.dest_month } : null;
  return { item, destination };
}
function unwrap<T>(result: Attempt<T>): T {
  if (result.kind === "busy") throw new CenterBusyError();
  if (result.kind === "denied") throw new CenterDeniedError();
  return result.value;
}

/** N-OWN / N-TEN / M-NOTI list page through app.b064_center_session (list mode: no destination ids). */
export async function centerSessionPage(session: Session, cursor?: string): Promise<CenterPageV3> {
  session = await guardEffectiveSession(session, null);
  if (cursor && !isUuid(cursor)) throw new CenterDeniedError();
  const parameters = args(session);
  return unwrap(await centerOpenCall(session.userId, async c => pageV3((await c.query<GatewayRowV3>(
    `SELECT ${V3_COLUMNS} FROM app.b064_center_session($1,$2,$3,$4,$5,$6,NULL,$7)`, [...parameters, cursor ?? null])).rows)));
}
/** Open = mark read + destination, one transaction. null: no such row for this recipient (nothing marked). */
export async function centerSessionOpen(session: Session, recipientId: string): Promise<CenterOpened | null> {
  session = await guardEffectiveSession(session, null);
  if (!isUuid(recipientId)) throw new CenterDeniedError();
  const parameters = args(session);
  return unwrap(await centerOpenCall(session.userId, async c => opened((await c.query<GatewayRowV3>(
    `SELECT ${V3_COLUMNS} FROM app.b064_center_session($1,$2,$3,$4,$5,$6,$7,NULL)`, [...parameters, recipientId])).rows)));
}

/** The vendor account session cookie's hash, as vendor-workbench.ts does; the cookie itself never leaves here. */
export function vendorAccountHash(credential: string) { return createHash("sha256").update(credential).digest("hex"); }
const credentialOk = (credential: string, orgId: string) => credential.length > 0 && credential.length <= 512 && isUuid(orgId);

export async function centerVendorAccountAdmission(credential: string, orgId: string): Promise<CenterAdmission> {
  if (!credentialOk(credential, orgId)) return "denied";
  const result = await centerOpenCall(null, async c => (await c.query<{ enabled: boolean }>(
    "SELECT app.b064_center_vendor_account_enabled($1,$2) AS enabled", [vendorAccountHash(credential), orgId])).rows[0].enabled);
  return result.kind === "ok" ? (result.value ? "enabled" : "disabled") : result.kind;
}
export async function centerVendorAccountPage(credential: string, orgId: string, cursor?: string): Promise<CenterPageV3> {
  if (!credentialOk(credential, orgId) || (cursor && !isUuid(cursor))) throw new CenterDeniedError();
  return unwrap(await centerOpenCall(null, async c => pageV3((await c.query<GatewayRowV3>(
    `SELECT ${V3_COLUMNS} FROM app.b064_center_vendor_account($1,$2,NULL,$3)`, [vendorAccountHash(credential), orgId, cursor ?? null])).rows)));
}
export async function centerVendorAccountOpen(credential: string, orgId: string, recipientId: string): Promise<CenterOpened | null> {
  if (!credentialOk(credential, orgId) || !isUuid(recipientId)) throw new CenterDeniedError();
  return unwrap(await centerOpenCall(null, async c => opened((await c.query<GatewayRowV3>(
    `SELECT ${V3_COLUMNS} FROM app.b064_center_vendor_account($1,$2,$3,NULL)`, [vendorAccountHash(credential), orgId, recipientId])).rows)));
}
