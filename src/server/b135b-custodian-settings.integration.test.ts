import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { ORG_ID, ORG2_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, owner: string, property: string;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = 'true';
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
});

test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

async function makeOwner(org = ORG_ID): Promise<string> {
  return (await db.query("INSERT INTO public.contacts(org_id,is_owner,display_name) VALUES($1,true,'Custodian fixture') RETURNING id", [org])).rows[0].id;
}
async function makeProperty(org = ORG_ID): Promise<string> {
  return (await db.query("INSERT INTO public.properties(org_id,name,country_code,currency,timezone) VALUES($1,'Custodian fixture','TW','TWD','Asia/Taipei') RETURNING id", [org])).rows[0].id;
}
async function link(contact: string, primary = true, from = '2000-01-01', to: string | null = null) {
  await db.query('INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from,effective_to) VALUES($1,$2,$3,$4,$5,$6)',
    [ORG_ID, property, contact, primary, from, to]);
}
test.beforeEach(async () => {
  owner = await makeOwner();
  property = await makeProperty();
});

type Answer = { status: string; version_id: string; effective_at: string; replayed?: boolean };
async function record(kind: 'owner' | 'property', target: string, value: string | null, request = randomUUID(), actor: string = USERS.admin): Promise<Answer> {
  return (await db.query(`SELECT app.b135_${kind}_custodian_record($1,$2,$3,$4,$5) result`, [ORG_ID,target,value,actor,request])).rows[0].result;
}
async function resolve(at?: string) {
  const result = await db.query('SELECT * FROM app.b135_resolve_custodian($1,$2,COALESCE($3::timestamptz,now()))', [ORG_ID,property,at ?? null]);
  assert.equal(result.rowCount, 1);
  return result.rows[0];
}
const missing = { custodian: null, source: 'missing', version_id: null };
function expected(answer: Answer, custodian: string, source: string) {
  assert.equal(answer.status, 'ok');
  return { custodian, source, version_id: answer.version_id };
}

test('B-135(b): owner inheritance, override, restore and historical lookup', async () => {
  await link(owner);
  assert.deepEqual(await resolve(), missing);
  const initial = await record('owner',owner,'owner');
  assert.deepEqual(await resolve(), expected(initial,'owner','owner'));
  await db.query('SELECT pg_sleep(0.01)');
  const override = await record('property',property,'company');
  assert.deepEqual(await resolve(), expected(override,'company','property'));
  assert.deepEqual(await resolve(initial.effective_at), expected(initial,'owner','owner'));
  await db.query('SELECT pg_sleep(0.01)');
  const restore = await record('property',property,null);
  assert.equal(restore.status,'ok');
  assert.deepEqual(await resolve(), expected(initial,'owner','owner'));
  assert.deepEqual(await resolve(override.effective_at), expected(override,'company','property'));
  await db.query('SELECT pg_sleep(0.01)');
  const later = await record('owner',owner,'company');
  assert.deepEqual(await resolve(), expected(later,'company','owner'));
  assert.deepEqual(await resolve(restore.effective_at), expected(initial,'owner','owner'));
});

test('B-135(b): zero or multiple effective primary rows do not supply an owner setting', async () => {
  const first = await record('owner',owner,'owner');
  assert.deepEqual(await resolve(), missing);
  await link(owner,false);
  assert.deepEqual(await resolve(), missing);
  await link(owner,true,'2001-01-01');
  assert.deepEqual(await resolve(), expected(first,'owner','owner'));
  const second = await makeOwner();
  await record('owner',second,'company');
  await link(second,true,'2000-01-01','2001-01-01');
  await link(second,true,'2099-01-01');
  assert.deepEqual(await resolve(), expected(first,'owner','owner'));
  await link(second,true,'2002-01-01');
  assert.deepEqual(await resolve(), missing);
  const override = await record('property',property,'company');
  assert.deepEqual(await resolve(), expected(override,'company','property'));
});

test('B-135(b): foreign targets and invalid values', async () => {
  assert.deepEqual(await record('owner',await makeOwner(ORG2_ID),'owner'), { status:'not_found' });
  assert.deepEqual(await record('property',await makeProperty(ORG2_ID),'owner'), { status:'not_found' });
  assert.deepEqual(await record('owner',owner,null), { status:'invalid' });
  for (const [kind,target] of [['owner',owner],['property',property]] as const) {
    assert.deepEqual(await record(kind,target,'tenant'), { status:'invalid' });
  }
});

