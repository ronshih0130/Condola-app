import { svc } from './db';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { assertPerm } from './perms';
import { FlowError } from './errors';
import { isUuid } from './repair-rules';
import type { Session } from './types';

/**
 * B-135(b) / MGT-83-AC1/AC5/AC6: deposit-custodian owner setting and per-property override.
 * The database commands app.b135b_read_custodian / app.b135b_set_custodian re-check the session pins,
 * the org flag, the role and settings.edit; this adapter only admits early and maps answers.
 */
export type CustodianValue = 'owner' | 'company';
export type CustodianKind = 'owner' | 'property';
export type CustodianAnswer = { status: string; [key: string]: unknown };
export type OwnerCustodianView = { status: 'ok'; name: string; canEdit: boolean; custodian: CustodianValue | null; effectiveAt: string | null };
export type PropertyCustodianView = {
  status: 'ok'; name: string; canEdit: boolean;
  override: CustodianValue | null; overrideAt: string | null;
  ownerContactId: string | null; ownerCustodian: CustodianValue | null;
  resolved: CustodianValue | null; source: 'property' | 'owner' | 'missing';
};
export type CustodianCommand = { requestId: string; kind: CustodianKind; target: string; custodian: CustodianValue | null };
type Deps = { transaction?: typeof svc; enabled?: (s: CustodianOrgPins) => Promise<boolean> };
/** The org pins the flag read needs (a Session satisfies it). */
export type CustodianOrgPins = { userId: string; orgId: string; liveOrgId: string; environment: string };

export async function custodianSettingsEnabled(s: CustodianOrgPins, deps: Deps = {}): Promise<boolean> {
  try {
    if (deps.enabled) return await deps.enabled(s);
    return await (deps.transaction ?? svc)(s.userId, async c => (await c.query<{ enabled: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM public.organizations o WHERE o.id=$1 AND coalesce(o.live_org_id,o.id)=$2 AND o.environment::text=$3
        AND o.feature_flags->'b135b_custodian_settings'='true'::jsonb) enabled`, [s.orgId, s.liveOrgId, s.environment])).rows[0]?.enabled === true);
  } catch { return false; }
}

/** Staff admin, manager or accountant only; writes admin only. The database command re-checks all of it. */
function admitRole(s: Session, write: boolean): Session {
  if (s.kind !== 'staff' || !['admin', 'manager', 'accountant'].includes(s.role ?? '')) throw new FlowError('errors.forbidden');
  if (write && s.role !== 'admin') throw new FlowError('errors.forbidden');
  return s;
}

async function call(s: Session, sql: string, args: unknown[], deps: Deps): Promise<CustodianAnswer> {
  return (deps.transaction ?? svc)(s.userId, async c => {
    await c.query("SET LOCAL statement_timeout='5s'");
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [s.orgId, s.environment]);
    const r = (await c.query<{ result: CustodianAnswer }>(sql, args)).rows[0]?.result;
    if (!r || typeof r.status !== 'string') throw new Error('Invalid custodian gateway answer');
    return r;
  });
}

const pins = (s: Session) => [s.orgId, s.liveOrgId, s.environment, s.sessionId];
const failed = (e: unknown): CustodianAnswer =>
  ({ status: (e instanceof FlowError && e.key === 'errors.forbidden') || (e as { code?: string })?.code === '42501' ? 'forbidden' : 'unavailable' });

/** Read for the owner S2-custodian page or the property 金流設定 page. Callers check the flag first (route: withFlagGate; pages:
 * custodianSettingsEnabled before rendering); the database command re-checks it and answers `disabled`. */
export async function readCustodian(input: Session, kind: CustodianKind, target: string, deps: Deps = {}): Promise<CustodianAnswer> {
  try {
    const s = admitRole(await guardEffectiveSession(input, 'props.view'), false);
    assertPerm(s, 'props.view');
    if (!['owner', 'property'].includes(kind) || !isUuid(target)) return { status: 'invalid' };
    return await call(s, 'SELECT app.b135b_read_custodian($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid) result', [...pins(s), kind, target], deps);
  } catch (e) { return failed(e); }
}

/** Admin-only change. `custodian` null on a property restores inheritance from the owner. */
export async function setCustodian(input: Session, read: () => Promise<CustodianCommand>, deps: Deps = {}): Promise<CustodianAnswer> {
  try {
    const s = admitRole(await guardEffectiveSession(input, 'settings.edit'), true);
    assertPerm(s, 'settings.edit');
    const f = await read();
    if (!f || !isUuid(f.requestId) || !isUuid(f.target) || !['owner', 'property'].includes(f.kind)) return { status: 'invalid' };
    if (f.custodian !== null && f.custodian !== 'owner' && f.custodian !== 'company') return { status: 'invalid' };
    if (f.kind === 'owner' && f.custodian === null) return { status: 'invalid' };
    return await call(s, 'SELECT app.b135b_set_custodian($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::text,$7::uuid,$8::text) result',
      [...pins(s), f.requestId, f.kind, f.target, f.custodian], deps);
  } catch (e) { return failed(e); }
}
