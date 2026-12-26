import { b120BellMessage, b120Copy } from "@/i18n/b120-handoff";
import { ownerReportLine, type OwnerReport } from "@/i18n/lanes/brand-v3-owner-payment";
import { moveOutNoticeText, type MoveOutNotice } from "@/i18n/lanes/brand-v3-mgt202";
import { vendorLineConnectCopy } from "@/i18n/lanes/brand-v3-vendor-line-connect";
import { correctionNoticeText, type CorrectionNotice } from "@/i18n/lanes/imported-lease-correction";
import { vendorLinkEnabledOn, vendorLinkGlobalEnabledOn } from "./vendor-repair";
import { vendorRepairWordsOn } from "./vendor-repair-words";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { withClient } from "./db";
import { logServerError, mapDbError } from "./errors";
import { isUuid } from "./repair-rules";
import { hashVendorToken, vendorTokenAcceptable } from "./vendor-repair-rules";
import type { Session } from "./types";
import type { Client } from "pg";
import { createHash } from "node:crypto";
import { transactionSettings } from "./tx-settings";

/** B001-S3-bell (migration 20261124100000, behind org esign_bell): the e-sign kinds; list titles MGT-158-AC20/AC21 (Round 21). */
export const ESIGN_CENTER_KINDS = ["esign_sign_requested", "esign_signer_assigned", "esign_objected", "esign_identity_failed", "esign_expired", "esign_document_checked"] as const;
export type EsignCenterKind = (typeof ESIGN_CENTER_KINDS)[number];
export const B120_CENTER_KINDS = ["handover_published", "repair_approval_requested", "payment_report_edited", "payment_report_withdrawn", "tenant_joined", "vendor_time_confirmed", "vendor_acceptance_recorded", "report_version_recorded", "vendor_case_reopened", "owner_joined"] as const;
export type B120CenterKind = (typeof B120_CENTER_KINDS)[number];
export type CenterKind = "rent_due" | "rent_overdue" | "rent_manual" | "payment_confirmed" | "payment_rejected" | "payment_reversed" | "vendor_job_assigned" | "m176_payee_changed" | "lease_terms_corrected" | "move_out_date_changed" | "owner_payment_reported" | "vendor_line_connected" | EsignCenterKind | B120CenterKind;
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
        if(userId) await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),${transactionSettings()}`,[userId]);
        else await client.query(`SELECT set_config('request.jwt.claim.role','service_role',true),${transactionSettings()}`);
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
type CenterRow = {recipient_id:string|null; kind:CenterKind|null; occurred_at:string|null; read_at:string|null; continuation:string|null};
function page(rows:CenterRow[]):CenterPage {
  return {items:rows.filter((r):r is CenterRow & CenterItem=>Boolean(r.recipient_id && r.kind && r.occurred_at)),continuation:rows.find(r=>r.continuation)?.continuation ?? null};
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
    const result=page(rows.map(row=>{ const item:Partial<typeof row>&CenterRow={...row}; delete item.read_only; return item; }));
    return readOnly ? {...result,readOnly:true} : result;
  });
  if(result.kind==="busy") throw new CenterBusyError(); if(result.kind==="denied") throw new CenterDeniedError(); return result.value;
}

// ---------- B-064 (WB-4): 3.0 lists, open = mark + destination, signed-in vendor account ----------
// Separate from the legacy readers above, which stay byte-for-byte; the legacy pages keep calling them.

export type CenterRowV3 = CenterItem & { place: string | null; unit_label: string | null; org_timezone: string | null; title?: string; lines?: string[] };
export type CenterPageV3 = { items: CenterRowV3[]; continuation: string | null };
export type CenterDestination = {
  kind: "rent" | "payment" | "repair" | "esign" | "handover_in" | "handover_out" | "tenant" | "owner" | "report" | "payee" | "lease" | "vendor" | "home"; ref: string; lease: string | null; unit: string | null; room: string | null;
  property: string | null; month: string | null;
};
export type CenterOpened = { item: CenterRowV3; destination: CenterDestination | null };
type GatewayRowV3 = CenterRow & { place: string | null; unit_label: string | null; org_timezone: string | null;
  dest_kind: CenterDestination["kind"] | null; dest_ref: string | null; dest_lease: string | null; dest_unit: string | null;
  dest_room: string | null; dest_property: string | null; dest_month: string | null; title?: string; lines?: string[] };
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
        if (userId) await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),${transactionSettings()}`, [userId]);
        else await client.query(`SELECT set_config('request.jwt.claim.role','service_role',true),${transactionSettings()}`);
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
/**
 * VEN-29-AC5: how a reopened repair is named to its vendor: the shared text, else the category. The list has no job id, so the
 * gateway's own open is asked for it, message by message, inside a savepoint that is always rolled back: nothing is marked as read.
 */
