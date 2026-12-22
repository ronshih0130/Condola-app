import { guardEffectiveSession } from './b017-custom-role-governance';
import { brandV2Enabled } from './brand-v2';
import { svc } from './db';
import { FlowError } from './errors';
import { assertPaidOn } from './paid-date';
import { isUuid } from './repair-rules';
import { screenshotMeta, screenshotBytes, sealScreenshotObject, readScreenshotObject, SCREENSHOT_MAX_BYTES } from './b086-storage';
import { scheduleOwnerReportKick } from './line/owner-report-kick';
import type { Session } from './types';

type Deps = { transaction?: typeof svc; seal?: typeof sealScreenshotObject; read?: typeof readScreenshotObject };
type Meta = { path: string; mime: string; size: number; sha256: string | null };
export async function screenshotsEnabledForOrg(orgId: string, lookup = async (id: string) => svc(null, async c =>
  (await c.query<{ on: boolean }>('SELECT app.b086_enabled($1::uuid,$2::boolean) AS on', [id,brandV2Enabled()])).rows[0]?.on === true)) {
  try { return isUuid(orgId) && await lookup(orgId) === true; } catch { return false; }
}
const pins = (s: Session) => [s.orgId, s.liveOrgId, s.environment, s.sessionId];
function ids(...values: unknown[]) { if (!values.every(v => typeof v === 'string' && isUuid(v))) throw new FlowError('errors.required'); }
function meta(v: Record<string, unknown> | null | undefined, org: string): Meta {
  if (!v || typeof v.path !== 'string' || !v.path.startsWith(`org/${org}/payment-reports/`)
    || !/^org\/[a-f0-9-]{36}\/payment-reports\/[a-f0-9-]{36}\/sealed$/.test(v.path)
    || typeof v.mime !== 'string' || typeof v.size !== 'number'
    || (v.sha256 !== null && (typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256)))) throw new FlowError('errors.photoStorage');
  screenshotMeta(v.mime,v.size);
  return v as Meta;
}
async function run<T>(input: Session, deps: Deps, fn: (c: Parameters<Parameters<typeof svc>[1]>[0], s: Session) => Promise<T>) {
  const s = await guardEffectiveSession(input,'pay.record');
  ids(s.orgId,s.liveOrgId,s.sessionId,s.userId);
  return (deps.transaction ?? svc)(s.userId, async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)",[s.orgId,s.environment]);
    return fn(c,s);
  });
}
function result(v: Record<string, unknown> | undefined) {
  if (v?.status === 'disabled') throw new FlowError('errors.notFound');
  if (!v) throw new FlowError('errors.generic');
  return v;
}
export async function prepareScreenshot(input: Session, form: { requestId: string; leaseId: string; editPaymentId?: string; mime: string; size: number }, deps: Deps = {}) {
  ids(form.requestId,form.leaseId); if (form.editPaymentId) ids(form.editPaymentId); screenshotMeta(form.mime,form.size);
  return run(input,deps,async(c,s) => result((await c.query<{ result: Record<string, unknown> }>(
    'SELECT app.b086_prepare($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::text,$9::int,$10::boolean) result',
    [...pins(s),form.requestId,form.leaseId,form.editPaymentId ?? null,form.mime,form.size,brandV2Enabled()])).rows[0]?.result));
}
/** Receive/verify outside DB transactions; only sealing holds the winning intent lock. */
export async function uploadScreenshot(input: Session, intentId: string, receive: () => Promise<Uint8Array>, deps: Deps = {}) {
  ids(intentId);
  const sql = 'SELECT app.b086_bytes($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::text,$7::boolean) result';
  const before = await run(input,deps,async(c,s) => meta(result((await c.query<{result: Record<string,unknown>}>(
    sql,[...pins(s),intentId,null,brandV2Enabled()])).rows[0]?.result),s.orgId));
  if (before.path !== `org/${input.orgId}/payment-reports/${intentId}/sealed`) throw new FlowError('errors.photoStorage');
  const bytes = await receive();
  const hash = screenshotBytes(bytes,before.mime,before.size);
  if (before.sha256 !== null && before.sha256 !== hash) throw new FlowError('errors.photoStorage');
  return run(input,deps,async(c,s) => {
    // Atomically authorize and claim the hash before storage, serialized with competing uploads/GC.
    const after = meta(result((await c.query<{result: Record<string,unknown>}>(
      sql,[...pins(s),intentId,hash,brandV2Enabled()])).rows[0]?.result),s.orgId);
    if (after.path!==before.path || after.mime!==before.mime || after.size!==before.size || after.sha256!==hash) throw new FlowError('errors.photoStorage');
    await (deps.seal ?? sealScreenshotObject)(after.path,bytes,after.mime,hash);
    const final = meta(result((await c.query<{result: Record<string,unknown>}>(
      sql,[...pins(s),intentId,hash,brandV2Enabled()])).rows[0]?.result),s.orgId);
    if (final.sha256!==hash || final.path!==after.path || final.mime!==after.mime || final.size!==after.size) throw new FlowError('errors.photoStorage');
    return { status: 'verified' as const, intentId };
  });
}
export async function discardScreenshot(input: Session, intentId: string, deps: Deps = {}) {
  ids(intentId);
  return run(input,deps,async(c,s) => result((await c.query<{result: Record<string,unknown>}>(
    'SELECT app.b086_discard($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::boolean) result',[...pins(s),intentId,brandV2Enabled()])).rows[0]?.result));
}
export async function submitScreenshotReport(input: Session, form: {leaseId: string; screenshotIntentId: string; amountMinor: number; paidOn: string; last5: string; reference: string}, deps: Deps = {}) {
  if (input.kind !== 'tenant') throw new FlowError('errors.forbidden');
  ids(form.leaseId,form.screenshotIntentId);
  const { paymentId, freshScope } = await run(input,deps,async(c,s) => {
    const v = result((await c.query<{result: Record<string,unknown>}>(
      'SELECT app.b086_submit($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::bigint,$8::date,$9::text,$10::text,$11::boolean) result',
      [...pins(s),form.leaseId,form.screenshotIntentId,form.amountMinor,form.paidOn,form.last5,form.reference,brandV2Enabled()])).rows[0]?.result);
    if (v.status !== 'submitted' || typeof v.paymentId !== 'string' || !isUuid(v.paymentId)) throw new FlowError('errors.generic');
    if (v.replayed === false) await assertPaidOn(c,s.orgId,form.paidOn,'tenant');
    return { paymentId: v.paymentId, freshScope: v.replayed === false ? s : null };
  });
  if (freshScope) scheduleOwnerReportKick(freshScope, paymentId);
  return { status: 'submitted' as const, paymentId };
}
export async function openScreenshot(input: Session, form: {paymentId: string; view: 'own'|'confirm'|'history'|'owner'; statementId?: string}, deps: Deps = {}) {
  ids(form.paymentId); if (form.statementId) ids(form.statementId);
  const read = () => run(input,deps,async(c,s) => (await c.query<{result: Record<string,unknown> | null}>(
    'SELECT app.b086_read($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid,$7::text,$8::uuid,$9::boolean) result',
    [...pins(s),s.kind,form.paymentId,form.view,form.statementId ?? null,brandV2Enabled()])).rows[0]?.result);
  const value = await read(); if (!value) return null;
  const before = meta(value,input.orgId); if (!before.sha256) throw new FlowError('errors.photoStorage');
  const bytes = await (deps.read ?? readScreenshotObject)(before.path);
  if (screenshotBytes(bytes,before.mime,before.size) !== before.sha256) throw new FlowError('errors.photoStorage');
  const final = await read(); if (!final) throw new FlowError('errors.forbidden');
  const after = meta(final,input.orgId);
  if (after.path!==before.path || after.sha256!==before.sha256 || after.mime!==before.mime || after.size!==before.size) throw new FlowError('errors.forbidden');
  return {bytes,mime:before.mime};
}

