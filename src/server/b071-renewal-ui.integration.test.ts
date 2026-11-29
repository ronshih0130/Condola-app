import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { renewalHarness, ORG_ID, USERS } from './b071-renewal-fixtures';
import { openRenewalCreate, readRenewalPrefill } from './b071-renewal';
import { loadRenewalState, readRenewalDto, recordRenewalIntentFor, saveRenewalTermsFor } from './b071-renewal-ui';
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
  assert.equal(v.notice?.status, 'withdrawn'); assert.equal(v.notice?.giverKey, 'tenant'); assert.equal(v.notice?.noticeOn, '2026-11-14');
  assert.equal(await facts(lease), 0);
});

test('MGT-130-AC4/AC5/AC6 terms: shared field errors, stale page refused, exact tuple saved and handed off; nothing drafted', async () => {
  const lease = await h.fixture('Asia/Taipei');
  let v = await view('admin', lease);
  await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'renew'));
  v = await view('admin', lease);
  const base = { termsRevision: v.termsRevision, noticeRevision: v.noticeRevision, parties: partyRevisions(v.parties[0].revision, []) };
  const form = (inputs: Record<string, string>, more: Record<string, unknown> = {}) => () => ({ leaseId: lease, requestId: randomUUID(), inputs: inputs as never, depositReason: '', base, ...more });
  assert.deepEqual(await saveRenewalTermsFor(as('admin'), form({ startDate: '', months: '', rent: '', dueDay: '5', depositMonths: '2' })),
    { status: 'invalid', fields: { startDate: 'dateRequired', months: 'incomplete', rent: 'amountRequired' } });
  const inputs = await h.inputs(lease);
  // Overlap with the OLD lease (closed endpoints): the server is not ready; the page explains it under the field.
  const overlapStart = (await h.db.query('SELECT end_date::text d FROM leases WHERE id=$1', [lease])).rows[0].d;
  assert.deepEqual(await saveRenewalTermsFor(as('admin'), form({ ...inputs, startDate: overlapStart })), { status: 'not_ready' });
  assert.deepEqual(await saveRenewalTermsFor(as('admin'), form(inputs, { base: { ...base, parties: 'tenant:0' } })), { status: 'conflict' });
  assert.deepEqual(await saveRenewalTermsFor(as('admin'), form(inputs)), { status: 'saved', revision: 1 });
  v = await view('admin', lease);
  assert.equal(v.savedRevision, 1); assert.deepEqual(v.initialInputs, inputs); assert.equal(v.ready, true);
  const opened = await openRenewalCreate(as('admin'), () => ({ leaseId: lease, termsRevision: v.savedRevision!, fingerprint: v.fingerprint }));
  const prefill = await readRenewalPrefill(as('admin'), () => opened);
  assert.deepEqual(prefill.inputs, inputs, 'the wizard receives the exact saved tuple');
  assert.equal(await facts(lease), 0, 'compare, save, open and prefill emit no renewal fact');
  assert.equal((await h.db.query("SELECT count(*)::int n FROM leases WHERE previous_lease_id=$1", [lease])).rows[0].n, 0);
});

test('OQ-8 historical lease: read-only projection, no write controls; writes refused', async () => {
  const lease = await h.fixture('Asia/Taipei');
  await h.db.query('UPDATE leases SET start_date=current_date-400, end_date=current_date-1 WHERE id=$1', [lease]);
  const v = await view('admin', lease);
  assert.equal(v.mutable, false); assert.equal(v.canWrite, false); assert.deepEqual(v.targetLeases, []);
  assert.equal((await recordRenewalIntentFor(as('admin'), intent(v, 'tenant', 'renew'))).status, 'conflict');
});
