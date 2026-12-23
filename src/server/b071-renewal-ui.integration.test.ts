import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { renewalHarness, ORG_ID, USERS } from './b071-renewal-fixtures';
import { openRenewalCreate, readRenewal, readRenewalPrefill, readRenewals } from './b071-renewal';
import { compareRenewalTermsFor, loadRenewalState, readRenewalDto, recordRenewalIntentFor, saveRenewalTermsFor } from './b071-renewal-ui';
import { localReminderDate } from './reminder-foundation';
import { partyRevisions, type RenewalView } from '../lib/b071-renewal-ui';
import type { Session } from './types';

// B-071 S2 over the real S1 gateways (disposable DB only): the page projection per role, AC2 intents, the AC5/AC4
// terms path, OQ-5 notice derivation and the AC6 hand-off tuple. Zero renewal facts from any of these steps.
let h: Awaited<ReturnType<typeof renewalHarness>>;
test.before(async () => { h = await renewalHarness(); });
test.after(async () => { await h?.cleanup(); });
const as = (who: 'admin' | 'accountant' | 'maintenance'): Session => ({ ...h.session('admin'), userId: USERS[who], sessionId: h.sessions[who], role: who });
async function view(who: 'admin' | 'accountant' = 'admin', lease: string): Promise<RenewalView> {
  const state = await loadRenewalState(as(who), lease);
  assert.ok(state !== 'not_found' && state.state === 'ready', JSON.stringify(state));
  return state.view;
}
const facts = async (lease: string) => (await h.db.query("SELECT count(*)::int n FROM app.lease_intent_staff_actions WHERE org_id=$1 AND lease_id=$2 AND kind='renewal_drafted'", [ORG_ID, lease])).rows[0].n;
const intent = (v: RenewalView, partyKey: string, choice: 'renew' | 'decline' | 'undecided', plannedOn?: string, statedOn = '2026-11-13') => () => ({
  leaseId: v.leaseId, requestId: randomUUID(), partyKey, expectedRevision: v.parties.find(p => p.partyKey === partyKey)!.revision, noticeRevision: v.noticeRevision,
  fingerprint: v.intentFingerprint, choice, staffChannel: 'in_person' as const, statedOn, ...(plannedOn ? { plannedOn } : {}) });

test('MGT-130-AC1/AC2/AC9 writer projection: Taipei countdown, staff source/date/recorder, target spans; P-ACC read only; P-MNT denied; missing lease 404', async () => {
  const lease = await h.fixture('Asia/Taipei');
  let v = await view('admin', lease);
  assert.equal(v.mutable, true); assert.equal(v.canWrite, true); assert.equal(v.parties.length, 1); assert.equal(v.parties[0].choice, null);
  assert.ok(v.daysLeft !== null && v.daysLeft >= 29 && v.daysLeft <= 31, String(v.daysLeft));
  assert.ok(v.address.length > 0 && v.tenantName.length > 0);
  assert.ok(v.targetLeases.length >= 1, 'the old lease is part of the overlap spans');
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'renew'))).status, 'saved');
  v = await view('admin', lease);
  assert.deepEqual([v.parties[0].choice, v.parties[0].source, v.parties[0].channel, v.parties[0].statedOn, v.parties[0].modified], ['renew', 'staff', 'in_person', '2026-11-13', false]);
  assert.ok(v.parties[0].recorderName, 'recorded-by name from the teammate profile');
  assert.equal(v.bothRenew, true, 'no owner contact: the tenant alone decides');
  const reader = await view('accountant', lease);
  assert.equal(reader.canWrite, false); assert.deepEqual(reader.targetLeases, []); assert.equal(reader.parties[0].threadHref, null);
  await assert.rejects(recordRenewalIntentFor(as('accountant'), intent(v, 'tenant', 'undecided')), /errors\.forbidden/);
  assert.deepEqual(await readRenewalDto(as('maintenance'), lease), { state: 'denied' });
  assert.equal(await loadRenewalState(as('admin'), randomUUID()), 'not_found');
  assert.equal(await facts(lease), 0);
});

test('Brand 4.0 property page: several leases in one read equal the single reads, in order; unknown lease left out; same roles', async () => {
  const [one, two] = [await h.fixture('Asia/Taipei'), await h.fixture('Asia/Taipei')];
  for (const who of ['admin', 'accountant'] as const) {
    const single = [await readRenewal(as(who), () => ({ leaseId: two })), await readRenewal(as(who), () => ({ leaseId: one }))];
    assert.deepEqual(await readRenewals(as(who), [two, randomUUID(), one]), single);
  }
  await assert.rejects(readRenewals(as('maintenance'), [one]), /errors\.forbidden/);
  await assert.rejects(readRenewals({ ...as('admin'), orgId: randomUUID() }, [one]), /errors\.forbidden/);
});