async function reopenedWords(c: Client, orgId: string, rows: GatewayRowV3[], vendorHash: string | null): Promise<Map<string, string>> {
  const reopened = rows.filter(r => r.kind === "vendor_case_reopened" && r.recipient_id);
  if (!vendorHash || !reopened.length) return new Map();
  const jobs = new Map(reopened.flatMap(r => r.dest_ref ? [[r.recipient_id!, r.dest_ref] as const] : []));
  const unknown = reopened.flatMap(r => jobs.has(r.recipient_id!) ? [] : [r.recipient_id!]);
  for (const id of unknown) {
    await c.query("SAVEPOINT ven29_reopened_job");
    try {
      const job = (await c.query<{ dest_ref: string | null }>("SELECT dest_ref::text FROM app.b064_center_vendor_account($1,$2,$3,NULL)", [vendorHash, orgId, id])).rows[0]?.dest_ref;
      if (job) jobs.set(id, job);
    } catch (error) {
      // Only this message is left out; the rest of the list stays. A lost connection fails the ROLLBACK below.
      logServerError("ven29_reopened_job", error);
    }
    await c.query("ROLLBACK TO SAVEPOINT ven29_reopened_job");
  }
  const words = await vendorRepairWordsOn(c, orgId, [...new Set(jobs.values())]);
  return new Map([...jobs].flatMap(([recipient, job]) => words.has(job) ? [[recipient, words.get(job)!] as const] : []));
}
async function bellCopy(c: Client, orgId: string, rows: GatewayRowV3[], vendorHash: string | null = null): Promise<GatewayRowV3[]> {
  const ids = rows.filter(r => r.kind && (B120_CENTER_KINDS as readonly string[]).includes(r.kind)).map(r => r.recipient_id!);
  if (!ids.length) return rows;
  const content = (await c.query<{ recipient_id: string; context: { kind: string; locale: string; vars: Record<string, string> } }>(
    "SELECT recipient_id::text,context FROM app.b120_bell_content($1,$2,$3)", [orgId, ids, vendorHash])).rows;
  const contexts = new Map(content.map(r => [r.recipient_id, r.context]));
  const reopened = await reopenedWords(c, orgId, rows, vendorHash);
  // An unapproved locale or missing source fact has no rendered sentence; keep the stored bell, never invent copy.
  return rows.flatMap(row => {
    if (!ids.includes(row.recipient_id!)) return [row];
    const context = contexts.get(row.recipient_id!);
    const title = context && b120BellMessage(context.kind, context.locale,
      context.kind === "vendor_case_reopened" ? { ...context.vars, case: reopened.get(row.recipient_id!) } : context.vars);
    if (!title) return [];
    let place = row.place;
    if (row.kind === "report_version_recorded" && context) {
      const { property, property_count } = context.vars;
      if (property_count === "1") place = property ?? place;
      else if (/^[1-9]\d*$/.test(property_count ?? "") && Number.isInteger(Number(property_count))) {
        place = b120Copy.reportPlaceMany.replace("{n}", property_count);
      }
    }
    return [{ ...row, title, place }];
  });
}
/** MGT-202-AC6: the day and the sentence of a move-out notice. The database gives only this recipient's own. */
async function moveOutCopy(c: Client, session: Session, rows: GatewayRowV3[]): Promise<GatewayRowV3[]> {
  const ids = rows.filter(r => r.kind === "move_out_date_changed").map(r => r.recipient_id!);
  if (!ids.length) return rows;
  const found = new Map((await c.query<MoveOutNotice & { recipient_id: string }>(
    `SELECT recipient_id::text,company,place,day::text,runs_to_day AS runs,notice_stands AS "noticeStands" FROM app.mgt202_notice_content($1,$2)`, [session.orgId, ids])).rows.map(r => [r.recipient_id, r]));
  return rows.map(row => {
    const notice = found.get(row.recipient_id ?? "");
    if (!notice) return row;
    const { title, line } = moveOutNoticeText(notice, session.locale);
    return { ...row, title, lines: [line] };
  });
}
/** MGT-201-AC6: what was corrected, under the row's title. The database gives only this recipient's own notices. */
async function correctionCopy(c: Client, session: Session, rows: GatewayRowV3[]): Promise<GatewayRowV3[]> {
  const ids = rows.filter(r => r.kind === "lease_terms_corrected").map(r => r.recipient_id!);
  if (!ids.length) return rows;
  type Entry = CorrectionNotice["changes"][number] | ({ field: "bill" } & NonNullable<CorrectionNotice["bill"]>);
  const found = new Map((await c.query<Omit<CorrectionNotice, "changes"> & { recipient_id: string; changes: Entry[] }>(
    "SELECT recipient_id::text,persona,company,place,currency,changes,applies,month FROM app.mgt201_notice_content($1,$2)", [session.orgId, ids])).rows
    .map(r => [r.recipient_id, r]));
  return rows.map(row => {
    const notice = found.get(row.recipient_id ?? "");
    if (!notice) return row;
    const changes = notice.changes.filter(entry => entry.field !== "bill");
    const entry = notice.changes.find(entry => entry.field === "bill");
    const bill = entry && { month: entry.month, totalMinor: entry.totalMinor, dueOn: entry.dueOn, dueDayFrom: entry.dueDayFrom };
    return { ...row, ...correctionNoticeText({ ...notice, changes, bill }, (row.occurred_at ?? "").slice(0, 4), session.locale) };
  });
}
/** PLT-55: the owner's line about a reported payment. The database gives only this owner's own; without an answer the line isn't shown. */
async function ownerReportCopy(c: Client, session: Session, rows: GatewayRowV3[]): Promise<GatewayRowV3[]> {
  const ids = rows.filter(r => r.kind === "owner_payment_reported").map(r => r.recipient_id!);
  if (!ids.length) return rows;
  const found = new Map((await c.query<OwnerReport & { recipient_id: string }>(
    `SELECT recipient_id::text,waiting,amount_minor AS "amountMinor",currency,bills FROM app.owner_payment_notice_content($1,$2)`, [session.orgId, ids])).rows
    .map(r => [r.recipient_id, r]));
  return rows.flatMap(row => {
    if (row.kind !== "owner_payment_reported") return [row];
    const report = found.get(row.recipient_id!);
    return report ? [{ ...row, ...ownerReportLine(report, session.locale) }] : [];
  });
}
/** VEN-33-AC7: which vendor connected LINE. Without the name there is no sentence, so no row either. */
async function vendorLineCopy(c: Client, session: Session, rows: GatewayRowV3[]): Promise<GatewayRowV3[]> {
  const ids = rows.filter(r => r.kind === "vendor_line_connected").map(r => r.recipient_id!);
  if (!ids.length) return rows;
  const found = new Map((await c.query<{ recipient_id: string; vendor: string }>(
    "SELECT recipient_id::text,vendor FROM app.ven33_notice_content($1,$2)", [session.orgId, ids])).rows.map(r => [r.recipient_id, r.vendor]));
  return rows.flatMap(row => {
    if (row.kind !== "vendor_line_connected") return [row];
    const vendor = found.get(row.recipient_id ?? "");
    return vendor ? [{ ...row, title: vendorLineConnectCopy(session.locale).bell.replace("{vendor}", () => vendor) }] : [];
  });
}
function pageV3(rows: GatewayRowV3[]): CenterPageV3 {
  return {
    items: rows.filter(r => Boolean(r.recipient_id && r.kind && r.occurred_at)).map(r => ({ recipient_id: r.recipient_id!, kind: r.kind!,
      occurred_at: r.occurred_at!, read_at: r.read_at, place: r.place, unit_label: r.unit_label, org_timezone: r.org_timezone, ...(r.title ? { title: r.title } : {}), ...(r.lines ? { lines: r.lines } : {}) })),
    continuation: rows.find(r => r.continuation)?.continuation ?? null,
  };
}
function opened(rows: GatewayRowV3[]): CenterOpened | null {
  const row = rows.find(r => r.recipient_id);
  if (!row || rows.filter(r => r.recipient_id).length !== 1) return null;
  const item = pageV3([row]).items[0];
  if (!item) return null;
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
  return unwrap(await centerOpenCall(session.userId, async c => pageV3(await vendorLineCopy(c, session, await ownerReportCopy(c, session, await moveOutCopy(c, session, await correctionCopy(c, session, await bellCopy(c, session.orgId, (await c.query<GatewayRowV3>(
    `SELECT ${V3_COLUMNS} FROM app.b064_center_session($1,$2,$3,$4,$5,$6,NULL,$7)`, [...parameters, cursor ?? null])).rows))))))));
}
/** Open = mark read + destination, one transaction. null: no such row for this recipient (nothing marked). */
export async function centerSessionOpen(session: Session, recipientId: string): Promise<CenterOpened | null> {
  session = await guardEffectiveSession(session, null);
  if (!isUuid(recipientId)) throw new CenterDeniedError();
  const parameters = args(session);
  return unwrap(await centerOpenCall(session.userId, async c => opened(await bellCopy(c, session.orgId, (await c.query<GatewayRowV3>(
    `SELECT ${V3_COLUMNS} FROM app.b064_center_session($1,$2,$3,$4,$5,$6,$7,NULL)`, [...parameters, recipientId])).rows))));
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
/** VEN-01: no message of a company whose vendor_link is not in effect is listed or opened, so none is marked as read either. */
export async function centerVendorAccountPage(credential: string, orgId: string, cursor?: string): Promise<CenterPageV3> {
  if (!credentialOk(credential, orgId) || (cursor && !isUuid(cursor))) throw new CenterDeniedError();
  return unwrap(await centerOpenCall(null, async c => !(await vendorLinkEnabledOn(c, orgId)) ? pageV3([]) : pageV3(await bellCopy(c, orgId, (await c.query<GatewayRowV3>(
    `SELECT ${V3_COLUMNS} FROM app.b064_center_vendor_account($1,$2,NULL,$3)`, [vendorAccountHash(credential), orgId, cursor ?? null])).rows, vendorAccountHash(credential)))));
}
export async function centerVendorAccountOpen(credential: string, orgId: string, recipientId: string): Promise<CenterOpened | null> {
  if (!credentialOk(credential, orgId) || !isUuid(recipientId)) throw new CenterDeniedError();
  return unwrap(await centerOpenCall(null, async c => !(await vendorLinkEnabledOn(c, orgId)) ? null : opened(await bellCopy(c, orgId, (await c.query<GatewayRowV3>(
    `SELECT ${V3_COLUMNS} FROM app.b064_center_vendor_account($1,$2,$3,NULL)`, [vendorAccountHash(credential), orgId, recipientId])).rows, vendorAccountHash(credential)))));
}
