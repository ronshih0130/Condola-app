import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { ORG_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, lease: string;
const session = randomUUID();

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
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [session, USERS.admin, randomUUID()]);
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='deposit_settlement'", [ORG_ID]);
});

test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

test.beforeEach(async () => {
  lease = randomUUID();
  const inserted = await db.query(`INSERT INTO public.leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,created_by)
    SELECT $1,org_id,property_id,unit_id,target_unit_id,target_room_id,'ended','2020-01-01','2020-12-31',currency,100,100,$3
    FROM public.leases WHERE org_id=$2 AND status='active' ORDER BY id LIMIT 1`, [lease, ORG_ID, USERS.admin]);
  assert.equal(inserted.rowCount, 1, 'one isolated test lease');
});

type Answer = { status: string; receiptId: string; revision: number; sourceRevision: string; replayed: boolean };
// c / beforeCommit (B-135(b) PR 3 race tests): run on a second connection and hold the transaction open.
async function gateway(sql: string, args: unknown[], c: Client = db, beforeCommit?: () => Promise<void>): Promise<Answer> {
  await c.query('BEGIN');
  try {
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [USERS.admin, ORG_ID]);
    await c.query('SET LOCAL ROLE service_role');
    const result = (await c.query(sql, [ORG_ID, session, ...args])).rows[0].result;
    if (beforeCommit) await beforeCommit();
    await c.query('COMMIT');
    return result;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  }
}

async function write(receipt: string | null, revision: number | null, amount: string, source: string) {
  return gateway(`SELECT app.b011_receipt_write($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::int,
    '2026-11-26',$7::text,'cash',NULL::uuid,false,NULL::bigint,NULL::bigint,$8::bigint) result`,
  [randomUUID(), lease, receipt, revision, amount, source]);
}

async function voidReceipt(receipt: string, revision: number) {
  return gateway(`SELECT app.b011_receipt_void($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::int,'duplicate') result`,
  [randomUUID(), lease, receipt, revision]);
}

// Test-owner fixture simulates a pre-B-135 receipt (omits the new column) or a
// receipt stamped by the future B-049 setting. Never updates receipt history.
async function seedReceipt(custodian?: string) {
  const receipt = randomUUID();
  const column = custodian === undefined ? '' : ',deposit_custodian';
  const value = custodian === undefined ? '' : ',$5';
  const args = [ORG_ID, lease, receipt, USERS.admin, ...(custodian === undefined ? [] : [custodian])];
  await db.query(`WITH receipt AS (
    INSERT INTO app.deposit_receipts(id,org_id,lease_id,receipt_id,revision_no,received_on,amount_minor,currency,minor_unit,created_by,actor_role,request_id${column})
    SELECT $3,$1,$2,$3,1,'2026-11-26',20,l.currency,c.minor_unit,$4,'admin',gen_random_uuid()${value}
    FROM public.leases l JOIN public.currencies c ON c.code=l.currency WHERE l.org_id=$1 AND l.id=$2
    RETURNING org_id,lease_id,receipt_id,id)
    INSERT INTO app.deposit_receipt_heads SELECT org_id,lease_id,receipt_id,id FROM receipt`, args);
  await db.query('INSERT INTO app.deposit_receipt_state(org_id,lease_id,source_revision) VALUES($1,$2,1)', [ORG_ID, lease]);
  return receipt;
}

async function history(receipt: string) {
  return (await db.query('SELECT to_jsonb(r) row FROM app.deposit_receipts r WHERE org_id=$1 AND lease_id=$2 AND receipt_id=$3 ORDER BY revision_no', [ORG_ID, lease, receipt])).rows.map(r => r.row);
}

test('B-135 (c): new collection stamps owner, correction and void preserve it without mutating prior revisions', async () => {
  const recorded = await write(null, null, '20', '0');
  assert.equal(recorded.status, 'saved');
  assert.equal(recorded.revision, 1);
  const before = await history(recorded.receiptId);
  assert.equal(before.length, 1);
  assert.equal(before[0].deposit_custodian, 'owner');
  assert.equal((await write(recorded.receiptId, 1, '25', '1')).status, 'saved');
  const corrected = await history(recorded.receiptId);
  assert.equal(corrected.length, 2);
  assert.deepEqual(corrected[0], before[0]);
  assert.equal(corrected[1].deposit_custodian, 'owner');
  assert.equal((await voidReceipt(recorded.receiptId, 2)).status, 'saved');
  const voided = await history(recorded.receiptId);
  assert.equal(voided.length, 3);
  assert.deepEqual(voided.slice(0, 2), corrected);
  assert.equal(voided[2].event_type, 'void');
  assert.equal(voided[2].deposit_custodian, 'owner');
});