test('B-135(b): replay is identical including restore NULL; different value, target or actor conflicts', async () => {
  for (const [kind,target,value,other] of [
    ['owner',owner,'owner',await makeOwner()],
    ['property',property,null,await makeProperty()],
  ] as const) {
    const request = randomUUID();
    const first = await record(kind,target,value,request);
    assert.equal(first.status,'ok');
    assert.deepEqual(await record(kind,target,value,request), {...first,replayed:true});
    assert.deepEqual(await record(kind,target,'company',request), {status:'conflict'});
    assert.deepEqual(await record(kind,other,value,request), {status:'conflict'});
    assert.deepEqual(await record(kind,target,value,request,USERS.manager), {status:'conflict'});
  }
});

test('B-135(b): history rejects UPDATE and DELETE on both tables', async () => {
  for (const [kind,target] of [['owner',owner],['property',property]] as const) {
    const saved = await record(kind,target,'owner');
    assert.equal(saved.status,'ok');
    const table = `app.b135_${kind}_custodian_versions`;
    const code = (e: unknown) => (e as {code:string}).code === '23514';
    await assert.rejects(() => db.query(`UPDATE ${table} SET custodian='company' WHERE id=$1`, [saved.version_id]), code);
    await assert.rejects(() => db.query(`DELETE FROM ${table} WHERE id=$1`, [saved.version_id]), code);
    assert.equal((await db.query(`SELECT custodian FROM ${table} WHERE id=$1`, [saved.version_id])).rows[0].custodian,'owner');
  }
});

// Access layer (MGT-83-AC5): the service-only command, the org flag and admin-only writes.
async function session(user: string): Promise<string> {
  const id = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [id, user, randomUUID()]);
  return id;
}
async function setFlag(on: boolean) {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('b135b_custodian_settings',$2::boolean) WHERE id=$1", [ORG_ID, on]);
}
type Pins = { activeOrg?: string; env?: string; sid?: string; sub?: string };
async function command(user: string, kind: string, target: string, value: string | null, request = randomUUID(), role = 'service_role', pins: Pins = {}) {
  const sid = pins.sid ?? await session(user);
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)", [pins.sub ?? user, pins.activeOrg ?? ORG_ID, pins.env ?? 'live']);
    await db.query(`SET LOCAL ROLE ${role}`);
    const result = (await db.query('SELECT app.b135b_set_custodian($1::uuid,$1::uuid,\'live\',$2::uuid,$3::uuid,$4::text,$5::uuid,$6::text) result',
      [ORG_ID, sid, request, kind, target, value])).rows[0].result;
    await db.query('COMMIT');
    return result;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  }
}
const versions = async () => Number((await db.query(`SELECT (SELECT count(*) FROM app.b135_owner_custodian_versions WHERE owner_contact_id=$1)
  +(SELECT count(*) FROM app.b135_property_custodian_versions WHERE property_id=$2) n`, [owner, property])).rows[0].n);

test('B-135(b) access: flag OFF writes nothing', async () => {
  await setFlag(false);
  assert.deepEqual(await command(USERS.admin, 'owner', owner, 'company'), { status: 'disabled' });
  assert.equal(await versions(), 0);
});

test('B-135(b) access: manager and accountant are refused; admin writes and is audited', async () => {
  await setFlag(true);
  try {
    for (const user of [USERS.manager, USERS.accountant]) {
      await assert.rejects(command(user, 'owner', owner, 'company'), (e: { code?: string }) => e.code === '42501');
      await assert.rejects(command(user, 'property', property, 'owner'), (e: { code?: string }) => e.code === '42501');
    }
    assert.equal(await versions(), 0);
    const request = randomUUID();
    const saved = await command(USERS.admin, 'owner', owner, 'company', request);
    assert.equal(saved.status, 'ok');
    assert.equal((await command(USERS.admin, 'owner', owner, 'company', request)).replayed, true);
    assert.deepEqual(await command(USERS.admin, 'owner', owner, 'owner', request), { status: 'conflict' });
    assert.equal((await command(USERS.admin, 'property', property, null)).status, 'ok');
    assert.deepEqual(await command(USERS.admin, 'lease', property, 'owner'), { status: 'invalid' });
    const audit = await db.query("SELECT count(*)::int n FROM public.audit_log WHERE org_id=$1 AND event_type='deposit_custodian_setting_changed' AND request_id=$2", [ORG_ID, request]);
    assert.equal(audit.rows[0].n, 1, 'one audit row; the replay adds none');
    assert.equal(await versions(), 2);
  } finally { await setFlag(false); }
});

