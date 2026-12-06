import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { requireOrgScope } from './org-guard';
import { assertProjectedTenantPersona } from './db';

// DR-1 AC4/AC6, round-5 edge cases: tenant kind is authority input even without
// an adapter marker. No callback may run until projection or tenant-only proof.
export function compile(file: string, deps: Record<string, unknown>) {
  const js = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- module-mock export map (test only)
  const exports: Record<string, any> = {};
  new Function('require', 'exports', js)((name: string) => {
    assert.ok(name in deps, `unmapped dependency ${name}`); return deps[name];
  }, exports);
  return exports;
}
test('DR-1 R6 scope retains tenant kind without a contact marker; other kinds add nothing', () => {
  const scope = requireOrgScope({ orgId: 'org', environment: 'live', kind: 'tenant', sessionId: 'session' } as never);
  assert.deepEqual(scope, { orgId: 'org', environment: 'live', kind: 'tenant' });
  assert.deepEqual(requireOrgScope({ orgId: 'org', environment: 'live', kind: 'staff' } as never), { orgId: 'org', environment: 'live' });
});
test('DR-1 R5 unadapted tenant cannot skip same-transaction admission', async () => {
  let queries = 0;
  await assert.rejects(assertProjectedTenantPersona({ query: async () => {
    queries++; return { rows: [{ admitted: false }] };
  } } as never, { userId: 'user', orgId: 'org', kind: 'tenant' } as never), /errors.forbidden/);
  assert.ok(queries > 0);
});