for (const custodian of [undefined, 'company'] as const) {
  test(`B-135 (c): ${custodian ?? 'legacy NULL'} is preserved on corrections and void, while new collections stamp owner`, async () => {
    const receipt = await seedReceipt(custodian);
    const before = await history(receipt);
    assert.equal(before.length, 1);
    assert.equal(before[0].deposit_custodian, custodian ?? null);
    const newReceipt = await write(null, null, '10', '1');
    assert.equal(newReceipt.status, 'saved');
    assert.equal((await history(newReceipt.receiptId))[0].deposit_custodian, 'owner');
    assert.deepEqual(await history(receipt), before);
    assert.equal((await write(receipt, 1, '25', '2')).status, 'saved');
    const corrected = await history(receipt);
    assert.equal(corrected.length, 2);
    assert.deepEqual(corrected[0], before[0]);
    assert.equal(corrected[1].deposit_custodian, custodian ?? null);
    assert.equal((await voidReceipt(receipt, 2)).status, 'saved');
    const final = await history(receipt);
    assert.equal(final.length, 3);
    assert.deepEqual(final.slice(0, 2), corrected);
    assert.equal(final[2].event_type, 'void');
    assert.equal(final[2].deposit_custodian, custodian ?? null);
  });
}

test('B-135 (c): nullable column has no default; CHECK rejects unsupported value and history stays immutable', async () => {
  const column = (await db.query(`SELECT is_nullable,column_default,data_type FROM information_schema.columns
    WHERE table_schema='app' AND table_name='deposit_receipts' AND column_name='deposit_custodian'`)).rows[0];
  assert.deepEqual(column, { is_nullable: 'YES', column_default: null, data_type: 'text' });
  await assert.rejects(() => seedReceipt('tenant'), (e: unknown) =>
    (e as { code: string; constraint: string }).code === '23514'
      && (e as { constraint: string }).constraint === 'deposit_receipts_deposit_custodian_check');
  const recorded = await write(null, null, '20', '0');
  assert.equal(recorded.status, 'saved');
  await assert.rejects(() => db.query("UPDATE app.deposit_receipts SET deposit_custodian='company' WHERE org_id=$1 AND receipt_id=$2", [ORG_ID, recorded.receiptId]),
    (e: unknown) => (e as { code: string }).code === '23514');
  assert.equal((await history(recorded.receiptId))[0].deposit_custodian, 'owner');
});

// ---- B-135(b) PR 3, MGT-83-AC6: with org flag b135b_custodian_settings ON, a new receipt stamps the setting in force.
// Version history is append-only, so each test builds its own state: a fresh single primary owner, plus a newest
// property row (an override, or NULL = inherit). Rows are inserted directly; the setting command is covered in
// b135b-custodian-settings.integration.test.ts.
async function setFlag(on: boolean) {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object('b135b_custodian_settings',$2::boolean) WHERE id=$1", [ORG_ID, on]);
}
async function leaseProperty(): Promise<string> {
  return (await db.query('SELECT property_id FROM public.leases WHERE org_id=$1 AND id=$2', [ORG_ID, lease])).rows[0].property_id;
}
async function freshPrimaryOwner(): Promise<string> {
  const property = await leaseProperty();
  const owner = (await db.query("INSERT INTO public.contacts(org_id,is_owner,display_name) VALUES($1,true,'Custodian stamp fixture') RETURNING id", [ORG_ID])).rows[0].id;
  await db.query('UPDATE public.property_owners SET is_primary=false WHERE org_id=$1 AND property_id=$2', [ORG_ID, property]);
  await db.query("INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from) VALUES($1,$2,$3,true,'2000-01-01')", [ORG_ID, property, owner]);
  return owner;
}
async function ownerSetting(owner: string, custodian: 'owner' | 'company') {
  await db.query('INSERT INTO app.b135_owner_custodian_versions(org_id,owner_contact_id,custodian,recorded_by,request_id) VALUES($1,$2,$3,$4,gen_random_uuid())', [ORG_ID, owner, custodian, USERS.admin]);
}
async function propertySetting(custodian: 'owner' | 'company' | null) {
  await db.query('INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,$3,$4,gen_random_uuid())', [ORG_ID, await leaseProperty(), custodian, USERS.admin]);
}
async function writeAs(request: string, receipt: string | null, revision: number | null, amount: string, source: string) {
  return gateway(`SELECT app.b011_receipt_write($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::int,
    '2026-11-26',$7::text,'cash',NULL::uuid,false,NULL::bigint,NULL::bigint,$8::bigint) result`,
  [request, lease, receipt, revision, amount, source]);
}
async function auditCustodian(request: string) {
  return (await db.query("SELECT new_row->>'depositCustodian' c FROM public.audit_log WHERE org_id=$1 AND request_id=$2", [ORG_ID, request])).rows.map(r => r.c);
}