test('B-135(b) access: no direct table access and no authenticated command', async () => {
  await setFlag(true);
  try {
    for (const role of ['authenticated', 'service_role', 'anon']) {
      for (const table of ['b135_owner_custodian_versions', 'b135_property_custodian_versions']) {
        await db.query('BEGIN');
        try {
          await db.query(`SET LOCAL ROLE ${role}`);
          await assert.rejects(db.query(`SELECT 1 FROM app.${table} LIMIT 1`), (e: { code?: string }) => e.code === '42501');
        } finally { await db.query('ROLLBACK'); }
      }
      if (role !== 'service_role') {
        await assert.rejects(command(USERS.admin, 'owner', owner, 'company', randomUUID(), role), (e: { code?: string }) => e.code === '42501');
      }
      await db.query('BEGIN');
      try {
        await db.query(`SET LOCAL ROLE ${role}`);
        await assert.rejects(db.query('SELECT * FROM app.b135_resolve_custodian($1,$2,now())', [ORG_ID, property]), (e: { code?: string }) => e.code === '42501');
      } finally { await db.query('ROLLBACK'); }
    }
    assert.equal(await versions(), 0);
  } finally { await setFlag(false); }
});

test('B-135(b) access: the flag is OFF by default after seeding', async () => {
  const flag = await db.query("SELECT feature_flags->'b135b_custodian_settings' AS v FROM public.organizations WHERE id=$1", [ORG_ID]);
  // Runs before any test turns the flag on only if ordered first; assert the seed itself never sets it.
  const seeded = await db.query("SELECT count(*)::int n FROM public.organizations WHERE feature_flags ? 'b135b_custodian_settings' AND feature_flags->'b135b_custodian_settings'='true'::jsonb");
  assert.equal(seeded.rows[0].n, 0, 'no seeded org has the flag ON');
  assert.notDeepEqual(flag.rows[0].v, true);
});

test('B-135(b) access: session pins, revoked or expired sessions and foreign targets are refused', async () => {
  await setFlag(true);
  try {
    const forbidden = (e: { code?: string }) => e.code === '42501';
    await assert.rejects(command(USERS.admin, 'owner', owner, 'company', randomUUID(), 'service_role', { activeOrg: ORG2_ID }), forbidden);
    await assert.rejects(command(USERS.admin, 'owner', owner, 'company', randomUUID(), 'service_role', { env: 'sandbox' }), forbidden);
    await assert.rejects(command(USERS.admin, 'owner', owner, 'company', randomUUID(), 'service_role', { sub: USERS.manager }), forbidden);
    const revoked = await session(USERS.admin);
    await db.query('UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1', [revoked]);
    await assert.rejects(command(USERS.admin, 'owner', owner, 'company', randomUUID(), 'service_role', { sid: revoked }), forbidden);
    const expired = await session(USERS.admin);
    await db.query("UPDATE public.auth_sessions SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [expired]);
    await assert.rejects(command(USERS.admin, 'owner', owner, 'company', randomUUID(), 'service_role', { sid: expired }), forbidden);
    assert.deepEqual(await command(USERS.admin, 'owner', await makeOwner(ORG2_ID), 'company'), { status: 'not_found' });
    assert.deepEqual(await command(USERS.admin, 'property', await makeProperty(ORG2_ID), 'company'), { status: 'not_found' });
    assert.equal(await versions(), 0);
  } finally { await setFlag(false); }
});

test('B-135(b) access: one request id is one change across owner and property; restore is audited', async () => {
  await setFlag(true);
  try {
    const request = randomUUID();
    assert.equal((await command(USERS.admin, 'owner', owner, 'owner', request)).status, 'ok');
    assert.deepEqual(await command(USERS.admin, 'property', property, 'company', request), { status: 'conflict' });
    const restore = randomUUID();
    assert.equal((await command(USERS.admin, 'property', property, null, restore)).status, 'ok');
    const audit = await db.query("SELECT new_row FROM public.audit_log WHERE org_id=$1 AND event_type='deposit_custodian_setting_changed' AND request_id=$2", [ORG_ID, restore]);
    assert.equal(audit.rowCount, 1);
    assert.equal(audit.rows[0].new_row.kind, 'property');
    assert.equal(audit.rows[0].new_row.custodian, null);
    assert.equal(await versions(), 2);
  } finally { await setFlag(false); }
});

test('B-135(b): saves in one transaction resolve in save order, never by random id', async () => {
  await link(owner);
  for (let i = 0; i < 20; i++) {
    await db.query('BEGIN');
    try {
      await db.query('SELECT app.b135_owner_custodian_record($1,$2,$3,$4,$5)', [ORG_ID, owner, i % 2 ? 'owner' : 'company', USERS.admin, randomUUID()]);
      await db.query('SELECT app.b135_owner_custodian_record($1,$2,$3,$4,$5)', [ORG_ID, owner, i % 2 ? 'company' : 'owner', USERS.admin, randomUUID()]);
      await db.query('SELECT app.b135_property_custodian_record($1,$2,$3,$4,$5)', [ORG_ID, property, 'company', USERS.admin, randomUUID()]);
      await db.query('SELECT app.b135_property_custodian_record($1,$2,$3,$4,$5)', [ORG_ID, property, null, USERS.admin, randomUUID()]);
      await db.query('COMMIT');
    } catch (e) { await db.query('ROLLBACK'); throw e; }
    const r = await resolve();
    assert.deepEqual([r.custodian, r.source], [i % 2 ? 'company' : 'owner', 'owner'], `iteration ${i}`);
  }
});

test('B-135(b): resolving without a time is an error, not missing', async () => {
  await assert.rejects(db.query('SELECT * FROM app.b135_resolve_custodian($1,$2,NULL)', [ORG_ID, property]), (e: { code?: string }) => e.code === '22004');
});

async function readAs(user: string, kind: string, target: string) {
  const sid = await session(user);
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [user, ORG_ID]);
    await db.query('SET LOCAL ROLE service_role');
    const result = (await db.query('SELECT app.b135b_read_custodian($1::uuid,$1::uuid,\'live\',$2::uuid,$3::text,$4::uuid) result', [ORG_ID, sid, kind, target])).rows[0].result;
    await db.query('COMMIT');
    return result;
  } catch (e) { await db.query('ROLLBACK'); throw e; }
}

