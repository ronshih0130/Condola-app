import test from 'node:test';
import assert from 'node:assert/strict';
import { daysBetween, deriveNotice, initialInputs, partyRevisions, projectRenewal, renewalFieldCodes, taipeiDate, versions, type RenewalExtras } from './b071-renewal-ui';

const LEASE = '10000000-0000-4000-8000-000000000001', OWNER = 'owner:30000000-0000-4000-8000-000000000003', OWNER2 = 'owner:30000000-0000-4000-8000-000000000004';
const STAFF = '20000000-0000-4000-8000-000000000001';
const current = { startDate: '2026-01-01', endDate: '2026-12-31', rentMinor: '1800000', frequency: 'monthly', dueDay: 5, depositMinor: '3600000', currency: 'TWD', minorUnit: 2 };
const version = (party: string, revision: number, choice: string | null, source = 'staff', channel: string | null = 'phone', stated = '2026-11-12', at = `2026-11-${10 + revision}T00:00:00Z`) =>
  ({ party_key: party, revision, choice, source, staff_channel: channel, stated_on: stated, recorded_at: at, recorder_user_id: STAFF, operation: 'staff_change', org_id: 'x', lease_id: LEASE });
function dto(over: Record<string, unknown> = {}) {
  return { status: 'ready', leaseId: LEASE, mutable: true, ready: false, intentFingerprint: 'ifp', fingerprint: 'fp', intentRevision: 1, noticeRevision: 0, termsRevision: 0,
    tenantChoice: 'renew', owners: [], history: [version('tenant', 1, 'renew')], currentTerms: current, savedTerms: null, notice: null, depositState: 'none',
    depositPolicy: { regional_enabled: false, max_months: null }, tenantUserId: 'secret-user', bindings: ['secret'], baseline: 'secret', ...over };
}
const extras: RenewalExtras = { address: '信義路 2 樓', tenantName: '陳怡君', threadId: '40000000-0000-4000-8000-000000000004', canWrite: true, today: '2026-11-14',
  recorderNames: { [STAFF]: '王怡君' }, depositMonths: '2.0', targetLeases: [{ start: '2026-01-01', end: '2026-12-31' }], orgToday: '2026-11-13' };

test('MGT-130-AC1 Taipei civil date and inclusive day counts (UTC midnight is still the Taipei date)', () => {
  assert.equal(taipeiDate(new Date('2026-11-13T16:00:00Z')), '2026-11-14');
  assert.equal(taipeiDate(new Date('2026-11-13T15:59:59Z')), '2026-11-13');
  assert.equal(daysBetween('2026-11-14', '2026-12-31'), 47);
  assert.equal(daysBetween('2028-02-28', '2028-03-01'), 2);
  assert.equal(daysBetween('2026-12-31', '2026-12-31'), 0);
});

test('MGT-130-AC2/AC9 projection is an allowlist: no user ids, bindings or baselines cross the client boundary', () => {
  const view = projectRenewal(dto(), extras)!;
  const text = JSON.stringify(view);
  for (const secret of ['secret-user', 'secret', STAFF, 'tenantUserId', 'bindings', 'baseline']) assert.equal(text.includes(secret), false, secret);
  assert.equal(view.parties[0].recorderName, '王怡君');
  assert.equal(view.parties[0].channel, 'phone');
  assert.equal(view.parties[0].threadHref, '/m/messages/40000000-0000-4000-8000-000000000004');
  assert.equal(view.daysLeft, 47);
  assert.equal(projectRenewal({ ...dto(), owners: [{ partyKey: 'tenant', name: 'x', revision: 0, choice: 'renew' }] }, extras), null);
  assert.equal(projectRenewal({ ...dto(), status: 'disabled' }, extras), null);
  assert.equal(projectRenewal({ ...dto(), currentTerms: { ...current, rentMinor: '-1' } }, extras), null);
  // P-ACC: no thread action, no target spans.
  const reader = projectRenewal(dto(), { ...extras, canWrite: false })!;
  assert.equal(reader.parties[0].threadHref, null);
  assert.deepEqual(reader.targetLeases, []);
  // AC3: no existing thread → no action.
  assert.equal(projectRenewal(dto(), { ...extras, threadId: null })!.parties[0].threadHref, null);
});

