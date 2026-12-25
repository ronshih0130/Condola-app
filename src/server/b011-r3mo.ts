import { randomUUID } from 'node:crypto';
import { fullBillEnabledForOrg } from './j32-full-bill-preview';
import { readReceipts } from './b011-receipts';
import { projectDraftElectricity, projectR3mo } from './b011-r3mo-projection';
import { linesAboveRegistered, blockedLines } from '../lib/r3mo-electricity';
import { brandV3EnabledForOrg } from './brand-v3';
import { svc } from './db';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { assertPerm, can } from './perms';
import { FlowError } from './errors';
import { isUuid } from './repair-rules';
import type { Session } from './types';
import * as ds from './deposit-settlement';
import * as ev from './deposit-settlement-evidence';
import { isMoveOutNoticeEnabled } from './move-out-notice';
import * as proof from './deposit-settlement-refund-proof';
import { recordDepositTopup } from './mf3-deposit-topup';
import { r3moMessage, type R3moMessage } from './b011-r3mo-copy';

type Form<F extends (...args: never[]) => unknown> = Parameters<F>[1];
export type R3moCommand =
 | { action: 'addElectricity'; form: Form<typeof ds.addPostLeaseElectricity> }
 | { action: 'open'; form: { requestId: string; leaseId: string } }
 | { action: 'edit'; form: Exclude<Form<typeof ds.addOrUpdateLine>, { op: 'set_deposit' }> }
 | { action: 'evidenceLink'; form: Form<typeof ds.changeEvidence> }
 | { action: 'addBill'; form: Form<typeof ds.addUnpaidBill> }
 | { action: 'attach'; form: Form<typeof ds.attachEvidence> }
 | { action: 'prepareRefundProof'; form: Form<typeof proof.prepareRefundProofUpload> }
 | { action: 'prepareUpload'; form: Form<typeof ev.prepareSettlementEvidenceUpload> }
 | { action: 'picker'; form: Form<typeof ev.settlementHandoverEvidencePicker> }
 | { action: 'send'; form: Form<typeof ds.finalizeSettlement>; uploadsPending: boolean; notReceived?: boolean; electricityChecked?: ElectricityChecked }
 | { action: 'refund'; form: Form<typeof ds.recordPayment> }
 | { action: 'topup'; form: Form<typeof recordDepositTopup> }
 | { action: 'saveDraft'; lines: Array<{ clientId: string; form: Exclude<Form<typeof ds.addOrUpdateLine>, { op: 'set_deposit' } | { op: 'set_keeper' } | { op: 'begin_correction' | 'cancel_correction' }>
     /** MGT-170-AC8: a new line for this registered period, with an amount entered by staff. */ & { registrationId?: string } }> };
/** MGT-170-AC8: the lines above the registered electricity that staff ticked in the confirmation, with the amounts they saw. */
export type ElectricityChecked = { lineId: string; amountMinor: string }[];
export type R3moCode = ds.SettlementFailure | 'stale' | 'bills' | 'owner_report' | 'over_refund' | 'off' | 'unavailable'
 | 'uploads_pending' | 'deposit_unrecorded' | 'electricity_unchecked' | 'deposit_source_unavailable' | 'not_attempted' | 'upload_type' | 'upload_size' | 'partial_save';