test('MGT-130-AC7 / OQ-5 notice: decline creates one notice attributed to the giver; same giver corrects (已修改); other giver refused; withdrawal shows 已撤回', async () => {
  const lease = await h.fixture('Asia/Taipei');
  const owner = (await h.db.query('SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner', [ORG_ID, USERS.owner])).rows[0].id;
  await h.db.query('INSERT INTO property_owners(org_id,property_id,owner_contact_id) SELECT org_id,property_id,$2 FROM leases WHERE id=$1', [lease, owner]);
  let v = await view('admin', lease);
  assert.equal(v.parties.length, 2); assert.equal(v.parties[1].partyKey, 'owner:' + owner);
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'decline', '2030-01-10'))).status, 'saved');
  v = await view('admin', lease);
  assert.deepEqual({ ...v.notice }, { status: 'active', giverKey: 'tenant', giverSide: 'tenant', giverName: v.tenantName, source: 'staff', channel: 'in_person', noticeOn: '2026-11-13', plannedOn: '2030-01-10', modified: false });
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'decline', '2030-02-01', '2026-11-14'))).status, 'saved');
  v = await view('admin', lease);
  assert.equal(v.notice?.modified, true); assert.equal(v.notice?.plannedOn, '2030-02-01'); assert.equal(v.parties[0].modified, true);
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'owner:' + owner, 'decline', '2030-03-01'))).status, 'conflict', '狀態已變更，請重新整理。');
  const stale = intent(v, 'tenant', 'renew');
  assert.equal((await recordRenewalIntentFor(as('admin'), () => ({ ...stale(), noticeRevision: v.noticeRevision - 1 }))).status, 'conflict');
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'renew'))).status, 'saved');
  v = await view('admin', lease);
  assert.equal(v.notice?.status, 'withdrawn'); assert.equal(v.notice?.giverKey, 'tenant');
  assert.equal(v.notice?.noticeOn, '2026-11-13', 'the withdrawn version carries the date of the statement that withdrew it (R31-STAFF: 11/26 on both)');
  assert.equal(v.notice?.plannedOn, '2030-02-01', 'hub #232: the staff read keeps the withdrawn notice\'s 預計搬出日');
  assert.equal(await facts(lease), 0);
});

test('hub #232 / #223 L1: the TENANT read never carries an owner-given notice, active or withdrawn; the staff read does', async () => {
  const lease = await h.fixture('Asia/Taipei');
  const owner = (await h.db.query('SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner', [ORG_ID, USERS.owner])).rows[0].id;
  await h.db.query('INSERT INTO property_owners(org_id,property_id,owner_contact_id) SELECT org_id,property_id,$2 FROM leases WHERE id=$1', [lease, owner]);
  const tenantRead = async () => { const c = await h.begin('tenant'); try { return JSON.stringify(await h.call(c, 'b089_read', [lease, true, false], 'tenant')); } finally { await h.close(c); } };
  let v = await view('admin', lease);
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'owner:' + owner, 'decline', '2031-04-05', '2026-11-13'))).status, 'saved');
  v = await view('admin', lease);
  assert.equal(v.notice?.giverKey, 'owner:' + owner); assert.equal(v.notice?.plannedOn, '2031-04-05');
  for (const leak of ['2031-04-05', owner, 'noticeVersion', 'giverPartyKey', 'in_person']) assert.equal((await tenantRead()).includes(leak), false, `active owner notice: ${leak}`);
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'owner:' + owner, 'renew'))).status, 'saved');
  v = await view('admin', lease);
  assert.deepEqual([v.notice?.status, v.notice?.plannedOn, v.notice?.giverKey], ['withdrawn', '2031-04-05', 'owner:' + owner]);
  for (const leak of ['2031-04-05', owner, 'noticeVersion', 'giverPartyKey', 'in_person']) assert.equal((await tenantRead()).includes(leak), false, `withdrawn owner notice: ${leak}`);
});