import * as execution from './tenant-execution';
import * as orgGuard from './org-guard';
import { FlowError } from './errors';
import * as crypto from 'node:crypto';
import type { Session } from './types';
const org = '11111111-1111-4111-8111-111111111111';
const user = '22222222-2222-4222-8222-222222222222';
const session = { userId: user, orgId: org, environment: 'live', kind: 'tenant', sessionId: 'session' } as Session;
function transactionHarness(opts: { intent?: boolean; resolved?: object | null; admitted?: boolean; projected?: boolean; bearer?: boolean } = {}) {
  const log: string[] = [];
  class Client {
    connection = { stream: { on() {}, end() {}, writable: false }, end() {} };
    on() {} once() {} async connect() {} async end() {}
    async query(sql: string) {
      log.push(sql);
      return { rows: [{ admitted: opts.admitted ?? false, projected: opts.projected ?? false }] };
    }
  }
  const db = compile('src/server/db.ts', {
    './tenant-execution': execution, './request-identity': {
      requestTenantIntent: async () => opts.intent ?? false,
      requestTenantIdentity: async () => opts.resolved ?? null,
    }, './errors': { FlowError, mapDbError: (e: unknown) => e, logServerError() {} },
    'node:crypto': crypto, pg: { Client }, './after-response': {}, './org-scope': {
      readEnvChoice: async () => null, resolveStaffOrg: async () => ({ orgId: org, environment: 'live' }),
    }, './usage-events': { withUsageTransaction: async (_c: unknown, fn: () => unknown) => fn() },
    'next/headers': { cookies: async () => ({ get: () => opts.bearer ? { value: 'synthetic' } : undefined }) },
  });
  return { db, log, Client };
}
for (const entry of ['tx', 'svc', 'svcOn'] as const) {
  test(`DR-1 R5 ${entry}: missing persona cannot fall through; tenant-only proof is same transaction`, async () => {
    for (const admitted of [false, true]) {
      execution.rememberTenantSession(undefined);
      const h = transactionHarness({ admitted }); let callbacks = 0;
      const fn = async () => { callbacks++; h.log.push('CALLER'); };
      const scope = requireOrgScope(session);
      const run = () => entry === 'tx' ? h.db.tx(user, fn, scope)
        : entry === 'svcOn' ? h.db.svcOn(new h.Client(), user, fn, { scope }) : h.db.svc(user, fn, { scope });
      if (admitted) await run(); else await assert.rejects(run(), /errors.forbidden/);
      assert.equal(callbacks, admitted ? 1 : 0);
      assert.ok(h.log.findIndex(s => s.includes('dual_role_tenant_only')) > h.log.indexOf('BEGIN'));
      assert.equal(h.log.some(s => s.includes('b041_bearer_projection')), false);
      assert.equal(h.log.at(-1), admitted ? 'COMMIT' : 'ROLLBACK');
    }
  });
  test(`DR-1 R5 ${entry}: projection precedes role/callback and never sets staff B041 GUCs`, async () => {
    execution.rememberTenantSession(undefined);
    const h = transactionHarness({ intent: true, bearer: true, admitted: true, projected: true,
      resolved: { orgId: org, environment: 'live', tenantPersonaContactId: 'contact' } });
    const fn = async () => h.log.push('CALLER');
    if (entry === 'tx') await h.db.tx(user, fn, requireOrgScope(session));
    else if (entry === 'svc') await h.db.svc(user, fn, { scope: requireOrgScope(session) });
    else await h.db.svcOn(new h.Client(), user, fn, { scope: requireOrgScope(session) });
    assert.equal(h.log.some(s => s.includes('b041_bearer_projection')), false);
    assert.ok(h.log.findIndex(s => s.includes('dual_role_tenant_project')) < h.log.indexOf('SET LOCAL ROLE authenticated'));
    assert.ok(h.log.indexOf('SET LOCAL ROLE authenticated') < h.log.indexOf('CALLER'));
    assert.equal(h.log.includes('SET LOCAL ROLE service_role'), false);
  });
}
test('DR-1 R6 unscoped svc: intent alone never denies; a resolved persona is projected; no intent is legacy', async () => {
  execution.rememberTenantSession(undefined);
  // Intent without a resolved persona (flag OFF, staff on /login?portal=tenant, new user): legacy, no extra SQL.
  const intentOnly = transactionHarness({ intent: true, bearer: true });
  await intentOnly.db.svc(user, async () => intentOnly.log.push('CALLER'));
  assert.ok(intentOnly.log.includes('SET LOCAL ROLE service_role'));
  assert.equal(intentOnly.log.some(s => /dual_role_tenant_(only|project)/.test(s)), false);
  // Intent with a resolved persona: projected and attenuated, never service_role.
  const persona = transactionHarness({ intent: true, bearer: true, admitted: true,
    resolved: { orgId: org, environment: 'live', tenantPersonaContactId: 'contact' } });
  await persona.db.svc(user, async () => persona.log.push('CALLER'));
  assert.ok(persona.log.some(s => s.includes('dual_role_tenant_project')));
  assert.equal(persona.log.includes('SET LOCAL ROLE service_role'), false);
  // A resolved persona without a bearer cannot run.
  const noBearer = transactionHarness({ intent: true, resolved: { orgId: org, environment: 'live', tenantPersonaContactId: 'contact' } });
  await assert.rejects(noBearer.db.svc(user, async () => assert.fail('callback')), /errors.forbidden/);
  const legacy = transactionHarness();
  await legacy.db.svc(user, async () => legacy.log.push('CALLER'));
  assert.ok(legacy.log.includes('SET LOCAL ROLE service_role'));
  assert.equal(legacy.log.some(s => s.includes('dual_role_tenant_only')), false);
});
function authorityHarness(h: ReturnType<typeof transactionHarness>) {
  const file = 'src/server/b017-custom-role-governance.ts';
  const deps: Record<string, unknown> = {};
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  source.forEachChild(n => { if (ts.isImportDeclaration(n)) deps[(n.moduleSpecifier as ts.StringLiteral).text] = {}; });
  return compile(file, { ...deps, './tenant-execution': execution, './org-guard': orgGuard,
    './request-identity': { withTenantPersona: async (s: Session) => s }, './db': h.db,
    './errors': { FlowError }, './b017-admission': { customRolesAdmitted: () => false },
  });
}
test('DR-1 R6 guard carries unadapted tenant into a hand-built scope across await and deferred work', async () => {
  for (const admitted of [true, false]) {
    execution.rememberTenantSession(undefined);
    const h = transactionHarness({ admitted }); const guard = authorityHarness(h);
    await guard.guardEffectiveSession(session, null);
    assert.equal(h.log.length, 0, 'the guard itself opens no transaction');
    await new Promise<void>(resolve => setImmediate(resolve));
    const run = h.db.tx(user, async () => h.log.push('CALLER'), { orgId: org, environment: 'live' });
    if (admitted) await run; else await assert.rejects(run, /errors.forbidden/);
    assert.equal(h.log.filter(s => s.includes('dual_role_tenant_only')).length, 1);
    assert.equal(h.log.includes('CALLER'), admitted);
  }
  execution.rememberTenantSession(undefined);
});
test('DR-1 R6 both authority wrappers inside the owning tx reject unadapted active staff before any operation', async () => {
  const h = transactionHarness({ admitted: false }); const guard = authorityHarness(h);
  for (const name of ['withEffectiveAuthority', 'withEffectiveReadAuthority']) {
    await assert.rejects(h.db.tx(user, (client: unknown) => guard[name](client, session, null, () => assert.fail('callback')),
      requireOrgScope(session)), /errors.forbidden/);
  }
  execution.rememberTenantSession(undefined);
});
test('DR-1 R6 carried tenant with a scope for another org is proven against that org, never staff authority', async () => {
  execution.rememberTenantSession(session);
  const denied = transactionHarness({ admitted: false });
  await assert.rejects(denied.db.tx(user, () => assert.fail('callback'), { orgId: 'foreign', environment: 'live' }), /errors.forbidden/);
  assert.equal(denied.log.some(s => s.includes('b041_bearer_projection')), false);
  // A carried persona for org A never projects into org B.
  execution.rememberTenantSession({ ...session, tenantPersonaContactId: 'contact' });
  const persona = transactionHarness({ admitted: true, bearer: true });
  await assert.rejects(persona.db.tx(user, () => assert.fail('callback'), { orgId: 'foreign', environment: 'live' }), /errors.forbidden/);
  execution.rememberTenantSession(undefined);
});