test('B-135(b) read: other roles, revoked sessions and a missing target are refused or invalid (review R2)', async () => {
  await setFlag(true);
  try {
    const forbidden = (e: { code?: string }) => e.code === '42501';
    for (const user of [USERS.maintenance, USERS.tenant, USERS.owner]) await assert.rejects(readAs(user, 'owner', owner), forbidden);
    const sid = await session(USERS.admin);
    await db.query('UPDATE public.auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1', [sid]);
    await db.query('BEGIN');
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [USERS.admin, ORG_ID]);
      await db.query('SET LOCAL ROLE service_role');
      await assert.rejects(db.query('SELECT app.b135b_read_custodian($1::uuid,$1::uuid,\'live\',$2::uuid,\'owner\',$3::uuid) result', [ORG_ID, sid, owner]), forbidden);
    } finally { await db.query('ROLLBACK'); }
    assert.deepEqual(await readAs(USERS.admin, 'owner', null as unknown as string), { status: 'invalid' });
    assert.equal((await command(USERS.admin, 'property', property, 'company')).status, 'ok');
    assert.equal((await command(USERS.admin, 'property', property, null)).status, 'ok');
    const restored = await readAs(USERS.admin, 'property', property);
    assert.deepEqual([restored.override, restored.overrideAt], [null, null]);
  } finally { await setFlag(false); }
});

test('B-135(b) read: admin can edit, manager and accountant read only; property shows override, owner value and source', async () => {
  await setFlag(false);
  assert.deepEqual(await readAs(USERS.admin, 'property', property), { status: 'disabled' });
  await setFlag(true);
  try {
    await link(owner);
    const empty = await readAs(USERS.manager, 'property', property);
    assert.equal(empty.status, 'ok'); assert.equal(empty.canEdit, false);
    assert.equal(empty.override, null); assert.equal(empty.ownerContactId, owner); assert.equal(empty.ownerCustodian, null);
    assert.equal(empty.resolved, null); assert.equal(empty.source, 'missing');
    assert.equal((await command(USERS.admin, 'owner', owner, 'company')).status, 'ok');
    const inherit = await readAs(USERS.accountant, 'property', property);
    assert.deepEqual([inherit.canEdit, inherit.override, inherit.ownerCustodian, inherit.resolved, inherit.source], [false, null, 'company', 'company', 'owner']);
    assert.equal((await command(USERS.admin, 'property', property, 'owner')).status, 'ok');
    const over = await readAs(USERS.admin, 'property', property);
    assert.deepEqual([over.canEdit, over.override, over.ownerCustodian, over.resolved, over.source], [true, 'owner', 'company', 'owner', 'property']);
    const ownerView = await readAs(USERS.manager, 'owner', owner);
    assert.equal(typeof ownerView.name, 'string'); assert.equal(typeof over.name, 'string');
    assert.equal(over.name, (await db.query('SELECT name FROM public.properties WHERE id=$1', [property])).rows[0].name);
    assert.equal(ownerView.name, (await db.query('SELECT display_name FROM public.contacts WHERE id=$1', [owner])).rows[0].display_name);
    assert.deepEqual([ownerView.canEdit, ownerView.custodian], [false, 'company']);
    assert.deepEqual(await readAs(USERS.admin, 'owner', await makeOwner(ORG2_ID)), { status: 'not_found' });
    assert.deepEqual(await readAs(USERS.admin, 'property', await makeProperty(ORG2_ID)), { status: 'not_found' });
  } finally { await setFlag(false); }
});