/** MGT-169-AC3 (R10-PAY-SHOT-HIST): whether this viewer may see a screenshot of the report in 看紀錄, without reading the
 * object: the same app.b086_read admission and rules as openScreenshot's 'history' view (admin and manager; never the
 * accountant, MGT-136-AC4; nobody outside the organization). The bytes are only ever served by the existing GET route.
 * MGT-156-AC4/AC6 (J3, hub #281): a tenant session asks with the 'own' view instead, which app.b086_read admits only for
 * that tenant's own report; 'history' is never admitted for tenants.
 * MGT-156-AC5: owners use the gateway's 'owner' view, pinned to the issued statement. */
export async function screenshotListed(input: Session, paymentId: string, deps: Deps = {}, statementId?: string): Promise<boolean> {
  if (input.kind === 'owner' && !statementId) return false;
  ids(paymentId);
  if (input.kind === 'owner') ids(statementId);
  const value = await run(input,deps,async(c,s) => (await c.query<{result: Record<string,unknown> | null}>(
    'SELECT app.b086_read($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid,$7::text,$8::uuid,$9::boolean) result',
    [...pins(s),s.kind,paymentId,s.kind==='tenant'?'own':s.kind==='owner'?'owner':'history',s.kind==='owner'?statementId??null:null,brandV2Enabled()])).rows[0]?.result);
  return !!value && !!meta(value,input.orgId).sha256;
}

export const SCREENSHOT_BODY_DEADLINE_MS = 15_000;
export async function receiveScreenshot(request: Request, deadlineMs = SCREENSHOT_BODY_DEADLINE_MS) {
  const declared = Number(request.headers.get('content-length'));
  if (!Number.isInteger(declared) || declared<1 || declared>SCREENSHOT_MAX_BYTES || !request.body) throw new FlowError('errors.photoSize');
  const reader=request.body.getReader(), chunks: Uint8Array[]=[]; let size=0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve,reject) => {
    timer=setTimeout(() => { reject(new FlowError('errors.photoStorage')); void reader.cancel().catch(()=>undefined); },deadlineMs);
  });
  try { while(true) { const part=await Promise.race([reader.read(),deadline]); if(part.done) break; size+=part.value.length;
    if(size>declared || size>SCREENSHOT_MAX_BYTES) throw new FlowError('errors.photoSize'); chunks.push(part.value);
  } } finally { clearTimeout(timer); void reader.cancel().catch(()=>undefined); }
  if(size!==declared) throw new FlowError('errors.photoSize');
  return new Uint8Array(Buffer.concat(chunks,size));
}
