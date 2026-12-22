import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { buildStoredConsent } from './consent';
import * as consent from './consent';
import { isUuid } from './repair-rules';
import type { Session } from './types';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const session: Session = { userId: id(1), sessionId: id(2), orgId: id(3), liveOrgId: id(3), environment: 'live', kind: 'tenant', role: null, leaseId: null, locale: 'en', calendar: 'gregorian', name: '', email: '', consent: buildStoredConsent('signup') };
type Lease = { lease_id: string; status: string; end_date: string | null; terminated_on?: string | null; role?: string };
function harness(options: { rows?: Lease[]; contexts?: boolean[]; fail?: 'guard' | 'tx' | 'query' | 'authority' } = {}) {
  const calls: string[] = [], sql: string[] = [], errors: unknown[] = [];
  let contexts = 0;
  const client = { query: async (text: string, values: unknown[]) => {
    calls.push('query'); sql.push(text);
    assert.deepEqual(values, [session.orgId, session.userId, session.sessionId, session.liveOrgId, session.environment]);
    if (options.fail === 'query') throw new Error('synthetic query error');
    if (text.startsWith('SELECT 1')) return { rowCount: (options.contexts?.[contexts++] ?? true) ? 1 : 0, rows: [] };
    assert.match(text, /l\.status IN \('ended',\s*'terminated'\)/);
    assert.match(text, /app\.is_lease_tenant\(l\.id\)/);
    assert.match(text, /lp\.org_id=l\.org_id/);
    assert.match(text, /lp\.role IN \('primary',\s*'co_tenant'\)/);
    assert.match(text, /o\.feature_flags->'handover_records'='true'::jsonb/);
    assert.match(text, /p\.key='handover_records'/);
    assert.match(text, /p\.value->'enabled'='true'::jsonb/);
    assert.match(text, /p\.value->'allowed_org_ids' @> jsonb_build_array\(o\.id::text\)/);
    assert.match(text, /c\.user_id=\$2::uuid AND c\.is_tenant AND c\.archived_at IS NULL/);
    assert.match(text, /l\.org_id=o\.id/);
    assert.match(text, /o\.environment::text=\$5/);
    assert.match(text, /ORDER BY coalesce\(l\.terminated_on,\s*l\.end_date\) DESC NULLS LAST,\s*l\.id DESC LIMIT 1/);
    assert.match(text, /^SELECT l\.id::text lease_id FROM/);
    assert.doesNotMatch(text, /service_role|INSERT|UPDATE|DELETE/);
    // Model just the asserted SQL ordering/filtering; actual RLS is covered by DB integration.
    const rows = (options.rows ?? []).filter(r => ['ended', 'terminated'].includes(r.status) && ['primary','co_tenant'].includes(r.role ?? 'primary')).sort((a, b) =>
      (b.terminated_on ?? b.end_date ?? '').localeCompare(a.terminated_on ?? a.end_date ?? '') || b.lease_id.localeCompare(a.lease_id));
    return { rows: rows.slice(0, 1).map(({ lease_id }) => ({ lease_id })) };
  } };
  const mocks: Record<string, unknown> = {
    '@/server/b017-custom-role-governance': {
      guardEffectiveSession: async (s: Session, key: null) => { calls.push('guard'); assert.equal(key, null); if (options.fail === 'guard') throw new Error('guard'); return s; },
      withEffectiveAuthority: async (c: unknown, s: Session, key: null, fn: () => Promise<unknown>) => {
        calls.push('authority'); assert.equal(c, client); assert.equal(s, session); assert.equal(key, null);
        const result = await fn(); if (options.fail === 'authority') throw new Error('authority'); return result;
      },
    },
    './consent': consent,
    './db': { tx: async (user: string, fn: (c: unknown) => Promise<unknown>, scope: unknown, opts: unknown) => {
      calls.push('tx'); assert.equal(user, session.userId); assert.deepEqual(scope, { orgId: session.orgId, environment: session.environment }); assert.deepEqual(opts, { readOnly: true });
      if (options.fail === 'tx') throw new Error('tx'); return fn(client);
    } },
    './errors': { logServerError: (event: string, error: unknown) => { assert.equal(event, 'tenant_latest_closed_lease_for_handover'); errors.push(error); } },
    './brand-v3': {}, // MGT-190 messages only; this reader never uses it.
    './repair-rules': { isUuid }, './tenant-signed-pdf-rules': { tenantSignedPdfGloballyEnabled: () => false },
  };
  const code = ts.transpileModule(readFileSync('src/server/tenant-lease-history.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, (s: Session) => Promise<unknown>> = {};
  new Function('require', 'exports', code)((name: string) => { assert.ok(name in mocks, name); return mocks[name]; }, exports);
  return { read: (s = session) => exports.tenantLatestClosedLeaseForHandover(s), calls, sql, errors };
}

for (const status of ['ended', 'terminated']) test(`TEN-58-AC1/AC2: single ${status} lease, no selected lease, bounded tenant-authorized read`, async () => {
  const h = harness({ rows: [{ lease_id: id(10), status, end_date: '2026-11-01' }] });
  assert.deepEqual(await h.read(), { state: 'ready', leaseId: id(10) });
  assert.deepEqual(h.calls, ['guard', 'tx', 'authority', 'query', 'query', 'query']);
});

test('TEN-58-AC1/AC2: newest end date wins, then descending id; null ends last; pending/active ignored', async () => {
  const h = harness({ rows: [
    { lease_id: id(40), status: 'ended', end_date: '2026-10-01' },
    { lease_id: id(10), status: 'ended', end_date: '2026-11-01' },
    { lease_id: id(20), status: 'terminated', end_date: '2026-11-01' },
    { lease_id: id(50), status: 'terminated', end_date: null },
    { lease_id: id(60), status: 'active', end_date: '2090-01-01' },
    { lease_id: id(70), status: 'pending_signature', end_date: '2090-01-01' },
  ] });
  assert.deepEqual(await h.read(), { state: 'ready', leaseId: id(20) });
  assert.equal(h.sql.length, 3);
});

test('TEN-58-AC1/AC2: empty and stale pre/post context fail closed', async () => {
  assert.deepEqual(await harness().read(), { state: 'ready', leaseId: null });
  for (const contexts of [[false], [true, false]]) {
    const h = harness({ contexts, rows: [{ lease_id: id(10), status: 'terminated', end_date: '2026-11-01' }] });
    assert.deepEqual(await h.read(), { state: 'unavailable' });
    assert.equal(h.sql.length, contexts.length === 1 ? 1 : 3);
  }
});

test('TEN-58-AC1/AC2: invalid session/consent never opens a transaction', async () => {
  for (const patch of [{ consent: null }, { consent: { ...session.consent!, terms_version: 'old' } }, { consent: { ...session.consent!, privacy_version: 'old' } }, { kind: 'staff' }, { role: 'admin' }, { needsSandbox: true }, { userId: 'bad' }, { sessionId: 'bad' }, { orgId: 'bad' }, { liveOrgId: 'bad' }, { environment: 'bad' }]) {
    const h = harness();
    assert.deepEqual(await h.read({ ...session, ...patch } as Session), { state: 'unavailable' });
    assert.deepEqual(h.calls, ['guard']);
  }
});

test('TEN-58-AC1/AC2: guard, transaction, query and authority errors log and return unavailable', async () => {
  for (const fail of ['guard', 'tx', 'query', 'authority'] as const) {
    const h = harness({ fail });
    assert.deepEqual(await h.read(), { state: 'unavailable' });
    assert.equal(h.errors.length, 1);
  }
});

// Spec-Change: Ron review r1, 2026-11-28; TEN-58-AC1/AC2 actual closure date and admission roles.
test('TEN-58-AC1/AC2 r1: actual termination beats contract end; occupants cannot win', async () => {
  const h = harness({ rows: [
    { lease_id: id(10), status: 'ended', end_date: '2026-11-01', role: 'co_tenant' },
    { lease_id: id(20), status: 'terminated', end_date: '2099-12-31', terminated_on: '2026-10-01' },
    { lease_id: id(30), status: 'ended', end_date: '2099-12-31', role: 'occupant' },
  ] });
  assert.deepEqual(await h.read(), { state: 'ready', leaseId: id(10) });
});
