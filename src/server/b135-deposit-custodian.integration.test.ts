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
async function gateway(sql: string, args: unknown[]): Promise<Answer> {
  await db.query('BEGIN');
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [USERS.admin, ORG_ID]);
    await db.query('SET LOCAL ROLE service_role');
    const result = (await db.query(sql, [ORG_ID, session, ...args])).rows[0].result;
    await db.query('COMMIT');
    return result;
  } catch (e) {
    await db.query('ROLLBACK');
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