test('B-135(b): flag OFF keeps stamping owner even when the property overrides company', async () => {
  await setFlag(false);
  await freshPrimaryOwner();
  await propertySetting('company');
  const request = randomUUID();
  const recorded = await writeAs(request, null, null, '20', '0');
  assert.equal(recorded.status, 'saved');
  assert.equal((await history(recorded.receiptId))[0].deposit_custodian, 'owner');
  assert.deepEqual(await auditCustodian(request), ['owner']);
});

test('B-135(b): flag ON, a property override company stamps company and the audit row says so', async () => {
  await setFlag(true);
  try {
    const owner = await freshPrimaryOwner();
    await ownerSetting(owner, 'owner');
    await propertySetting('company');
    const request = randomUUID();
    const recorded = await writeAs(request, null, null, '20', '0');
    assert.equal(recorded.status, 'saved');
    assert.equal((await history(recorded.receiptId))[0].deposit_custodian, 'company');
    assert.deepEqual(await auditCustodian(request), ['company']);
  } finally { await setFlag(false); }
});

for (const custodian of ['company', 'owner'] as const) {
  test(`B-135(b): flag ON, no override, the single primary owner's ${custodian} setting is stamped`, async () => {
    await setFlag(true);
    try {
      const owner = await freshPrimaryOwner();
      await propertySetting(null);
      await ownerSetting(owner, custodian);
      const recorded = await write(null, null, '20', '0');
      assert.equal(recorded.status, 'saved');
      assert.equal((await history(recorded.receiptId))[0].deposit_custodian, custodian);
    } finally { await setFlag(false); }
  });
}

test('B-135(b): flag ON, nothing resolvable refuses with custodian_missing and writes nothing; the same request later succeeds', async () => {
  await setFlag(true);
  try {
    await freshPrimaryOwner(); // no owner setting
    await propertySetting(null); // inherit
    const request = randomUUID();
    const counts = async () => (await db.query(`SELECT
      (SELECT count(*) FROM app.deposit_receipts WHERE org_id=$1 AND lease_id=$2)::int receipts,
      (SELECT count(*) FROM app.deposit_receipt_heads WHERE org_id=$1 AND lease_id=$2)::int heads,
      (SELECT count(*) FROM app.deposit_receipt_state WHERE org_id=$1 AND lease_id=$2)::int states,
      (SELECT count(*) FROM app.b011_requests WHERE org_id=$1 AND request_id=$3)::int requests,
      (SELECT count(*) FROM public.audit_log WHERE org_id=$1 AND request_id=$3::text)::int audits`, [ORG_ID, lease, request])).rows[0];
    const before = await counts();
    const refused = await writeAs(request, null, null, '20', '0');
    assert.deepEqual(refused, { status: 'custodian_missing' });
    assert.deepEqual(await counts(), before);
    assert.deepEqual(before, { receipts: 0, heads: 0, states: 0, requests: 0, audits: 0 });
    await propertySetting('company');
    const recorded = await writeAs(request, null, null, '20', '0');
    assert.equal(recorded.status, 'saved');
    assert.equal(recorded.replayed, false);
    assert.equal((await history(recorded.receiptId))[0].deposit_custodian, 'company');
  } finally { await setFlag(false); }
});