export type R3moFailure = { ok: false; reason: R3moCode; message?: R3moMessage; fields?: Partial<Record<'category'|'amountMinor',R3moMessage>> };
export type R3moResult = (ds.DepositSettlementWriteResult | ds.RefundResult | Awaited<ReturnType<typeof recordDepositTopup>> | R3moFailure) & { message?: R3moMessage };
/** A missing MF-2 source is distinct from an authoritative empty list. Never supplied by request input. */
export type ReceiptSource = (session: Session, leaseId: string) => Promise<{ state: 'ready'; amountsMinor: string[]; keeper?: DepositKeeper } | { state: 'unavailable' }>;
export type R3moDeps = {
 transaction?: typeof svc; v3?: typeof brandV3EnabledForOrg;
 fullBill?: (orgId:string) => Promise<unknown>;
 enabled?: (session: Session) => Promise<boolean>;
 receipts?: ReceiptSource;
 gateways?: Partial<{ addElectricity: typeof ds.addPostLeaseElectricity; addBill: typeof ds.addUnpaidBill; open: typeof ds.openSettlement; edit: typeof ds.addOrUpdateLine; attach: typeof ds.attachEvidence; evidenceLink: typeof ds.changeEvidence;
 send: typeof ds.finalizeSettlement; refund: typeof ds.recordPayment; topup: typeof recordDepositTopup;
 leaving: typeof leavingSigns; preview: typeof previewSettlement; notice: (session: Session) => Promise<boolean>;
 view: typeof ds.depositSettlementView; prepare: typeof ev.prepareSettlementEvidenceUpload; picker: typeof ev.settlementHandoverEvidencePicker }>;
};
export async function r3moEnabled(s: Session, deps: R3moDeps = {}): Promise<boolean> {
 try {
  if (!await (deps.v3 ?? brandV3EnabledForOrg)(s.orgId)) return false;
  if (deps.enabled) return await deps.enabled(s);
  // Flag lookup only: do not run permission or lease readers before OFF is decided.
  return await (deps.transaction ?? svc)(s.userId, async c => {
   const r = await c.query<{ enabled: boolean }>(`SELECT EXISTS(SELECT 1 FROM public.organizations o WHERE o.id=$1 AND coalesce(o.live_org_id,o.id)=$2 AND o.environment::text=$3 AND o.feature_flags->'deposit_settlement'='true'::jsonb AND EXISTS(SELECT 1 FROM public.platform_settings p WHERE p.key='deposit_settlement' AND p.value->'enabled'='true'::jsonb AND jsonb_typeof(p.value->'allowed_org_ids')='array' AND p.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))) enabled`, [s.orgId,s.liveOrgId,s.environment]);
   return r.rows[0]?.enabled === true;
  });
 } catch { return false; }
}
async function admission(input: Session) {
 const s = await guardEffectiveSession(input, 'pay.record');
 if (s.kind !== 'staff' || !['admin','manager','accountant'].includes(s.role ?? '')) throw new FlowError('errors.forbidden');
 assertPerm(s, 'pay.record');
 return s;
}
const failure = (reason: R3moCode, read = false): R3moFailure => ({ ok: false, reason, ...(r3moMessage(reason, read) ? { message: r3moMessage(reason, read) } : {}) });
function mapped<T extends { ok: boolean; reason?: R3moCode }>(r: T): T & { message?: R3moMessage } {
 return !r.ok && r.reason ? { ...r, ...failure(r.reason) } : r;
}
export function sumDepositReceipts(amounts: string[]): string {
 let total = BigInt(0);
 for (const a of amounts) {
  if (!/^(0|[1-9][0-9]{0,15})$/.test(a)) throw new Error('Invalid receipt amount');
  total += BigInt(a);
 }
 if (total > BigInt('1000000000000000')) throw new Error('Deposit exceeds gateway bound');
 return total.toString();
}
/** MGT-168-AC12: who keeps the received deposit, as stored with its receipts. A voided receipt says nothing; receipts that differ, or
 * one without a keeper, are not known. */