test('MGT-130 OQ-4: explicit owner intent beats rule; revision 0 rule has no date; nonzero shows its date; every owner; none', () => {
  const owners = [
    { partyKey: OWNER, name: '張先生', revision: 0, choice: 'renew', rule: 'delegate_notify', ruleRevision: 0, ruleDate: null },
    { partyKey: OWNER2, name: '李小姐', revision: 0, choice: 'renew', rule: 'delegate_unless_lower', ruleRevision: 2, ruleDate: '2026-11-01T17:00:00Z' },
  ];
  const view = projectRenewal(dto({ owners }), extras)!;
  assert.deepEqual(view.parties.map(p => [p.partyKey, p.source, p.ruleDate]), [['tenant', 'staff', null], [OWNER, 'rule', null], [OWNER2, 'rule', '2026-11-02']]);
  assert.equal(view.bothRenew, true);
  // Rule-derived undecided (rule OFF/ambiguous/lower rent) is not a recorded intent and not renew.
  const lower = projectRenewal(dto({ owners: [{ ...owners[0], choice: 'undecided', rule: 'delegate_unless_lower' }] }), extras)!;
  assert.equal(lower.parties[1].source, null); assert.equal(lower.parties[1].choice, null); assert.equal(lower.bothRenew, false);
  // Explicit decline wins over the rule.
  const explicit = projectRenewal(dto({ owners: [{ ...owners[0], revision: 1, choice: 'decline', rule: null }], history: [version('tenant', 1, 'renew'), version(OWNER, 1, 'decline')] }), extras)!;
  assert.equal(explicit.parties[1].choice, 'decline'); assert.equal(explicit.parties[1].source, 'staff'); assert.equal(explicit.bothRenew, false);
  // Zero owners: the tenant alone decides.
  assert.equal(projectRenewal(dto(), extras)!.bothRenew, true);
  assert.equal(projectRenewal(dto({ tenantChoice: 'undecided' }), extras)!.bothRenew, false);
  assert.equal(partyRevisions(2, owners), `tenant:2,${OWNER}:0,${OWNER2}:0`);
});

test('R31-STAFF / hub #232: tenant app answer then change shows 租客 App + 已修改; the withdrawn notice keeps its giver, dates and 預計搬出日', () => {
  const history = [version('tenant', 2, 'renew', 'tenant_app', null, '2026-11-26'), version('tenant', 1, 'decline', 'tenant_app', null, '2026-11-20')];
  const noticeVersion = { status: 'withdrawn', plannedOn: '2027-01-10', noticeOn: '2026-11-20', source: 'tenant_app', channel: null, giverSide: 'tenant', giverPartyKey: 'tenant', revision: 2, corrected: false };
  const view = projectRenewal(dto({ intentRevision: 2, history, noticeRevision: 2, notice: { managed: true, planned_on: null, source: 'tenant_app', declined: false, revision: 2 }, noticeVersion }), extras)!;
  assert.equal(view.parties[0].source, 'tenant_app'); assert.equal(view.parties[0].modified, true); assert.equal(view.parties[0].recorderName, null);
  assert.deepEqual(view.notice, { status: 'withdrawn', giverKey: 'tenant', giverSide: 'tenant', giverName: '陳怡君', source: 'tenant_app', channel: null, noticeOn: '2026-11-20', plannedOn: '2027-01-10', modified: false });
});

test('MGT-130-AC7 / OQ-5 one effective notice: giver is the version\'s party; same-giver correction is 已修改; legacy giver is never guessed', () => {
  const parties = projectRenewal(dto({ tenantChoice: 'decline', intentRevision: 2, history: [version('tenant', 2, 'decline', 'staff', 'in_person', '2026-11-13'), version('tenant', 1, 'decline')] }), extras)!.parties;
  const active = { status: 'active', plannedOn: '2027-01-10', noticeOn: '2026-11-13', source: 'staff', channel: 'in_person', giverSide: 'tenant', giverPartyKey: 'tenant', revision: 2, corrected: true };
  assert.deepEqual(deriveNotice({ managed: true, planned_on: '2027-01-10', revision: 2 }, active, parties),
    { status: 'active', giverKey: 'tenant', giverSide: 'tenant', giverName: '陳怡君', source: 'staff', channel: 'in_person', noticeOn: '2026-11-13', plannedOn: '2027-01-10', modified: true });
  const unknownGiver = deriveNotice({ managed: true, planned_on: '2027-01-10' }, { ...active, giverSide: null, giverPartyKey: null, corrected: false }, parties)!;
  assert.equal(unknownGiver.giverKey, null); assert.equal(unknownGiver.giverName, null);
  const legacy = deriveNotice({ managed: false, planned_on: '2027-01-10', source: 'legacy_unknown', revision: null }, null, parties)!;
  assert.equal(legacy.giverKey, null); assert.equal(legacy.giverName, null); assert.equal(legacy.plannedOn, '2027-01-10');
  assert.equal(deriveNotice(null, null, parties), null);
  assert.equal(deriveNotice({ managed: false, planned_on: null }, null, parties), null);
  assert.equal(versions([{ junk: true }]).length, 0);
});