test('hub #232: the intent-date prefill is today in the ORGANISATION timezone (writers only), not a hardcoded Taipei', async () => {
  const lease = await h.fixture('Asia/Taipei');
  const zone = (await h.db.query('SELECT timezone FROM organizations WHERE id=$1', [ORG_ID])).rows[0].timezone;
  try {
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      await h.db.query('UPDATE organizations SET timezone=$2 WHERE id=$1', [ORG_ID, tz]);
      assert.equal((await view('admin', lease)).orgToday, localReminderDate(new Date(), tz), tz);
    }
    assert.equal((await view('accountant', lease)).orgToday, null, 'no writer, no prefill');
  } finally { await h.db.query('UPDATE organizations SET timezone=$2 WHERE id=$1', [ORG_ID, zone]); }
});

test('MGT-130-AC4/AC5/AC6 terms: shared field errors, stale page refused, exact tuple saved and handed off; nothing drafted', async () => {
  const lease = await h.fixture('Asia/Taipei');
  let v = await view('admin', lease);
  await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'renew'));
  v = await view('admin', lease);
  const base = { termsRevision: v.termsRevision, noticeRevision: v.noticeRevision, parties: partyRevisions(v.parties[0].revision, []) };
  const check = (inputs: Record<string, string>, more: Record<string, unknown> = {}) => () => ({ leaseId: lease, inputs: inputs as never, depositReason: '', base, ...more });
  assert.deepEqual(await compareRenewalTermsFor(as('admin'), check({ startDate: '', months: '', rent: '', dueDay: '5', depositMonths: '2' })),
    { status: 'invalid', fields: { startDate: 'dateRequired', months: 'incomplete', rent: 'amountRequired' } });
  const inputs = await h.inputs(lease);
  // Overlap with the OLD lease (closed endpoints): the server is not ready; the page explains it under the field.
  const overlapStart = (await h.db.query('SELECT end_date::text d FROM leases WHERE id=$1', [lease])).rows[0].d;
  assert.deepEqual(await compareRenewalTermsFor(as('admin'), check({ ...inputs, startDate: overlapStart })), { status: 'not_ready' });
  assert.deepEqual(await compareRenewalTermsFor(as('admin'), check(inputs, { base: { ...base, parties: 'tenant:0' } })), { status: 'conflict' });
  const ready = await compareRenewalTermsFor(as('admin'), check(inputs));
  assert.equal(ready.status, 'ready'); assert.ok(ready.fingerprint);
  const requestId = randomUUID(), form = { leaseId: lease, requestId, fingerprint: ready.fingerprint!, inputs: inputs as never, depositReason: '' };
  assert.deepEqual(await saveRenewalTermsFor(as('admin'), () => form), { status: 'saved', revision: 1 });
  // Review r1 #2 against real S1 receipts: the identical retry of a lost reply replays; a stale different save conflicts.
  assert.deepEqual(await saveRenewalTermsFor(as('admin'), () => form), { status: 'saved', revision: 1 });
  assert.deepEqual(await saveRenewalTermsFor(as('admin'), () => ({ ...form, requestId: randomUUID(), inputs: { ...inputs, rent: '10100' } as never })), { status: 'conflict' });
  assert.equal((await h.db.query('SELECT count(*)::int n FROM app.lease_renewal_term_revisions WHERE lease_id=$1', [lease])).rows[0].n, 1);
  v = await view('admin', lease);
  assert.equal(v.savedRevision, 1); assert.deepEqual(v.initialInputs, inputs); assert.equal(v.ready, true);
  const opened = await openRenewalCreate(as('admin'), () => ({ leaseId: lease, termsRevision: v.savedRevision!, fingerprint: v.fingerprint }));
  const prefill = await readRenewalPrefill(as('admin'), () => opened);
  assert.deepEqual(prefill.inputs, inputs, 'the wizard receives the exact saved tuple');
  assert.equal(await facts(lease), 0, 'compare, save, open and prefill emit no renewal fact');
  assert.equal((await h.db.query("SELECT count(*)::int n FROM leases WHERE previous_lease_id=$1", [lease])).rows[0].n, 0);
  // hub #233: after the renewal save the old lease links to its successor; voiding/cancelling it hides the link.
  const { createRenewalLeaseFromForm } = await import('./lease-form');
  const demo = process.env.DEMO_MODE; process.env.DEMO_MODE = 'false';
  try {
    const body = new FormData(); body.set('renewalHandoffId', opened.handoffId);
    const created = await createRenewalLeaseFromForm(as('admin'), () => body);
    v = await view('admin', lease);
    assert.equal(v.successorLeaseId, created.leaseId); assert.equal(v.mutable, false); assert.equal(v.canWrite, false);
    await h.db.query("UPDATE leases SET status='cancelled' WHERE org_id=$1 AND id=$2", [ORG_ID, created.leaseId]);
    assert.equal((await view('admin', lease)).successorLeaseId, null);
  } finally { if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo; }
});