export type DepositKeeper = 'owner' | 'company' | null;
export function depositKeeper(receipts: unknown): DepositKeeper {
 if (!Array.isArray(receipts)) return null;
 const last = new Map<string, { revision: number; eventType: string; depositCustodian?: unknown }>();
 for (const row of receipts) if (row.revision > (last.get(row.receiptId)?.revision ?? 0)) last.set(row.receiptId, row);
 const keepers = new Set([...last.values()].filter(row => row.eventType !== 'void').map(row => row.depositCustodian));
 const [only] = keepers;
 return keepers.size === 1 && (only === 'owner' || only === 'company') ? only : null;
}
async function actualDeposit(s: Session, leaseId: string, deps: R3moDeps) {
 const source = deps.receipts ? await deps.receipts(s, leaseId) : await readReceipts(s, async()=>leaseId, deps).then(r=>r.status==='ready' && typeof r.amountMinor==='string' ? {state:'ready' as const,amountsMinor:[r.amountMinor],keeper:depositKeeper(r.receipts)} : {state:'unavailable' as const});
 return source?.state === 'ready' ? { amountMinor: sumDepositReceipts(source.amountsMinor), keeper: source.keeper ?? null } : null;
}
function validateLine(form: Form<typeof ds.addOrUpdateLine>): R3moFailure | null {
 if (form.op !== 'save_line') return null;
 const fields: NonNullable<R3moFailure['fields']> = {};
 if(typeof form.category !== 'string' || !form.category.trim()) fields.category={key:'categoryRequired'};
 if(typeof form.amountMinor !== 'string' || !form.amountMinor.trim()) fields.amountMinor={key:'amountRequired'};
 else if(!/^[1-9][0-9]*$/.test(form.amountMinor)) fields.amountMinor={key:'amountPositive'};
 return Object.keys(fields).length ? {ok:false,reason:'invalid',fields,message:{key:'invalidFields'}} : null;
}
/** Server-only adapter. readInput stays lazy so OFF never reads a request, params or bytes. */
const TERMS_ACTIONS = new Set<string>(['addElectricity','addBill','open','edit','saveDraft','evidenceLink','attach','prepareUpload','send']);
export async function r3moAction(input: Session, readInput: () => Promise<R3moCommand>, deps: R3moDeps = {}, route?: 'addElectricity') {
 if (route === 'addElectricity' && !await fullBillEnabledForOrg(input.orgId, deps.fullBill)) return failure('disabled');
 if (!await r3moEnabled(input, deps)) return failure('disabled');
 try {
  let s = await admission(input);
  if (route === 'addElectricity') {
   s = await guardEffectiveSession(s, 'leases.edit');
   assertPerm(s, 'leases.edit');
  }
  const command = await readInput(), g = deps.gateways ?? {};
  if (!command || typeof command !== 'object') return failure('invalid');
  // Legacy body-only requests cannot be recognized before decoding; refuse them as OFF when the flag is off.
  if (command.action==='addElectricity' && route!=='addElectricity' && !await fullBillEnabledForOrg(s.orgId,deps.fullBill)) return failure('disabled');
  // 1124b #320 「Split by duty」: actions that change settlement terms also need leases.edit; money actions
  // (refund, topup, prepareRefundProof) stay pay.record; the picker keeps its own admission.
  if (TERMS_ACTIONS.has(command.action)) {
   s = await guardEffectiveSession(s, 'leases.edit');
   assertPerm(s, 'leases.edit');
  }
  if ((command.action==='addElectricity') !== (route==='addElectricity')) return failure('invalid');
  if (command.action === 'saveDraft') {
   if (!Array.isArray(command.lines) || command.lines.length === 0 || command.lines.length > 100) return failure('invalid');
   // Caller retains each original requestId and expectedRevision on retry. Once saved, carry the returned
   // revision to the next row. A terminal failure leaves subsequent rows unattempted, never silently re-based.
   const rows: Array<{ clientId: string; result: R3moResult; message?: R3moMessage }> = [];
   let revision: string | undefined, stopped = false;
   const ids = new Set<string>();
   for (const row of command.lines) {
    if (!row || typeof row.clientId !== 'string' || ids.has(row.clientId) || !row.form || !['save_line','remove_line'].includes(row.form.op)) return failure('invalid');
    if (row.form.leaseId !== command.lines[0].form.leaseId || row.form.settlementId !== command.lines[0].form.settlementId) return failure('invalid');
    ids.add(row.clientId);
   }
   for (const row of command.lines) {
    if (stopped) { rows.push({ clientId: row.clientId, result: failure('not_attempted') }); continue; }
    const { registrationId, ...form } = { ...row.form, expectedRevision: revision ?? row.form.expectedRevision };
    const result = validateLine(form) ?? (registrationId !== undefined && form.op === 'save_line' && !form.lineId
     ? await (g.addElectricity ?? ds.addPostLeaseElectricity)(s, { requestId: form.requestId, leaseId: form.leaseId, settlementId: form.settlementId, expectedRevision: form.expectedRevision,
      registrationId, byHand: { category: form.category, amountMinor: form.amountMinor, note: form.note } }, deps)
     : await (g.edit ?? ds.addOrUpdateLine)(s, form, deps));
    rows.push({ clientId: row.clientId, result: mapped(result), ...(!result.ok ? {message:{key:'lineFailed'} as R3moMessage} : {}) });
    if (result.ok) revision = result.revision; else stopped = true;
   }
   return { ok: !stopped, reason: stopped ? 'partial_save' : undefined, revision, rows,
    message: { key: stopped ? 'saveFailed' : 'draftSaved' } satisfies R3moMessage };
  }
  const f = command.form;
  if (!f || !isUuid(f.leaseId)) return failure('invalid');
  switch (command.action) {
   case 'addElectricity': return mapped(await (g.addElectricity ?? ds.addPostLeaseElectricity)(s, command.form, deps));
   case 'addBill': return mapped(await (g.addBill ?? ds.addUnpaidBill)(s, command.form, deps));
   case 'open': {
    // PR-097(a): SQL derives the source inside its lease lock; no pre-open amount read.
    return mapped(await (g.open ?? ds.openSettlement)(s, { requestId:command.form.requestId, leaseId:command.form.leaseId }, deps));
   }
   case 'edit':
    if (!['save_line','remove_line','begin_correction','cancel_correction','set_keeper'].includes(command.form.op)) return failure('invalid');
    return validateLine(command.form) ?? mapped(await (g.edit ?? ds.addOrUpdateLine)(s, command.form, deps));
   case 'evidenceLink': return mapped(await (g.evidenceLink ?? ds.changeEvidence)(s, command.form, deps));
   case 'attach':
    if (command.form.source?.kind === 'handover_attachment' && s.role === 'accountant') return failure('forbidden');
    return mapped(await (g.attach ?? ds.attachEvidence)(s, command.form, deps));
   case 'prepareRefundProof':
    { const r = await proof.prepareRefundProofUpload(s, command.form, deps); return { ok: r.status === 'prepared', ...r }; }
   case 'prepareUpload': {
    const f = command.form;
    if (!['image/jpeg','image/png','image/webp','application/pdf'].includes(f.mime)) return { ...failure('upload_type'), message: { key: 'uploadType' } satisfies R3moMessage };
    if (f.size > 5*1024*1024) return { ...failure('upload_size'), message: { key: 'uploadSize' } satisfies R3moMessage };
    const r = await (g.prepare ?? ev.prepareSettlementEvidenceUpload)(s, f, deps);
    return { ok: r.status === 'prepared', ...r, ...(r.status === 'limit' ? { message: { key: 'uploadLimit' } satisfies R3moMessage } : {}) };
   }
   case 'picker':
    if (s.role === 'accountant') return failure('forbidden');
    return { ok: true, items: await (g.picker ?? ev.settlementHandoverEvidencePicker)(s, command.form, deps) };
   case 'send':
    if (command.uploadsPending !== false) return { ...failure('uploads_pending'), message: { key: 'uploading' } satisfies R3moMessage };
    {
     const read = await (g.view ?? ds.depositSettlementView)(s, command.form.leaseId, deps);
     if (read.state !== 'ready') return failure('failed');
     // MGT-168-AC11: with an agreed deposit and nothing received, only staff who said so send it. The sent NT$0 is the record.
     if (command.notReceived !== true && command.form.expectedDepositMinor === '0' && /^[1-9]/.test(String(read.view.agreedDepositMinor ?? ''))) return failure('deposit_unrecorded');
     // MGT-170-AC8: more than was registered is sent only with the tick for exactly this amount. The settlement can't change between this
     // read and the send: the send refuses every revision but the one the form was read at.
     const checked = Array.isArray(command.electricityChecked) ? command.electricityChecked : [], electricity = projectDraftElectricity(read.view);
     if (linesAboveRegistered(electricity.lines, electricity.rows).some(l => !checked.some(x => x?.lineId === l.lineId && x.amountMinor === l.amountMinor))) return failure('electricity_unchecked');
     if (blockedLines(electricity.lines, electricity.rows, electricity.left).length) return failure('electricity_replaced');
     const sent = mapped(await (g.send ?? ds.finalizeSettlement)(s, command.form, deps));
     if (sent.ok || sent.reason !== 'stale') return sent;
     // A move-out day or a lease saved between this read and the send: the send refused, and the line says why.
     const now = await (g.view ?? ds.depositSettlementView)(s, command.form.leaseId, deps), later = now.state === 'ready' ? projectDraftElectricity(now.view) : null;
     return later && blockedLines(later.lines, later.rows, later.left).length ? failure('electricity_replaced') : sent;
    }
   case 'refund': {
    const r = await (g.refund ?? ds.recordPayment)(s, command.form, deps);
    // Keep amount in minor units; the view's currency/minorUnit formats c, never Number/float conversion.
    return !r.ok && r.reason === 'over_refund' ? { ...r, message: { key: 'overRefund' } satisfies R3moMessage } : mapped(r);
   }
   case 'topup': return mapped(await (g.topup ?? recordDepositTopup)(s, command.form, { ...deps, v3: async () => true }));
   default: return failure('invalid');
  }
 } catch (e) { return failure(e instanceof FlowError && e.key === 'errors.forbidden' ? 'forbidden' : 'failed'); }
}
/** MGT-193-AC4: nobody is leaving and nothing was entered yet, so the tab first shows 「尚未有退租通知。」.
 * canStart = this viewer gets 「開始退租結算」; recordNotice = with 「記下退租通知」 under it (the move-out notice feature is on). */