test('hub #232/#233 + review r1 #1: org-timezone prefill, open successor link, conditional owner rule needs candidate terms', () => {
  assert.equal(projectRenewal(dto(), extras)!.orgToday, '2026-11-13');
  assert.equal(projectRenewal(dto(), { ...extras, orgToday: null })!.orgToday, null);
  assert.equal(projectRenewal(dto({ successorLeaseId: OWNER.slice(6) }), extras)!.successorLeaseId, OWNER.slice(6));
  assert.equal(projectRenewal(dto({ successorLeaseId: null }), extras)!.successorLeaseId, null);
  const conditional = { partyKey: OWNER, name: '張先生', revision: 0, choice: 'undecided', rule: 'delegate_unless_lower', ruleRevision: 1, ruleDate: null };
  const v = projectRenewal(dto({ owners: [conditional] }), extras)!;
  assert.deepEqual([v.bothRenew, v.termsNeeded], [false, true]);
  assert.equal(projectRenewal(dto({ owners: [{ ...conditional, rule: 'ask_every_time' }] }), extras)!.termsNeeded, false);
  assert.equal(projectRenewal(dto({ owners: [{ ...conditional, revision: 1 }] }), extras)!.termsNeeded, false, 'an explicit owner answer is not overridden');
  assert.equal(projectRenewal(dto({ owners: [conditional], tenantChoice: 'undecided' }), extras)!.termsNeeded, false);
});

test('MGT-130-AC5 / r2 §5 initial inputs copy only lossless stored values: no today, no 12, no rounded deposit', () => {
  assert.deepEqual(initialInputs(current, '2.0', null), { startDate: '', months: '', rent: '18000', dueDay: '5', depositMonths: '2' });
  assert.deepEqual(initialInputs({ ...current, frequency: 'quarterly' }, '1.25', null), { startDate: '', months: '', rent: '', dueDay: '5', depositMonths: '' });
  assert.deepEqual(initialInputs(current, null, null).depositMonths, '');
  const saved = { startDate: '2027-01-01', months: '12', rent: '18500', dueDay: '5', depositMonths: '2' };
  assert.deepEqual(initialInputs(current, '2', saved), saved);
  assert.deepEqual(projectRenewal(dto({ savedTerms: { inputs: saved, revision: 3, deposit_override_reason: null } }), extras)!.savedRevision, 3);
});

test('MGT-130-AC5 field codes come from the shared S1 validator and map to the existing wizard messages', () => {
  const blank = renewalFieldCodes({ startDate: '', months: '', rent: '', dueDay: '', depositMonths: '' }, 'TWD', 2);
  assert.deepEqual(blank, { startDate: 'dateRequired', months: 'incomplete', rent: 'amountRequired', dueDay: 'incomplete', depositMonths: 'incomplete' });
  const bad = renewalFieldCodes({ startDate: '2027-02-30', months: '0', rent: '10.5', dueDay: '32', depositMonths: '1.25' }, 'TWD', 2);
  assert.deepEqual(bad, { startDate: 'dateInvalid', months: 'incomplete', rent: 'incomplete', dueDay: 'incomplete', depositMonths: 'halfStep' });
  assert.deepEqual(renewalFieldCodes({ startDate: '2027-01-01', months: '12', rent: '0', dueDay: '5', depositMonths: '0' }, 'TWD', 2), {});
});

test('OWN-36-AC1 R2: the proposal editor can open despite another unresolved owner; successor readiness remains false', () => {
  const conditional = { partyKey: OWNER, name: '張先生', revision: 0, choice: 'undecided', rule: 'delegate_unless_lower', ruleRevision: 1, ruleDate: null };
  const other = { ...conditional, partyKey: 'owner:40000000-0000-4000-8000-000000000004', rule: 'ask_every_time' };
  const read = dto({ owners: [conditional, other], ready: false, proposalEditable: true });
  const r2 = projectRenewal(read, extras)!;
  assert.deepEqual([r2.termsNeeded, r2.bothRenew, r2.ready], [true, false, false]);
  const off = projectRenewal({ ...read, proposalEditable: false }, extras)!;
  assert.equal(off.termsNeeded, false, 'R1 admission unchanged with R2 off');
});
