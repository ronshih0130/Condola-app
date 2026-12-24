import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { receiptAction } from './b011-receipts';
import { loadR3mo, r3moAction, type R3moCommand, type R3moDeps } from './b011-r3mo';
import { ORG_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
import type { Session } from './types';

// MGT-193-AC4 on the real gateways: opening 退租結算 leaves no row behind, and the first save starts from the same figures.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, leaseId: string;
/** The fixture's leases sit in Taipei: the seed also has a property elsewhere, and "has passed" follows the property's own calendar. */
const inTimezone = (id: string, zone: string) => db.query('UPDATE public.properties p SET timezone=$2 FROM public.leases l WHERE l.id=$1 AND p.id=l.property_id',[id,zone]);
const sessions = {} as Record<'admin'|'manager'|'accountant', Session>;
const deps: R3moDeps = { v3: async () => true };
const load = (role: keyof typeof sessions = 'manager', id = leaseId) => loadR3mo(sessions[role], async () => id, deps);
const run = (command: R3moCommand, role: keyof typeof sessions = 'manager') => r3moAction(sessions[role], async () => command, deps);
const reason = (r: object) => 'reason' in r ? r.reason : undefined;
/** Every table app.b011_open writes. */
const rows = async () => (await db.query(`SELECT
 (SELECT count(*)::int FROM app.deposit_settlement_records) AS records, (SELECT count(*)::int FROM app.deposit_settlement_revisions) AS revisions,
 (SELECT count(*)::int FROM app.b011_requests) AS requests, (SELECT count(*)::int FROM public.audit_log WHERE event_type LIKE 'deposit_settlement%') AS audit`)).rows[0];

test.before(async () => {
 clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
 try { process.env.DEMO_MODE='true'; process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString('hex'); await resetAndSeed(); }
 finally { if(demo===undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE=demo; if(key===undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY=key; }
 leaseId = (await db.query("SELECT id FROM public.leases WHERE org_id=$1 AND status='active' ORDER BY id LIMIT 1",[ORG_ID])).rows[0].id;
 await inTimezone(leaseId,'Asia/Taipei');
 await db.query("UPDATE public.leases SET deposit_amount_minor=greatest(deposit_amount_minor,100), moved_out_on=NULL, end_date=greatest(end_date,(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+90) WHERE id=$1",[leaseId]);
 for (const role of ['admin','manager','accountant'] as const) {
  const sessionId=randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')",[sessionId,USERS[role],randomUUID()]);
  sessions[role]={userId:USERS[role],sessionId,orgId:ORG_ID,liveOrgId:ORG_ID,kind:'staff',role,environment:'live',locale:'zh-TW',calendar:'gregorian',name:'Synthetic',email:'',leaseId:null};
 }
 await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1",[ORG_ID]);
 await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='deposit_settlement'",[ORG_ID]);
 assert.equal((await receiptAction(sessions.admin,async()=>({action:'record',form:{requestId:randomUUID(),leaseId,amountMinor:'100',receivedOn:'2026-11-26'}}))).status,'saved');
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

test('MGT-193-AC4: opening saves nothing, for every role, and shows the start page while nobody is leaving', async () => {
 const before = await rows();
 for (let i = 0; i < 2; i++) {
  const read = await load(); assert.ok(read.state === 'ready');
  assert.deepEqual(read.start, { canStart: true }); assert.equal(read.view.unsaved, true); assert.equal(read.view.settlementId, '');
  assert.equal(read.view.totals.depositMinor, '100'); assert.deepEqual(read.view.actualDeposit, { state: 'ready', amountMinor: '100', keeper: null }); assert.deepEqual(read.view.lines, []);
 }
 assert.deepEqual(await load('accountant'), { state: 'none', canEditTerms: false, start: { canStart: false } });
 assert.equal((await load('manager', randomUUID())).state === 'ready', false);
 assert.deepEqual(await rows(), before);
});

test('MGT-193-AC4: each sign that someone is leaving skips the start page, still without saving', async () => {
 const before = await rows();
 const original = (await db.query('SELECT moved_out_on::text, end_date::text FROM public.leases WHERE id=$1',[leaseId])).rows[0];
 const day = "(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date";
 try {
  for (const change of [`moved_out_on=${day}+10`, `moved_out_on=${day}-1`, `end_date=${day}-1`]) {
   await db.query(`UPDATE public.leases SET ${change} WHERE id=$1`,[leaseId]);
   const read = await load(); assert.ok(read.state === 'ready', change); assert.equal(read.start, undefined, change); assert.equal(read.view.unsaved, true, change);
   assert.deepEqual(await load('accountant'), { state: 'none', canEditTerms: false }, change);
   await db.query('UPDATE public.leases SET moved_out_on=$2, end_date=$3 WHERE id=$1',[leaseId,original.moved_out_on,original.end_date]);
  }
  await db.query(`UPDATE public.leases SET end_date=${day} WHERE id=$1`,[leaseId]);
  const last = await load(); assert.ok(last.state === 'ready'); assert.deepEqual(last.start, { canStart: true }, 'the last day has not passed');
 } finally { await db.query('UPDATE public.leases SET moved_out_on=$2, end_date=$3 WHERE id=$1',[leaseId,original.moved_out_on,original.end_date]); }
 assert.deepEqual(await rows(), before);
});

test('MGT-193-AC4: the end date passes on the property\'s own calendar, on both sides of midnight', async () => {
 const original = (await db.query('SELECT end_date::text FROM public.leases WHERE id=$1',[leaseId])).rows[0].end_date;
 try {
  // These two zones are 26 hours apart, so at every moment one date is still today in the west and already past in the east.
  await db.query("UPDATE public.leases SET end_date=(clock_timestamp() AT TIME ZONE 'Etc/GMT+12')::date WHERE id=$1",[leaseId]);
  await inTimezone(leaseId,'Etc/GMT+12');
  const today = await load(); assert.ok(today.state === 'ready'); assert.deepEqual(today.start, { canStart: true }, 'still the last day there');
  await inTimezone(leaseId,'Etc/GMT-14');
  const passed = await load(); assert.ok(passed.state === 'ready'); assert.equal(passed.start, undefined, 'already past there');
 } finally { await inTimezone(leaseId,'Asia/Taipei'); await db.query('UPDATE public.leases SET end_date=$2 WHERE id=$1',[leaseId,original]); }
});

test('MGT-193-AC4: two people start at once: one draft; an empty draft counts as none, a line does not', async () => {
 const open = (): R3moCommand => ({ action: 'open', form: { requestId: randomUUID(), leaseId } });
 const preview = await load(); assert.ok(preview.state === 'ready');
 const both = await Promise.all([run(open()), run(open(), 'admin')]);
 assert.equal(both.filter(x => x.ok).length, 1); assert.equal(both.map(reason).filter(x => x === 'exists').length, 1);
 const saved = await rows(); assert.equal(saved.records, 1);
 const empty = await load(); assert.ok(empty.state === 'ready');
 assert.deepEqual(empty.start, { canStart: true }); assert.equal(empty.view.unsaved, undefined); assert.equal(empty.view.revision, '1'); assert.notEqual(empty.view.settlementId, '');
 // What was previewed is what was saved, field for field; only the saved identity is new.
 const { unsaved, ...previewed } = preview.view; assert.equal(unsaved, true);
 assert.equal(empty.view.totals.depositMinor, '100'); assert.deepEqual({ ...empty.view, settlementId: '' }, previewed);
 const reader = await load('accountant'); assert.ok(reader.state === 'ready'); assert.deepEqual(reader.start, { canStart: false });
 assert.deepEqual(await rows(), saved);
 const line = await run({ action: 'saveDraft', lines: [{ clientId: 'one', form: { op: 'save_line', requestId: randomUUID(), leaseId, settlementId: empty.view.settlementId, expectedRevision: '1', category: 'Cleaning', amountMinor: '20' } }] });
 assert.equal(line.ok, true);
 for (const role of ['manager', 'accountant'] as const) { const read = await load(role); assert.ok(read.state === 'ready'); assert.equal(read.start, undefined); assert.equal(read.view.lines.length, 1); }
});

test('MGT-193-AC4: a deposit recorded between the preview and the first save: the draft holds the new amount, and the next read shows it', async () => {
 const other = (await db.query(`SELECT id FROM public.leases WHERE org_id=$1 AND status='active' AND id<>$2 ORDER BY id LIMIT 1`,[ORG_ID,leaseId])).rows[0]?.id as string | undefined;
 assert.ok(other, 'the seed has a second active lease');
 await db.query("UPDATE public.leases SET deposit_amount_minor=greatest(deposit_amount_minor,1000), moved_out_on=NULL, end_date=greatest(end_date,(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+90) WHERE id=$1",[other]);
 const receive = async (amountMinor: string) => assert.equal((await receiptAction(sessions.admin,async()=>({action:'record',form:{requestId:randomUUID(),leaseId:other,amountMinor,receivedOn:'2026-11-26'}}))).status,'saved');
 await receive('100');
 const preview = await load('manager', other); assert.ok(preview.state === 'ready'); assert.equal(preview.view.unsaved, true);
 const before = preview.view.totals.depositMinor; assert.ok(before);
 await receive('50');
 const opened = await run({ action: 'open', form: { requestId: randomUUID(), leaseId: other } }); assert.ok(opened.ok && 'settlementId' in opened);
 const saved = await load('manager', other); assert.ok(saved.state === 'ready'); assert.equal(saved.view.unsaved, undefined);
 const after = String(BigInt(before) + BigInt(50));
 assert.equal(saved.view.totals.depositMinor, after); assert.deepEqual(saved.view.actualDeposit, { state: 'ready', amountMinor: after, keeper: null });
 assert.equal(saved.view.settlementId, opened.settlementId);
 // The first line goes in with the revision that read returned.
 const line = await run({ action: 'saveDraft', lines: [{ clientId: 'one', form: { op: 'save_line', requestId: randomUUID(), leaseId: other, settlementId: saved.view.settlementId, expectedRevision: saved.view.revision, category: 'Cleaning', amountMinor: '20' } }] });
 assert.equal(line.ok, true);
});