export type R3moStart = { canStart: boolean; recordNotice?: true };
/** MGT-193-AC4: any of these signs, and 退租結算 opens without the extra step: a move-out notice, a recorded move-out
 * date, an end date that has passed (the property's calendar), or a lease that ended or was terminated. Null: no such
 * lease in this organization. The service role reads one lease, scoped by organization, after the permission check. */
export async function leavingSigns(input: Session, leaseId: string, deps: R3moDeps = {}): Promise<boolean | null> {
 const s = await guardEffectiveSession(input, 'pay.record');
 assertPerm(s, 'pay.record');
 return await (deps.transaction ?? svc)(s.userId, async c => {
  await c.query("SET LOCAL statement_timeout = '2s'");
  const row = (await c.query<{ leaving: boolean }>(`SELECT (l.moved_out_on IS NOT NULL OR l.terminated_on IS NOT NULL
    OR l.status::text IN ('ended','terminated') OR coalesce(l.end_date < day.today, false) OR n.planned_on IS NOT NULL) AS leaving
   FROM public.leases l JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
   CROSS JOIN LATERAL (SELECT (clock_timestamp() AT TIME ZONE p.timezone)::date AS today) day
   LEFT JOIN LATERAL app.read_effective_move_out_notice(l.org_id,l.id,day.today) n ON true
   WHERE l.org_id=$1 AND l.id=$2`, [s.orgId, leaseId])).rows[0];
  return row ? row.leaving === true : null;
 });
}
/** MGT-193-AC4: what a new settlement would hold (deposit, currency, unbilled electricity), read without saving one.
 * The approved gateways run inside a savepoint that is always rolled back, so no draft, revision, audit row or request
 * row is left, and the figures are the ones 「先存草稿」 will really start from. `state`: this lease can't have one. */