import { middleware } from '../middleware';
import { NextRequest } from 'next/server';
import * as orgScope from './org-scope';
import * as portalRole from './portal-role';
import * as personaPolicy from './dual-role-tenant-persona';
import * as consent from './consent';

test('DR-1 R5 real middleware -> readSession -> resolveIdentity on tenant API; lease cookie shares one decision', async () => {
  for (const [path, referer, expected] of [
    ['/api/tenant-intent', '', 'tenant'],
    ['/api/notification-center/open', 'https://local.test/t', 'tenant'],
    ['/api/line/bind', 'https://local.test/liff?portal=tenant&mode=manage', 'tenant'],
    ['/api/notification-center/open', 'https://evil.test/t', 'staff'],
    ['/api/notification-center/open', '', 'staff'],
    ['/liff?portal=tenant&mode=login', '', 'staff'],
  ]) {
    const response = middleware(new NextRequest(`https://local.test${path}`, { headers: {
      referer, 'x-condola-tenant-request': 'tenant', 'x-condola-entry-mode': 'manage', 'x-pathname': '/t',
    } }));
    const forwarded = new Headers();
    for (const key of ['x-pathname', 'x-condola-tenant-request', 'x-condola-entry-mode']) {
      forwarded.set(key, response.headers.get(`x-middleware-request-${key}`) ?? '');
    }
    const transport = { headers: async () => forwarded, cookies: async () => ({ get: (name: string) => {
      const value = ({ condola_session: 'synthetic', condola_org: org, condola_env: 'live', condola_lease: 'lease-cookie' } as Record<string,string>)[name];
      return value ? { value } : undefined;
    } }) };
    let identityReads = 0;
    const client = { query: async (sql: string) => {
      if (sql.includes('FROM auth_sessions s')) return { rows: [{ session_id: 'session', user_id: user,
        consent: consent.buildStoredConsent('signup'), name: '', email: '' }] };
      if (sql.includes('UPDATE auth_sessions')) return { rows: [] };
      identityReads++;
      if (sql.includes('FROM org_members m') && !sql.includes('FROM contacts c')) return { rows: [{ org_id: org, role: 'manager', live_enabled: true, has_live_data: false }] };
      if (sql.includes('dual_role_tenant_persona')) return { rows: [{ value: { enabled: true, allowed_org_ids: [org], expires_at: '2099-12-31T00:00:00Z' }, feature_flags: { dual_role_tenant_persona: true } }] };
      if (sql.includes('FROM contacts c')) return { rows: [{ id: 'contact', is_owner: false }] };
      throw new Error(`unexpected SQL ${sql}`);
    } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- module-mock export map (test only)
    const adapter: Record<string, any> = {};
    const core = compile('src/server/identity.ts', { './request-identity': adapter,
      './dual-role-tenant-persona': personaPolicy, './org-scope': orgScope, './portal-role': portalRole });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- module-mock export map (test only)
    Object.assign(adapter, compile('src/server/request-identity.ts', { react: { cache: (fn: () => any) => fn } // Route Handler: no React cache dispatcher.
    , 'next/headers': transport, './db': { withClient: () => assert.fail('duplicate decision/connection') },
    './identity': core, './errors': { FlowError }, './dual-role-tenant-persona': personaPolicy }));
    const loader = compile('src/server/session.ts', {
      './b017-custom-role-governance': { resolveCustomRoleSessionOn: async (_c: unknown, s: Session) => s },
      './consent': consent, 'node:crypto': crypto, 'next/headers': transport, 'next/navigation': {},
      react: { cache: (fn: unknown) => fn }, '@/i18n': { isLocale: () => false },
      './db': { withClient: async (fn: (c: unknown) => unknown) => fn(client) }, './identity': core,
      './partner-consent': { readPartnerStateOn: async () => ({ required: false }) }, './auth': { SESSION_COOKIE: 'condola_session' },
      './org-scope': orgScope, './portal-role': portalRole, './sandbox': {},
    });
    const s = await loader.readSession();
    assert.equal(s.kind, expected, path + ' ' + referer);
    assert.equal(s.tenantPersonaContactId, undefined, 'pinned loader remains unmodified');
    const count = identityReads;
    if (expected === 'tenant') {
      assert.equal((await adapter.requestTenantIdentity(user)).tenantPersonaContactId, 'contact');
      assert.equal(identityReads, count, 'same cache key with condola_lease present');
    }
  }
});

test('DR-1 R6 standalone audit: a persona is admitted in its own bounded tx; tenant-only and staff keep the legacy write', async () => {
  for (const mode of ['denied', 'carried', 'minted'] as const) {
    execution.rememberTenantSession(mode === 'minted' ? undefined : { ...session, tenantPersonaContactId: 'contact' });
    const h = transactionHarness({ admitted: mode !== 'denied', projected: mode !== 'denied', intent: mode === 'minted', bearer: mode !== 'minted',
      resolved: mode === 'minted' ? { orgId: org, tenantPersonaContactId: 'contact' } : null });
    let auditParams: unknown[] | undefined;
    const writer = compile('src/server/audit-write.ts', {
      './tenant-execution': execution,
      './request-identity': { requestTenantIntent: async () => mode === 'minted',
        requestTenantIdentity: async () => mode === 'minted' ? { orgId: org, tenantPersonaContactId: 'contact' } : null },
      './audit-read': { maskAuditText: (text: string) => ({ text, masked: false }) }, './errors': { FlowError },
      './db': { ...h.db, withClient: async (fn: (c: unknown) => unknown) => {
        const c = new h.Client(); return fn({ query: async (sql: string, args: unknown[]) => {
          if (sql.includes('INSERT INTO audit_log')) auditParams = args;
          return c.query(sql);
        } });
      } },
    });
    const run = () => writer.recordAudit({ orgId: org, actorUserId: user, actorRole: 'manager',
      ...(mode === 'minted' ? { bearerHash: 'synthetic-minted-hash' } : {}) },
    { table: 'auth_events', rowId: 'event', action: 'insert', eventType: 'event' });
    if (mode === 'denied') { await assert.rejects(run(), /errors.forbidden/); assert.equal(auditParams,undefined); }
    else { await run(); assert.equal(auditParams?.[2], 'tenant'); }
    assert.equal(h.log.at(-1), mode === 'denied' ? 'ROLLBACK' : 'COMMIT');
    assert.equal(h.log.some(s => s.includes('b041_bearer_projection')), false);
    execution.rememberTenantSession(undefined);
  }
  // Tenant-only actor or intent without a persona: the legacy single INSERT, actor role unchanged.
  for (const intent of [false, true]) {
    execution.rememberTenantSession(session);
    const sql: string[] = []; let params: unknown[] | undefined;
    const writer = compile('src/server/audit-write.ts', {
      './tenant-execution': execution, './request-identity': { requestTenantIdentity: async () => null, requestTenantIntent: async () => intent },
      './audit-read': { maskAuditText: (text: string) => ({ text, masked: false }) }, './errors': { FlowError },
      './db': { query: async (q: string, a: unknown[]) => { sql.push(q); params = a; return { rows: [] }; },
        withClient: () => assert.fail('no bounded tx'), admitTenant: () => assert.fail('no admission'),
        assertProjectedTenantPersona: () => assert.fail('no proof'), requestSessionTokenHash: async () => null },
    });
    await writer.recordAudit({ orgId: org, actorUserId: user, actorRole: 'tenant' }, { table: 'auth_events', rowId: 'e', action: 'insert', eventType: 'e' });
    assert.equal(sql.length, 1); assert.equal(params?.[2], 'tenant');
    execution.rememberTenantSession(undefined);
  }
});

test('DR-1 R5 new SQL privilege inventory includes every helper and preserves replacement ACLs', () => {
  const sql = readFileSync('supabase/migrations/20261215100000_dual_role_tenant_isolation.sql','utf8');
  const inventory = readFileSync('supabase/rpc-allowlist.txt','utf8');
  const gate = readFileSync('scripts/check-function-privileges.sh','utf8');
  for (const [, name] of sql.matchAll(/CREATE FUNCTION app\.(\w+)\(/g)) {
    assert.ok(inventory.includes(`app.${name}(`),name);
    assert.ok(gate.includes(`app.${name}(`),name);
    assert.match(sql,new RegExp(`REVOKE ALL ON FUNCTION app\\.${name}\\([^;]*FROM PUBLIC,anon`));
  }
  assert.match(sql,/app\.dual_role_tenant_request\(\) AND auth\.uid\(\) IS NOT NULL/);
  assert.match(sql,/app\.dual_role_tenant_current\(NEW\.org_id,NEW\.actor_user_id\)/);
});


test.beforeEach(t => {
  if (!("after" in t)) throw new Error("Expected test context");
  execution.rememberTenantSession(undefined);
  t.after(() => execution.rememberTenantSession(undefined));
});
test('DR-1 R5 failed admission query is forbidden, never a legacy fallback', async () => {
  await assert.rejects(assertProjectedTenantPersona({ query: async () => { throw new Error('lookup failed'); } } as never,
    { ...session }), /errors.forbidden/);
});

test('DR-1 R6 a non-tenant Session under tenant intent is refused only when this request resolved the persona', async () => {
  for (const persona of [true, false]) {
    const adapter = compile('src/server/request-identity.ts', {
      react: { cache: (fn: unknown) => fn }, './db': { withClient: async () => persona
        ? { kind: 'tenant', orgId: org, environment: 'live', tenantPersonaContactId: 'contact' } : { kind: 'staff', orgId: org } },
      './identity': {}, './errors': { FlowError },
      './dual-role-tenant-persona': { tenantPersonaRequested: () => true },
      'next/headers': { headers: async () => new Headers({ 'x-pathname': '/t' }), cookies: async () => ({ get: () => undefined }) },
    });
    for (const kind of ['staff', 'owner']) {
      const run = adapter.withTenantPersona({ ...session, kind });
      if (persona) await assert.rejects(run, /errors.forbidden/); else assert.equal((await run).kind, kind);
    }
  }
});

test('DR-1 R6 signing wrappers without a page guard pass the session scope', () => {
  for (const file of ['esign/repo.ts', 'esign/flow.ts', 'esign/v3.ts']) {
    const source = ts.createSourceFile(file, readFileSync('src/server/' + file, 'utf8'), ts.ScriptTarget.Latest, true);
    let checked = 0;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && /^(?:this\.run|svc|\(deps\.transaction \?\? svc\))$/.test(node.expression.getText(source))) {
        const actor = node.arguments[0]?.getText(source);
        if (actor && /^(?:actor|session|r\.session)\.userId$/.test(actor)) {
          assert.equal(node.arguments[2]?.getText(source), `{ scope: ${actor.slice(0, -7)} }`, file);
          checked++;
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    assert.ok(checked > 0, file);
  }
  const v3 = readFileSync('src/server/esign/v3.ts', 'utf8');
  assert.match(v3, /this\.run = \(actor, work, options\) => run\(actor,[\s\S]*?\}, options\)/);
});