test('B-135(b) AC6: a later setting change never alters a recorded custodian; a correction keeps it', async () => {
  await setFlag(true);
  try {
    await freshPrimaryOwner();
    await propertySetting('company');
    const recorded = await write(null, null, '20', '0');
    assert.equal(recorded.status, 'saved');
    const first = await history(recorded.receiptId);
    assert.equal(first[0].deposit_custodian, 'company');
    await propertySetting('owner');
    assert.equal((await write(recorded.receiptId, 1, '25', '1')).status, 'saved');
    const corrected = await history(recorded.receiptId);
    assert.deepEqual(corrected[0], first[0]);
    assert.equal(corrected[1].deposit_custodian, 'company');
    const next = await write(null, null, '5', '2');
    assert.equal(next.status, 'saved');
    assert.equal((await history(next.receiptId))[0].deposit_custodian, 'owner');
  } finally { await setFlag(false); }
});

test('B-135(b): with the flag ON and nothing resolvable, a correction still succeeds and keeps its stamp', async () => {
  await setFlag(true);
  try {
    await freshPrimaryOwner();
    await propertySetting('company');
    const recorded = await write(null, null, '20', '0');
    assert.equal(recorded.status, 'saved');
    await propertySetting(null); // the fresh owner has no setting: nothing resolves now
    assert.deepEqual(await write(null, null, '5', '1'), { status: 'custodian_missing' });
    assert.equal((await write(recorded.receiptId, 1, '25', '1')).status, 'saved');
    assert.equal((await history(recorded.receiptId))[1].deposit_custodian, 'company');
  } finally { await setFlag(false); }
});

// Reviews (astra, Gemini) MINOR: race the real setting writer against the receipt writer on two connections.
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const WRITE_SQL = `SELECT app.b011_receipt_write($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::int,
    '2026-11-26',$7::text,'cash',NULL::uuid,false,NULL::bigint,NULL::bigint,$8::bigint) result`;

test('B-135(b) race: a setting change committing first is what the waiting receipt stamps', async () => {
  await setFlag(true);
  const other = new Client({ connectionString: clone!.url });
  await other.connect();
  try {
    await freshPrimaryOwner();
    await propertySetting(null); // nothing resolves yet
    await other.query('BEGIN');
    await other.query("SELECT app.b135_property_custodian_record($1,$2,'company',$3,gen_random_uuid())", [ORG_ID, await leaseProperty(), USERS.admin]);
    let done = false;
    const pending = write(null, null, '20', '0').then(r => { done = true; return r; });
    await pause(400);
    assert.equal(done, false, 'the receipt waits on the setting writer\'s lock');
    await other.query('COMMIT');
    const recorded = await pending;
    assert.equal(recorded.status, 'saved');
    assert.equal((await history(recorded.receiptId))[0].deposit_custodian, 'company');
  } finally { await other.query('ROLLBACK').catch(() => {}); await other.end(); await setFlag(false); }
});

test('B-135(b) race: a setting change waiting on an open receipt applies only after it', async () => {
  await setFlag(true);
  const other = new Client({ connectionString: clone!.url });
  await other.connect();
  try {
    await freshPrimaryOwner();
    await propertySetting('owner');
    const property = await leaseProperty();
    let changed = false, change: Promise<unknown> | undefined;
    const recorded = await gateway(WRITE_SQL, [randomUUID(), lease, null, null, '20', '0'], other, async () => {
      change = db.query("SELECT app.b135_property_custodian_record($1,$2,'company',$3,gen_random_uuid()) r", [ORG_ID, property, USERS.admin]).then(r => { changed = true; return r; });
      await pause(400);
      assert.equal(changed, false, 'the setting writer waits on the receipt\'s lock');
    });
    await change;
    assert.equal(recorded.status, 'saved');
    const row = (await history(recorded.receiptId))[0];
    assert.equal(row.deposit_custodian, 'owner');
    const latest = (await db.query('SELECT custodian,effective_at FROM app.b135_property_custodian_versions WHERE org_id=$1 AND property_id=$2 ORDER BY effective_at DESC LIMIT 1', [ORG_ID, property])).rows[0];
    assert.equal(latest.custodian, 'company');
    assert.ok(new Date(latest.effective_at) > new Date(row.created_at));
  } finally { await other.end(); await setFlag(false); }
});