export async function previewSettlement(input: Session, leaseId: string, deps: R3moDeps = {}): Promise<ds.SettlementRead | { state: 'state' } | { state: 'exists' }> {
 const s = await guardEffectiveSession(input, 'leases.edit');
 assertPerm(s, 'leases.edit'); // the gateways check pay.record as well
 return await (deps.transaction ?? svc)(s.userId, async c => {
  await c.query('SAVEPOINT r3mo_preview');
  try {
   const within = { transaction: (async (_user: string | null, fn: (client: typeof c) => Promise<unknown>) => await fn(c)) as typeof svc };
   const opened = await ds.openSettlement(s, { requestId: randomUUID(), leaseId }, within);
   if (opened.ok) return await ds.depositSettlementView(s, leaseId, within);
   const known = (['state', 'exists', 'forbidden'] as const).find(reason => reason === opened.reason);
   return { state: known ?? 'unavailable' };
  } finally { await c.query('ROLLBACK TO SAVEPOINT r3mo_preview'); }
 });
}
export type R3moRead = { state: 'off'|'forbidden'|'unavailable'|'invalid'; message?: R3moMessage } | { state:'none'; canEditTerms:boolean; start?: R3moStart } | { state:'ready'; start?: R3moStart; view: ReturnType<typeof projectR3mo> & { actualDeposit: {state:'ready';amountMinor:string;keeper:DepositKeeper}|{state:'unavailable'}; canPickHandover:boolean; canEditTerms:boolean;
 /** MGT-193-AC4: nothing is saved yet (settlementId is empty); the first line or 「先存草稿」 creates the draft. */ unsaved?: true } };