test('Review r1 #1: a conditional owner rule (delegate_unless_lower) resolves through candidate terms, not an explicit override', async () => {
  const lease = await h.fixture('Asia/Taipei');
  const owner = (await h.db.query('SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner', [ORG_ID, USERS.owner])).rows[0].id;
  await h.db.query('INSERT INTO property_owners(org_id,property_id,owner_contact_id) SELECT org_id,property_id,$2 FROM leases WHERE id=$1', [lease, owner]);
  await h.db.query("INSERT INTO app.b091_owner_rule_revisions(org_id,owner_contact_id,revision,renewal_rule,previous_rule,request_id,created_by) VALUES($1,$2,1,'delegate_unless_lower','delegate_notify',$3,$4)", [ORG_ID, owner, randomUUID(), USERS.owner]);
  let v = await view('admin', lease);
  await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'renew'));
  v = await view('admin', lease);
  assert.deepEqual([v.bothRenew, v.termsNeeded, v.parties[1].revision], [false, true, 0]);
  const base = { termsRevision: v.termsRevision, noticeRevision: v.noticeRevision, parties: `tenant:${v.parties[0].revision},owner:${owner}:0` };
  const inputs = await h.inputs(lease);
  const lower = await compareRenewalTermsFor(as('admin'), () => ({ leaseId: lease, inputs: { ...inputs, rent: '50' } as never, depositReason: '', base }));
  assert.deepEqual(lower, { status: 'not_ready', reason: 'owner', ruleOwners: ['owner:' + owner] }, 'hub #234 lower rent: the rule is not consent; the owner stays 尚未決定');
  assert.equal((await view('admin', lease)).parties[1].ruleConditional, true);
  const ok = await compareRenewalTermsFor(as('admin'), () => ({ leaseId: lease, inputs: inputs as never, depositReason: '', base }));
  assert.equal(ok.status, 'ready');
  assert.equal((await saveRenewalTermsFor(as('admin'), () => ({ leaseId: lease, requestId: randomUUID(), fingerprint: ok.fingerprint!, inputs: inputs as never, depositReason: '' }))).status, 'saved');
  v = await view('admin', lease);
  assert.deepEqual([v.bothRenew, v.ready, v.parties[1].source, v.parties[1].revision], [true, true, 'rule', 0], 'the rule, not an explicit owner answer, now consents');
  assert.deepEqual([v.parties[1].ruleConditional, v.parties[1].ruleLower], [false, false], 'not lower: 依授權規則：交給管理方, then CMP');
  // hub #234 path 2: staff confirmed with the owner → 記下意向 要續約 (staff source) makes the lower rent eligible.
  const lowerInputs = { ...inputs, rent: '50' };
  const base2 = { termsRevision: v.termsRevision, noticeRevision: v.noticeRevision, parties: `tenant:${v.parties[0].revision},owner:${owner}:0` };
  assert.deepEqual(await compareRenewalTermsFor(as('admin'), () => ({ leaseId: lease, inputs: lowerInputs as never, depositReason: '', base: base2 })), { status: 'not_ready', reason: 'owner', ruleOwners: ['owner:' + owner] });
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'owner:' + owner, 'renew'))).status, 'saved');
  v = await view('admin', lease);
  assert.deepEqual([v.parties[1].source, v.parties[1].choice, v.parties[1].ruleConditional], ['staff', 'renew', false]);
  const base3 = { termsRevision: v.termsRevision, noticeRevision: v.noticeRevision, parties: `tenant:${v.parties[0].revision},owner:${owner}:1` };
  assert.equal((await compareRenewalTermsFor(as('admin'), () => ({ leaseId: lease, inputs: lowerInputs as never, depositReason: '', base: base3 }))).status, 'ready');
});

test('OQ-8 historical lease: read-only projection, no write controls; writes refused', async () => {
  const lease = await h.fixture('Asia/Taipei');
  await h.db.query('UPDATE leases SET start_date=current_date-400, end_date=current_date-1 WHERE id=$1', [lease]);
  const v = await view('admin', lease);
  assert.equal(v.mutable, false); assert.equal(v.canWrite, false); assert.deepEqual(v.targetLeases, []);
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'renew'))).status, 'conflict');
});