/** Page loader, no React. It never creates a draft: a lease without one gets an unsaved view (MGT-193-AC4). */
export async function loadR3mo(input: Session, readLease: () => Promise<string>, deps: R3moDeps = {}): Promise<R3moRead> {
 if (!await r3moEnabled(input, deps)) return { state: 'off' as const };
 try {
  const s = await admission(input), leaseId = await readLease();
  if (!isUuid(leaseId)) return { state: 'invalid' as const };
  const readView = () => (deps.gateways?.view ?? ds.depositSettlementView)(s, leaseId, deps);
  const canEditTerms = can(s, 'leases.edit');
  let read = await readView(), unsaved = false, noSettlement = false;
  if (read.state === 'none' && canEditTerms) {
   const preview = await (deps.gateways?.preview ?? previewSettlement)(s, leaseId, deps);
   // Someone saved the first draft between the two reads: show theirs.
   if (preview.state === 'exists') read = await readView();
   else if (preview.state === 'state') noSettlement = true;
   else { read = preview; unsaved = preview.state === 'ready'; }
  }
  if (read.state !== 'ready' && read.state !== 'none') return { state: read.state, message: r3moMessage(read.state, true) };
  // A draft without lines counts as none; anything sent or entered shows at once.
  const projected = read.state === 'ready' ? projectR3mo(read.view) : null;
  const started = projected !== null && (Number(projected.sentVersion) > 0 || projected.versions.length > 0 || projected.lines.length > 0);
  let start: { start?: R3moStart } = {};
  if (!started) {
   const leaving = await (deps.gateways?.leaving ?? leavingSigns)(s, leaseId, deps);
   if (leaving === null) return { state: 'invalid' as const };
   if (!leaving || noSettlement) {
    const canStart = canEditTerms && projected !== null;
    // An unreadable flag is off: the link is an extra, the start button is not.
    const notice = canStart && await (deps.gateways?.notice ?? (x => (deps.transaction ?? svc)(x.userId, c => isMoveOutNoticeEnabled(c, x.orgId))))(s).catch(() => false);
    start = { start: { canStart, ...(notice ? { recordNotice: true as const } : {}) } };
   }
  }
  if (projected === null) return { state: 'none', canEditTerms, ...start };
  const deposit = await actualDeposit(s, leaseId, deps);
  return { state: 'ready' as const, ...start, view: { ...projected, ...(unsaved ? { settlementId: '', unsaved: true as const } : {}), actualDeposit: deposit === null
   ? { state: 'unavailable' as const } : { state: 'ready' as const, ...deposit }, canPickHandover: s.role !== 'accountant', canEditTerms } };
 } catch (e) { const code = e instanceof FlowError && e.key === 'errors.forbidden' ? 'forbidden' : 'unavailable'; return { state: code, message: r3moMessage(code, true) }; }
}
/** LPQ-69 path: admission before byte reception; authorization repeats after storage I/O. */
export async function uploadR3mo(input: Session, readForm: () => Promise<Form<typeof ev.uploadSettlementEvidenceBytes>>,
 receive: (signal: AbortSignal) => Promise<Uint8Array>, deps: R3moDeps & Parameters<typeof ev.uploadSettlementEvidenceBytes>[3] = {}) {
 if (!await r3moEnabled(input, deps)) return failure('disabled');
 try { return await ev.uploadSettlementEvidenceBytes(await admission(input), await readForm(), receive, deps); }
 catch (e) { return failure(e instanceof FlowError && e.key === 'errors.forbidden' ? 'forbidden' : 'failed'); }
}

export async function readR3moEvidence(input: Session, readForm: () => Promise<Form<typeof ev.openSettlementEvidence>>, deps: R3moDeps & Parameters<typeof ev.openSettlementEvidence>[2] = {}) {
 if (!await r3moEnabled(input, deps)) return failure('disabled');
 try { const file = await ev.openSettlementEvidence(await admission(input), await readForm(), deps); return file ?? failure('unavailable', true); }
 catch (e) { return failure(e instanceof FlowError && e.key === 'errors.forbidden' ? 'forbidden' : 'unavailable', true); }
}
/** Bounded binary receiver; LPQ-69 invokes this only after its DB authorization and cancels on timeout. */
export async function receiveR3moBytes(request: Request, signal: AbortSignal): Promise<Uint8Array> {
 const max = 5*1024*1024;
 const length = Number(request.headers.get('content-length') ?? 0);
 if (!Number.isFinite(length) || length > max || length < 0 || !request.body) throw new FlowError('errors.photoSize');
 const reader = request.body.getReader(), chunks: Uint8Array[] = [];
 let size = 0;
 const abort = () => { void reader.cancel().catch(() => {}); };
 signal.addEventListener('abort', abort, { once: true });
 try {
  signal.throwIfAborted();
  for (;;) {
   const {done,value} = await reader.read(); signal.throwIfAborted(); if(done) break;
   size += value.length;
   if(size > max) { abort(); throw new FlowError('errors.photoSize'); }
   chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset=0;
  for(const chunk of chunks) { bytes.set(chunk,offset); offset+=chunk.length; }
  return bytes;
 } finally { signal.removeEventListener('abort',abort); reader.releaseLock(); }
}

/** MGT-168-AC6: lazy OFF gate before reading proof metadata or bytes. */
export async function uploadR3moRefundProof(input: Session, readForm: () => Promise<Form<typeof proof.uploadRefundProofBytes>>,
 receive: (signal: AbortSignal) => Promise<Uint8Array>, deps: R3moDeps & Parameters<typeof proof.uploadRefundProofBytes>[3] = {}) {
 if (!await r3moEnabled(input, deps)) return failure('disabled');
 try { return await proof.uploadRefundProofBytes(await admission(input), await readForm(), receive, deps); }
 catch (e) { return failure(e instanceof FlowError && e.key === 'errors.forbidden' ? 'forbidden' : 'failed'); }
}
export async function readR3moRefundProof(input: Session, readForm: () => Promise<Form<typeof proof.openRefundProof>>, deps: R3moDeps & Parameters<typeof proof.openRefundProof>[2] = {}) {
 if (!await r3moEnabled(input, deps)) return failure('disabled');
 try { return await proof.openRefundProof(await admission(input), await readForm(), deps) ?? failure('unavailable', true); }
 catch (e) { return failure(e instanceof FlowError && e.key === 'errors.forbidden' ? 'forbidden' : 'unavailable', true); }
}
