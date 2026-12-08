import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { renewalHarness, ORG_ID, USERS } from './b071-renewal-fixtures';
import { ORG2_ID } from './ids';
import type { Who } from './r34-handover-schedule-fixtures';
import type { RenewalInputs } from '../lib/b071-renewal';
import { compareRenewalTermsFor, saveRenewalTermsFor } from './b071-renewal-ui';
import { partyRevisions } from '../lib/b071-renewal-ui';
import { createRenewalLeaseFromForm } from './lease-form';
import { answerOwnerRenewal, ownerRenewalHome, parseOwnerRenewalHome } from './b094-owner-renewal';
import type { Session } from './types';

// OWN-36-AC1 / MGT-130 R2: disposable DB; real B-071 and B-094 service gateways.
let h: Awaited<ReturnType<typeof renewalHarness>>;
let owners: string[];
const flag = async (key: string, on: boolean, layer: 'both' | 'org' | 'allowlist' | 'platform' = 'both') => {
  if (layer !== 'allowlist' && layer !== 'platform') await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
  if (key !== 'brand_v3' && layer !== 'org') await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',CASE WHEN $4::boolean THEN '[]'::jsonb ELSE jsonb_build_array($3::text) END) WHERE key=$1", [key, layer === 'allowlist' || on, ORG_ID, layer === 'allowlist' && !on]);
};
test.before(async () => {
  h = await renewalHarness();
  await flag('owner_renewal_v1', true);
  owners = await Promise.all([USERS.owner, USERS.owner2].map(async user => {
    const { id } = (await h.db.query('SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner', [ORG_ID, user])).rows[0];
    await h.db.query("INSERT INTO app.b091_owner_rule_revisions(org_id,owner_contact_id,revision,renewal_rule,previous_rule,request_id,created_by) VALUES($1,$2,1,'delegate_unless_lower','delegate_notify',$3,$4)", [ORG_ID,id,randomUUID(),user]);
    return id as string;
  }));
});
test.after(async () => { await h?.cleanup(); });
async function setOwner2Rule(next: string) {
  const current = (await h.db.query('SELECT revision,renewal_rule FROM app.b091_owner_rule_revisions WHERE org_id=$1 AND owner_contact_id=$2 ORDER BY revision DESC LIMIT 1',[ORG_ID,owners[1]])).rows[0];
  await h.db.query('INSERT INTO app.b091_owner_rule_revisions(org_id,owner_contact_id,revision,renewal_rule,previous_rule,request_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[ORG_ID,owners[1],current.revision+1,next,current.renewal_rule,randomUUID(),USERS.owner2]);
}
async function fixture(frequency = 'monthly', rent = 1000000, multi = false) {
  const l = await h.fixture('Asia/Taipei');
  await h.db.query('UPDATE leases SET rent_frequency=$2,rent_amount_minor=$3 WHERE id=$1', [l,frequency,rent]);
  for (const id of owners.slice(0, multi ? 2 : 1))
    await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) SELECT org_id,property_id,$2,current_date-30 FROM leases WHERE id=$1", [l,id]);
  assert.equal((await h.record(l)).status,'saved');
  return l;
}
async function call(name: string, args: unknown[], who: Who = 'admin', org = ORG_ID, activeOrg = org) {
  const c = await h.begin(who);
  try {
    await c.query("SELECT set_config('app.active_org_id',$1,true)",[activeOrg]);
    const values = [org,org,'live',h.sessions[who],...args];
    const result = (await c.query(`SELECT app.${name}(${values.map((_,i)=>'$'+(i+1)).join(',')}) r`,values)).rows[0].r;
    await c.query('COMMIT');
    return result;
  } finally { await h.close(c); }
}
async function question(l: string, who: Who = 'owner') {
  const home = parseOwnerRenewalHome(await call('b094_owner_renewal_home',[],who));
  return home?.questions.find(q => q.leaseId === l);
}
async function proposal(l: string, rent: string, override: Partial<RenewalInputs> = {}) {
  const inputs = { ...await h.inputs(l), rent, ...override };
  const compared = await h.readRenewal(l,inputs);
  return { compared, inputs, save: (who: Who = 'admin') => call('b071_save_renewal_terms',[l,randomUUID(),compared.fingerprint,inputs,'',false],who) };
}
const answer = (l: string, expected: number, proposalRevision: number, choice = 'renew', who: Who = 'owner') =>
  call('b094_owner_renewal_answer',[randomUUID(),l,expected,proposalRevision,choice],who);
const evidence = async (l: string) => (await h.db.query(`SELECT
  (SELECT count(*)::int FROM app.lease_party_intents WHERE lease_id=$1) heads,
  (SELECT count(*)::int FROM app.lease_party_intent_versions WHERE lease_id=$1) versions,
  (SELECT count(*)::int FROM app.lease_intent_receipts WHERE lease_id=$1) receipts,
  (SELECT count(*)::int FROM app.lease_intent_audit WHERE lease_id=$1) audits,
  (SELECT count(*)::int FROM app.lease_renewal_term_revisions WHERE lease_id=$1) proposals,
  (SELECT count(*)::int FROM app.lease_renewal_receipts WHERE lease_id=$1) proposal_receipts,
  (SELECT count(*)::int FROM app.lease_renewal_audit WHERE lease_id=$1) proposal_audits,
  (SELECT count(*)::int FROM public.audit_log WHERE row_id=$1::text AND event_type IN ('renewal_intent_saved','renewal_terms_saved')) logs,
  (SELECT count(*)::int FROM public.leases WHERE previous_lease_id=$1) successors,
  (SELECT count(*)::int FROM app.b071_renewal_handoffs WHERE lease_id=$1) handoffs`,[l])).rows[0];
const issue = async (l: string) => {
  const v = await h.readRenewal(l);
  return call('b071_issue_handoff',[l,v.termsRevision,v.fingerprint,false]);
};

test('R2: compare alone does not ask; lower save asks, replaces, and equal/higher resolve automatically', async () => {
  const l = await fixture();
  assert.equal(await question(l),undefined);
  const low = await proposal(l,'9999');
  assert.equal(low.compared.ready,false);
  assert.equal(low.compared.proposalSavable,true);
  assert.equal(await question(l),undefined,'comparison is read-only');
  assert.equal((await low.save()).status,'saved');
  const first = await question(l);
  assert.equal(first?.proposalRevision,1);
  assert.equal(first?.revision,0);
  assert.equal((await issue(l)).status,'locked');
  assert.equal((await (await proposal(l,'9998')).save()).status,'saved');
  assert.equal((await question(l))?.proposalRevision,2);
  assert.equal((await question(l))?.revision,0);
  const latest = await h.readRenewal(l);
  assert.equal(latest.termsRevision,2);
  assert.equal((latest.savedTerms as {inputs:RenewalInputs}).inputs.rent,'9998');
  const before = await evidence(l);
  assert.deepEqual(await answer(l,0,1),{status:'conflict',revision:0});
  assert.deepEqual(await evidence(l),before,'stale answer changes no intent, receipt, audit or successor');
  for (const rent of ['10000','10001']) {
    assert.equal((await (await proposal(l,rent)).save()).status,'saved');
    assert.equal(await question(l),undefined);
    const v = await h.readRenewal(l);
    assert.equal(v.ready,true);
    assert.equal((v.owners as {choice:string;rule:string}[])[0].choice,'renew');
    assert.equal((v.owners as {choice:string;rule:string}[])[0].rule,'delegate_unless_lower');
  }
  const after = await evidence(l);
  assert.equal((await answer(l,0,4)).status,'not_found');
  assert.deepEqual(await answer(l,0,2),{status:'conflict',revision:0},'higher replacement makes the old question stale');
  assert.deepEqual(await evidence(l),after);
  assert.deepEqual([after.proposals,after.proposal_receipts,after.proposal_audits,after.successors,after.handoffs],[4,4,4,0,0]);
});

test('R2 staff server adapter returns a savable not_ready fingerprint and persists the proposal', async () => {
  const l = await fixture();
  const v = await h.readRenewal(l);
  const inputs = { ...await h.inputs(l), rent: '9999' };
  const compared = await compareRenewalTermsFor(h.session(), () => ({ leaseId: l, inputs, depositReason: '',
    base: { termsRevision: Number(v.termsRevision), noticeRevision: v.noticeRevision, parties: partyRevisions(v.intentRevision, v.owners) } }));
  assert.equal(compared.status,'not_ready');
  assert.ok(compared.fingerprint);
  assert.equal(await question(l),undefined);
  assert.deepEqual(await saveRenewalTermsFor(h.session(), () => ({ leaseId: l, requestId: randomUUID(),
    fingerprint: compared.fingerprint!, inputs, depositReason: '' })), { status: 'saved', revision: 1 });
  assert.equal((await question(l))?.proposalRevision,1);
  assert.equal((await issue(l)).status,'locked');
});

test('R2 owner server adapters read the current proposal and reject a stale proposal revision without writes', async () => {
  const l = await fixture();
  const session: Session = { ...h.session('owner'), kind: 'owner', role: null };
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  const first = await ownerRenewalHome(session);
  assert.equal(first.state,'ready');
  assert.equal(first.rule,'delegate_unless_lower');
  const original = first.questions.find(q=>q.leaseId===l);
  assert.ok(original);
  assert.equal(original.revision,0);
  assert.equal(original.proposalRevision,1);
  assert.deepEqual(original.proposalRent,{rentMinor:'999900',currency:'TWD',minorUnit:2});

  assert.equal((await (await proposal(l,'9998')).save()).status,'saved');
  const latest = await ownerRenewalHome(session);
  assert.equal(latest.state,'ready');
  const current = latest.questions.find(q=>q.leaseId===l);
  assert.ok(current);
  assert.equal(current.revision,original.revision);
  assert.equal(current.proposalRevision,2);
  assert.deepEqual(current.proposalRent,{rentMinor:'999800',currency:'TWD',minorUnit:2});
  const before = await evidence(l);
  assert.deepEqual(await answerOwnerRenewal(session,{
    requestId:randomUUID(),leaseId:l,expectedRevision:original.revision,
    expectedProposalRevision:original.proposalRevision,choice:'renew',
  }),{ok:false,reason:'conflict'});
  assert.deepEqual(await evidence(l),before,'stale adapter call writes no intent, proposal, receipt, audit or successor');
  assert.deepEqual(await ownerRenewalHome(session),latest,'the stale answer leaves the current question unchanged');

  const requestId = randomUUID();
  assert.deepEqual(await answerOwnerRenewal(session,{
    requestId,leaseId:l,expectedRevision:current.revision,
    expectedProposalRevision:current.proposalRevision,choice:'renew',
  }),{ok:true,revision:1,choice:'renew',replayed:false});
  const party = 'owner:'+owners[0];
  assert.deepEqual((await h.db.query('SELECT current_revision,origin,answerer_user_id FROM app.lease_party_intents WHERE org_id=$1 AND lease_id=$2 AND party_key=$3',[ORG_ID,l,party])).rows,
    [{current_revision:1,origin:'owner_app',answerer_user_id:USERS.owner}]);
  assert.deepEqual((await h.db.query('SELECT revision,choice,source,recorder_user_id FROM app.lease_party_intent_versions WHERE org_id=$1 AND lease_id=$2 AND party_key=$3',[ORG_ID,l,party])).rows,
    [{revision:1,choice:'renew',source:'owner_app',recorder_user_id:USERS.owner}]);
  assert.deepEqual((await h.db.query('SELECT payload FROM app.lease_intent_receipts WHERE org_id=$1 AND actor_user_id=$2 AND request_id=$3',[ORG_ID,USERS.owner,requestId])).rows,
    [{payload:['b094-renew-v2',l,0,2,'renew']}]);
  assert.deepEqual(await evidence(l),{...before,heads:before.heads+1,versions:before.versions+1,receipts:before.receipts+1,audits:before.audits+1,logs:before.logs+1});
  const answered = await ownerRenewalHome(session);
  assert.equal(answered.state,'ready');
  assert.equal(answered.questions.find(q=>q.leaseId===l),undefined);
  assert.equal((await h.readRenewal(l)).ready,true);
});

test('R2: strict exact quarterly/yearly rent comparisons, including non-divisible stored totals', async () => {
  for (const [frequency, factor] of [['quarterly',3],['yearly',12]] as const) {
    for (const [currency,extra] of [['TWD',0],['TWD',100],['USD',0],['USD',1]] as const) {
      const l = await fixture(frequency,1000000*factor+extra);
      if (currency === 'USD') {
        await h.db.query("UPDATE properties SET currency='USD' WHERE id=(SELECT property_id FROM leases WHERE id=$1)",[l]);
        await h.db.query("UPDATE leases SET currency='USD' WHERE id=$1",[l]);
      }
      // With USD extra=1, integer division of the stored minor total would incorrectly report equality.
      assert.equal((await h.readRenewal(l)).currentTerms.currency,currency);
      assert.equal((await (await proposal(l,'10000')).save()).status,'saved');
      assert.equal(Boolean(await question(l)),extra>0);
      assert.equal((await h.readRenewal(l)).ready,extra===0);
      assert.equal((await (await proposal(l,'10001')).save()).status,'saved');
      assert.equal(await question(l),undefined);
      const higher = await h.readRenewal(l);
      assert.equal(higher.ready,true);
      assert.equal((higher.owners as {choice:string}[])[0].choice,'renew');
    }
  }
  const p = (await h.db.query("SELECT app.b094_asks_owner($1,'delegate_unless_lower','TWD','monthly',1000000,'USD',1) ok",[ORG_ID])).rows[0];
  assert.equal(p.ok,false,'different currencies never trigger a question');
});

test('R2: USD fractional major amounts compare at exact minor-unit precision', async () => {
  const l = await fixture('monthly',1000000);
  await h.db.query("UPDATE properties SET currency='USD' WHERE id=(SELECT property_id FROM leases WHERE id=$1)",[l]);
  await h.db.query("UPDATE leases SET currency='USD' WHERE id=$1",[l]);
  assert.equal((await (await proposal(l,'9999.99')).save()).status,'saved');
  assert.equal((await question(l))?.proposalRevision,1);
  assert.equal((await (await proposal(l,'10000.00')).save()).status,'saved');
  assert.equal(await question(l),undefined);
  assert.equal((await h.readRenewal(l)).ready,true);
});

test('R2: lower proposal is hidden when lease_renewal is OFF; legacy answers fail closed but existing receipts replay', async () => {
  const l = await fixture();
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  assert.equal((await question(l))?.proposalRevision,1);
  const replacement = await proposal(l,'9998');
  const before = await evidence(l);
  await flag('lease_renewal',false);
  try {
    const home = parseOwnerRenewalHome(await call('b094_owner_renewal_home',[],'owner'));
    assert.ok(home,'R1 surface remains admitted');
    assert.equal(home.questions.find(q => q.leaseId === l),undefined);
    assert.equal((await answer(l,0,1)).status,'not_found');
    assert.equal((await call('b094_owner_renewal_answer',[randomUUID(),l,0,'renew'],'owner')).status,'conflict');
    assert.equal((await call('b071_read_renewal',[l,null,null,false])).status,'disabled');
    assert.equal((await replacement.save()).status,'disabled');
    assert.deepEqual(await evidence(l),before);
  } finally { await flag('lease_renewal',true); }
  assert.equal((await question(l))?.proposalRevision,1);
  assert.equal((await (await proposal(l,'9998')).save()).status,'saved');
  const displayed = await question(l);
  assert.ok(displayed);
  assert.equal(displayed.proposalRevision,2);
  assert.deepEqual(displayed.proposalRent,{rentMinor:'999800',currency:'TWD',minorUnit:2});
  const legacyRequest = randomUUID();
  const beforeLegacy = await evidence(l);
  assert.deepEqual(await call('b094_owner_renewal_answer',[legacyRequest,l,displayed.revision,'renew'],'owner'),
    {status:'conflict'});
  assert.deepEqual(await evidence(l),beforeLegacy,'legacy conflict creates no intent head, version, receipt or audit');
  assert.deepEqual(await question(l),displayed);
  // A version-aware client can still answer the displayed question (including retrying that request ID).
  assert.deepEqual(await call('b094_owner_renewal_answer',[legacyRequest,l,displayed.revision,displayed.proposalRevision,'renew'],'owner'),
    { status:'saved',revision:1,choice:'renew',replayed:false });
  assert.equal(await question(l),undefined);
  const receipt = (await h.db.query('SELECT payload FROM app.lease_intent_receipts WHERE org_id=$1 AND request_id=$2',[ORG_ID,legacyRequest])).rows[0];
  assert.deepEqual(receipt.payload,['b094-renew-v2',l,0,2,'renew'],'versioned writer records the displayed revision');
  assert.equal((await (await proposal(l,'9997')).save()).status,'saved');
  const afterSave = await evidence(l);
  assert.deepEqual(await call('b094_owner_renewal_answer',[legacyRequest,l,0,'renew'],'owner'),
    { status:'saved',revision:1,choice:'renew',replayed:true });
  assert.deepEqual(await call('b094_owner_renewal_answer',[legacyRequest,l,0,'decline'],'owner'),{status:'conflict'});
  assert.deepEqual(await evidence(l),afterSave,'retry creates no duplicate intent or receipt after a proposal save');
});

test('R2: baseline currency change leaves the owner undecided without a question or error', async () => {
  for (const currentMinor of [10000,1000000]) {
    const l = await fixture();
    assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
    assert.equal((await question(l))?.proposalRevision,1);
    // Cover both directions of numeric comparison across currencies.
    await h.db.query("UPDATE properties SET currency='USD' WHERE org_id=$1 AND id=(SELECT property_id FROM leases WHERE id=$2)",[ORG_ID,l]);
    await h.db.query("UPDATE leases SET currency='USD',rent_amount_minor=$3 WHERE org_id=$1 AND id=$2",[ORG_ID,l,currentMinor]);
    const money = (await h.db.query("SELECT l.currency current_currency,l.rent_amount_minor::int current_minor,r.currency proposal_currency,r.monthly_rent_minor::int proposal_minor FROM leases l JOIN app.lease_renewal_term_revisions r ON r.org_id=l.org_id AND r.lease_id=l.id WHERE l.id=$1",[l])).rows[0];
    assert.deepEqual(money,{current_currency:'USD',current_minor:currentMinor,proposal_currency:'TWD',proposal_minor:999900});
    const before = await evidence(l);
    const home = parseOwnerRenewalHome(await call('b094_owner_renewal_home',[],'owner'));
    assert.ok(home,'no error or disabled surface');
    assert.equal(home.questions.find(q => q.leaseId === l),undefined);
    const v = await h.readRenewal(l);
    assert.equal(v.status,'ready');
    assert.equal(v.ready,false);
    assert.equal((v.owners as {choice:string}[])[0].choice,'undecided');
    assert.equal((await answer(l,0,1)).status,'not_found');
    assert.equal((await call('b094_owner_renewal_answer',[randomUUID(),l,0,'renew'],'owner')).status,'conflict');
    assert.equal((await issue(l)).status,'locked');
    assert.deepEqual(await evidence(l),before,'no owner intent, audit or successor');
  }
});

test('R2: property currency alone does not change the lease-currency comparison', async () => {
  const l = await fixture();
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  await h.db.query("UPDATE properties SET currency='USD' WHERE org_id=$1 AND id=(SELECT property_id FROM leases WHERE id=$2)",[ORG_ID,l]);
  assert.equal((await question(l))?.proposalRevision,1,'lease and saved proposal are still TWD');
  const view = await h.readRenewal(l);
  assert.equal(view.currentTerms.currency,'TWD');
  assert.equal((view.owners as {choice:string}[])[0].choice,'undecided');
  assert.equal((await answer(l,0,1)).status,'saved');
});

test('R2: two owners answer independently; final intent survives replacement, handoff needs both', async () => {
  const l = await fixture('monthly',1000000,true);
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  assert.equal((await question(l,'owner'))?.proposalRevision,1);
  assert.equal((await question(l,'owner2'))?.proposalRevision,1);
  assert.equal((await answer(l,0,1,'renew','owner')).status,'saved');
  assert.equal(await question(l),undefined);
  assert.ok(await question(l,'owner2'));
  assert.equal((await issue(l)).status,'locked');
  assert.equal((await (await proposal(l,'9998')).save()).status,'saved');
  assert.equal(await question(l),undefined,'explicit renewal is not price-specific');
  const before = await evidence(l);
  assert.deepEqual(await answer(l,1,1,'decline'),{status:'conflict',revision:1});
  assert.deepEqual(await answer(l,0,2,'decline'),{status:'conflict',revision:1});
  assert.deepEqual(await answer(l,1,2,'decline'),{status:'conflict',revision:1});
  assert.deepEqual(await evidence(l),before,'earlier intent kept');
  assert.equal((await answer(l,0,2,'renew','owner2')).status,'saved');
  assert.equal(await question(l,'owner2'),undefined);
  const handoff = await issue(l);
  assert.equal(handoff.status,'issued');
  assert.equal((await call('b071_read_handoff',[handoff.handoffId,false])).status,'ready');
  const v = await h.readRenewal(l);
  assert.equal(v.ready,true);
  assert.equal(v.tenantChoice,'renew');
  assert.equal(v.termsRevision,2);
  assert.equal((v.savedTerms as {inputs:RenewalInputs}).inputs.rent,'9998');
  assert.deepEqual((v.owners as {choice:string;revision:number}[]).map(o=>[o.choice,o.revision]),[['renew',1],['renew',1]]);
  assert.equal((await (await proposal(l,'9997')).save()).status,'saved');
  assert.equal((await call('b071_read_handoff',[handoff.handoffId,false])).status,'conflict','replacement invalidates earlier handoff');
  assert.equal(await question(l),undefined);
  assert.equal(await question(l,'owner2'),undefined);
  const replaced = await h.readRenewal(l);
  assert.equal(replaced.termsRevision,3);
  assert.equal((replaced.savedTerms as {inputs:RenewalInputs}).inputs.rent,'9997');
  assert.equal(replaced.ready,true,'proposal replacement alone invalidates the handoff');
  assert.equal(replaced.tenantChoice,'renew');
  assert.deepEqual((replaced.owners as {choice:string;revision:number}[]).map(o=>[o.choice,o.revision]),[['renew',1],['renew',1]]);

  const oldDemo = process.env.DEMO_MODE;
  process.env.DEMO_MODE = 'false';
  try {
    const form = new FormData();
    form.set('renewalHandoffId',handoff.handoffId);
    form.set('idempotencyKey',handoff.handoffId);
    const beforeCreate = await evidence(l);
    assert.equal(beforeCreate.successors,0);
    await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>form),{key:'b071.conflict'});
    assert.deepEqual(await evidence(l),beforeCreate,'no successor, new intent or proposal version, receipt or audit');
    assert.deepEqual((await h.db.query('SELECT consumed_at,new_lease_id FROM app.b071_renewal_handoffs WHERE id=$1',[handoff.handoffId])).rows,
      [{consumed_at:null,new_lease_id:null}]);
    assert.equal((await h.readRenewal(l)).ready,true);
  } finally {
    if (oldDemo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = oldDemo;
  }
});

test('R2: explicit decline or staff intent takes precedence over later saved terms', async () => {
  const l = await fixture();
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  assert.equal((await answer(l,0,1,'decline')).status,'saved');
  assert.equal((await (await proposal(l,'9998')).save()).status,'saved');
  assert.equal(await question(l),undefined,'a lower replacement does not reopen a decline');
  const declined = await evidence(l);
  assert.deepEqual(await answer(l,1,2,'renew'),{status:'conflict',revision:1});
  assert.deepEqual(await evidence(l),declined);
  assert.equal(((await h.readRenewal(l)).owners as {choice:string}[])[0].choice,'decline');
  assert.equal((await (await proposal(l,'10001')).save()).status,'saved');
  assert.equal(await question(l),undefined);
  assert.equal((await (await proposal(l,'9998')).save()).status,'saved');
  assert.equal(await question(l),undefined,'decline persists even when rent is lower');
  const finalDecline = await h.readRenewal(l);
  assert.equal(finalDecline.ready,false);
  assert.equal((finalDecline.owners as {choice:string}[])[0].choice,'decline');
  assert.equal((await issue(l)).status,'locked');
  const staff = await fixture();
  assert.equal((await (await proposal(staff,'9999')).save()).status,'saved');
  assert.equal((await h.record(staff,'renew','owner:'+owners[0])).status,'saved');
  assert.equal(await question(staff),undefined);
  assert.equal((await (await proposal(staff,'9998')).save()).status,'saved');
  assert.equal(await question(staff),undefined);
  assert.equal((await h.readRenewal(staff)).ready,true);
});

test('R2: equal to lower, undecided and versioned replay', async () => {
  const l = await fixture();
  assert.equal((await (await proposal(l,'10000')).save()).status,'saved');
  assert.equal(await question(l),undefined);
  assert.equal((await answer(l,0,1)).status,'not_found');
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  assert.equal((await question(l))?.proposalRevision,2);
  const request = randomUUID();
  const args = [request,l,0,2,'undecided'];
  assert.deepEqual(await call('b094_owner_renewal_answer',args,'owner'),{status:'saved',revision:1,choice:'undecided',replayed:false});
  assert.equal((await question(l))?.undecided,true);
  assert.equal((await question(l))?.revision,1);
  assert.equal((await (await proposal(l,'9998')).save()).status,'saved');
  const before = await evidence(l);
  assert.deepEqual(await call('b094_owner_renewal_answer',args,'owner'),{status:'saved',revision:1,choice:'undecided',replayed:true});
  assert.deepEqual(await call('b094_owner_renewal_answer',[request,l,0,2,'renew'],'owner'),{status:'conflict'},'same request, different choice');
  assert.deepEqual(await call('b094_owner_renewal_answer',[request,l,0,3,'undecided'],'owner'),{status:'conflict'},'same request, different positive proposal revision');
  assert.deepEqual(await answer(l,1,2,'renew'),{status:'conflict',revision:1},'current intent revision, stale proposal revision');
  assert.deepEqual(await answer(l,0,3),{status:'conflict',revision:1});
  assert.deepEqual(await evidence(l),before);
  assert.equal((await question(l))?.proposalRevision,3);
  assert.equal((await question(l))?.revision,1);
  assert.equal((await question(l))?.undecided,true);
  const finalArgs = [randomUUID(),l,1,3,'renew'];
  assert.deepEqual(await call('b094_owner_renewal_answer',finalArgs,'owner'),{status:'saved',revision:2,choice:'renew',replayed:false});
  assert.equal(await question(l),undefined);
  const finalEvidence = await evidence(l);
  assert.deepEqual(await call('b094_owner_renewal_answer',finalArgs,'owner'),{status:'saved',revision:2,choice:'renew',replayed:true});
  assert.deepEqual(await evidence(l),finalEvidence);
});

test('R1 with lease_renewal ON: ask_every_time stays asked with higher and lower saved proposals; legacy retry survives first save', async () => {
  await setOwner2Rule('ask_every_time');
  try {
    for (const rent of ['10001','9999']) for (const legacy of [true,false]) {
      const l = await fixture('monthly',1000000,true);
      assert.equal((await question(l,'owner2'))?.proposalRevision,0);
      assert.equal((await question(l,'owner2'))?.proposalRent,null);
      assert.equal((await (await proposal(l,rent)).save()).status,'saved');
      if (rent === '10001') assert.equal(await question(l),undefined);
      else assert.equal((await question(l))?.proposalRevision,1);
      assert.equal((await question(l,'owner2'))?.proposalRevision,1);
      const home = parseOwnerRenewalHome(await call('b094_owner_renewal_home',[],'owner2'));
      assert.equal(home?.rule,'ask_every_time','home supplies the reason-line rule');
      assert.equal(home?.questions.find(q=>q.leaseId===l)?.proposalRent,null);
      const view = await h.readRenewal(l);
      assert.equal(view.status,'ready');
      assert.equal(view.termsRevision,1);
      assert.equal(view.ready,false);
      assert.equal((view.owners as {contactId:string;choice:string}[]).find(o=>o.contactId===owners[1])?.choice,'undecided');
      const args = legacy ? [randomUUID(),l,0,'renew'] : [randomUUID(),l,0,1,'renew'];
      assert.equal((await call('b094_owner_renewal_answer',args,'owner2')).status,'saved');
    }
    const replayLease = await fixture('monthly',1000000,true);
    const args = [randomUUID(),replayLease,0,'renew'];
    assert.deepEqual(await call('b094_owner_renewal_answer',args,'owner2'),{status:'saved',revision:1,choice:'renew',replayed:false});
    assert.deepEqual((await h.db.query('SELECT payload FROM app.lease_intent_receipts WHERE org_id=$1 AND request_id=$2',[ORG_ID,args[0]])).rows[0].payload,['b094-renew-v2',replayLease,0,0,'renew']);
    assert.equal((await (await proposal(replayLease,'10001')).save()).status,'saved');
    const after = await evidence(replayLease);
    assert.deepEqual(await call('b094_owner_renewal_answer',args,'owner2'),{status:'saved',revision:1,choice:'renew',replayed:true});
    assert.deepEqual(await evidence(replayLease),after);
  } finally {
    await setOwner2Rule('delegate_unless_lower');
  }
});

test('R2: a historical R1 receipt replays after the owner changes to delegate_unless_lower', async () => {
  const l = await fixture('monthly',1000000,true);
  const request = randomUUID();
  const result = {status:'saved',revision:1,choice:'renew'};
  await setOwner2Rule('ask_every_time');
  try {
    // Seed the immutable receipt as stored by the pre-R2 writer; do not rewrite a v2 receipt.
    await h.db.query('INSERT INTO app.lease_intent_receipts(org_id,actor_user_id,request_id,lease_id,payload,result) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)',
      [ORG_ID,USERS.owner2,request,l,JSON.stringify(['b094-renew-v1',l,0,'renew']),JSON.stringify(result)]);
  } finally {
    await setOwner2Rule('delegate_unless_lower');
  }
  const before = await evidence(l);
  assert.deepEqual(await call('b094_owner_renewal_answer',[request,l,0,'renew'],'owner2'),{...result,replayed:true});
  assert.deepEqual(await evidence(l),before,'historical receipt replay does not write');
});

test('R1 with lease_renewal ON: delegate_notify remains delegated with a lower saved proposal', async () => {
  await setOwner2Rule('delegate_notify');
  try {
    const l = await fixture('monthly',1000000,true);
    assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
    assert.equal((await question(l))?.proposalRevision,1);
    assert.equal(await question(l,'owner2'),undefined);
    assert.equal((await answer(l,0,1,'renew','owner2')).status,'not_found');
    const v = await h.readRenewal(l);
    assert.equal((v.owners as {contactId:string;choice:string}[]).find(o=>o.contactId===owners[1])?.choice,'renew');
  } finally {
    await setOwner2Rule('delegate_unless_lower');
  }
});

test('R2: saved proposal and real successor creation require all parties at renew', async () => {
  const oldDemo = process.env.DEMO_MODE;
  process.env.DEMO_MODE = 'false';
  try {
    for (const choice of ['undecided','decline']) {
      const l = await fixture();
      // The approved terms editor requires tenant renew before the initial save.
      assert.equal((await h.record(l,choice,'tenant',choice==='decline'?'2030-01-01':null)).status,'saved');
      const unready = await proposal(l,'9999');
      assert.equal(unready.compared.proposalEditable,false);
      assert.equal(unready.compared.proposalSavable,false);
      assert.equal((await unready.save()).status,'invalid');
      assert.equal((await h.record(l,'renew')).status,'saved');
      assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
      assert.equal((await answer(l,0,1)).status,'saved');
      const opened = await issue(l);
      assert.equal(opened.status,'issued');
      const form = new FormData();
      form.set('renewalHandoffId',opened.handoffId);
      form.set('idempotencyKey',opened.handoffId);
      // A valid, previously issued handoff must not create a successor once the tenant changes intent.
      assert.equal((await h.record(l,choice,'tenant',choice==='decline'?'2030-01-01':null)).status,'saved');
      const blocked = await h.readRenewal(l);
      assert.equal(blocked.tenantChoice,choice);
      assert.equal(blocked.termsRevision,1);
      assert.equal(blocked.ready,false);
      assert.equal((await issue(l)).status,'locked');
      const before = await evidence(l);
      await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>form),{key:'b071.conflict'});
      assert.deepEqual(await evidence(l),before);
      assert.equal(before.successors,0);
      assert.equal((await h.record(l,'renew')).status,'saved');
      assert.equal((await h.readRenewal(l)).ready,true);
      const fresh = await issue(l);
      assert.equal(fresh.status,'issued');
      form.set('renewalHandoffId',fresh.handoffId);
      form.set('idempotencyKey',fresh.handoffId);
      const created = await createRenewalLeaseFromForm(h.session(),()=>form);
      assert.equal((await createRenewalLeaseFromForm(h.session(),()=>form)).leaseId,created.leaseId);
      assert.equal((await evidence(l)).successors,1);
      assert.equal((await h.db.query('SELECT previous_lease_id FROM leases WHERE id=$1',[created.leaseId])).rows[0].previous_lease_id,l);
    }
  } finally {
    if (oldDemo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = oldDemo;
  }
});

test('R2: real successor creation refuses a handoff when an owner is undecided or declining', async () => {
  const oldDemo = process.env.DEMO_MODE;
  process.env.DEMO_MODE = 'false';
  try {
    for (const scenario of ['lower-undecided','lower-decline','decline-same-proposal'] as const) {
      const choice = scenario === 'lower-undecided' ? 'undecided' : 'decline';
      const l = await fixture();
      assert.equal((await (await proposal(l,'10000')).save()).status,'saved');
      const delegated = await h.readRenewal(l);
      assert.equal(delegated.ready,true);
      assert.equal((delegated.owners as {choice:string;revision:number}[])[0].choice,'renew');
      assert.equal((delegated.owners as {choice:string;revision:number}[])[0].revision,0);
      const opened = await issue(l);
      assert.equal(opened.status,'issued');
      assert.equal((await call('b071_read_handoff',[opened.handoffId,false])).status,'ready');
      const form = new FormData();
      form.set('renewalHandoffId',opened.handoffId);
      form.set('idempotencyKey',opened.handoffId);

      if (scenario === 'decline-same-proposal') {
        // Also isolate an owner decline recorded by staff, without any proposal replacement.
        assert.equal((await h.record(l,'decline','owner:'+owners[0],'2030-01-01')).status,'saved');
      } else {
        assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
        assert.equal((await question(l))?.proposalRevision,2);
        if (choice === 'decline') {
          assert.equal((await answer(l,0,2,'decline')).status,'saved');
          assert.equal(await question(l),undefined);
        }
      }
      const blocked = await h.readRenewal(l);
      assert.equal(blocked.tenantChoice,'renew');
      assert.equal(blocked.termsRevision,scenario === 'decline-same-proposal' ? 1 : 2);
      assert.equal(blocked.ready,false);
      assert.equal((blocked.owners as {choice:string}[])[0].choice,choice);
      assert.equal((await issue(l)).status,'locked');
      const before = await evidence(l);
      assert.equal(before.successors,0);
      await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>form),{key:'b071.conflict'},scenario);
      assert.deepEqual(await evidence(l),before,'no successor, new intent or proposal version, receipt or audit');
      assert.deepEqual((await h.db.query('SELECT consumed_at,new_lease_id FROM app.b071_renewal_handoffs WHERE id=$1',[opened.handoffId])).rows[0],
        {consumed_at:null,new_lease_id:null});
      assert.equal(((await h.readRenewal(l)).owners as {choice:string}[])[0].choice,choice);
    }
  } finally {
    if (oldDemo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = oldDemo;
  }
});

test('R2: invalid proposal and flag-OFF/role/scope denial leave evidence unchanged', async () => {
  const l = await fixture();
  const invalid = await proposal(l,'9999',{months:''});
  assert.equal((await invalid.save()).status,'invalid');
  const low = await proposal(l,'9999');
  const before = await evidence(l);
  for (const who of ['accountant','maintenance','tenant','owner','coastAdmin'] as const)
    await assert.rejects(low.save(who),{code:'42501'});
  for (const key of ['brand_v3','owner_rules','owner_renewal_v1']) {
    await flag(key,false);
    try {
      assert.equal(await call('b094_owner_renewal_home',[],'owner'),null);
      assert.equal((await answer(l,0,0)).status,'disabled');
      assert.equal((await low.save()).status,key === 'brand_v3' ? 'disabled' : key === 'owner_rules' ? 'conflict' : 'invalid');
      if (key !== 'brand_v3') {
        const fresh = await proposal(l,'9999');
        assert.equal(fresh.compared.status,'ready');
        assert.equal(fresh.compared.proposalEditable,false);
        assert.equal(fresh.compared.proposalSavable,false);
        assert.ok(fresh.compared.fingerprint);
        assert.equal((await fresh.save()).status,'invalid');
      }
      assert.deepEqual(await evidence(l),before);
    } finally { await flag(key,true); }
  }
  assert.equal((await low.save()).status,'saved');
  const saved = await evidence(l);
  assert.equal(await question(l,'owner2'),undefined);
  assert.equal((await answer(l,0,1,'renew','owner2')).status,'not_found');
  for (const who of ['admin','tenant','accountant','maintenance','coastAdmin'] as const) {
    await assert.rejects(answer(l,0,1,'renew',who),{code:'42501'});
    await assert.rejects(call('b094_owner_renewal_answer',[randomUUID(),l,0,'renew'],who),{code:'42501'});
  }
  for (const key of ['brand_v3','owner_rules','owner_renewal_v1','lease_renewal']) {
    for (const layer of (key === 'brand_v3' ? ['org'] : ['org','allowlist','platform']) as ('org'|'allowlist'|'platform')[]) {
      const next = await proposal(l,'9998');
      await flag(key,false,layer);
      try {
        if (layer === 'platform') {
          const settings = (await h.db.query("SELECT o.feature_flags->($2::text) org_flag,f.value FROM organizations o JOIN platform_settings f ON f.key=$2 WHERE o.id=$1",[ORG_ID,key])).rows[0];
          assert.equal(settings.org_flag,true);
          assert.deepEqual(settings.value,{enabled:false,allowed_org_ids:[ORG_ID]});
        }
        if (key === 'lease_renewal') {
          assert.equal((await next.save()).status,'disabled');
          assert.equal(await question(l),undefined);
          const home = parseOwnerRenewalHome(await call('b094_owner_renewal_home',[],'owner'));
          assert.ok(home,'R1 home remains admitted when lease_renewal is OFF at '+layer);
          assert.equal(home.questions.find(q=>q.leaseId===l),undefined);
          assert.equal((await answer(l,0,1)).status,'not_found');
          assert.equal((await call('b094_owner_renewal_answer',[randomUUID(),l,0,'renew'],'owner')).status,'conflict');
        } else {
          assert.equal(await call('b094_owner_renewal_home',[],'owner'),null);
          assert.equal((await answer(l,0,1)).status,'disabled');
          assert.equal((await call('b094_owner_renewal_answer',[randomUUID(),l,0,'renew'],'owner')).status,'disabled');
          const view = await h.readRenewal(l);
          if (key === 'brand_v3') assert.equal(view.status,'disabled');
          else {
            assert.equal(view.status,'ready');
            assert.equal(view.proposalEditable,false);
            const fresh = await proposal(l,'9998');
            assert.equal(fresh.compared.status,'ready');
            assert.equal(fresh.compared.proposalEditable,false);
            assert.equal(fresh.compared.proposalSavable,false);
            assert.ok(fresh.compared.fingerprint);
            assert.equal((await fresh.save()).status,'invalid');
          }
          assert.equal((await next.save()).status,key === 'brand_v3' ? 'disabled' : key === 'owner_rules' ? 'conflict' : 'invalid');
        }
        assert.deepEqual(await evidence(l),saved);
      } finally { await flag(key,true); }
    }
  }
  const c = await h.begin('owner');
  try {
    await c.query("SELECT set_config('app.active_org_id',$1,true)",[randomUUID()]);
    await assert.rejects(h.call(c,'b094_owner_renewal_home',[],'owner'),{code:'42501'});
  } finally { await h.close(c); }
  // Create a fully eligible foreign lease owned by the same user, with a genuinely saved proposal.
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true,\"owner_rules\":true,\"owner_renewal_v1\":true,\"lease_renewal\":true}'::jsonb WHERE id=$1",[ORG2_ID]);
  await h.db.query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',jsonb_build_array($1::text,$2::text)) WHERE key IN ('lease_renewal','owner_rules','owner_renewal_v1')",[ORG_ID,ORG2_ID]);
  const foreignOwner = (await h.db.query("INSERT INTO contacts(org_id,user_id,display_name,is_owner) VALUES($1,$2,'Foreign synthetic owner',true) RETURNING id",[ORG2_ID,USERS.owner])).rows[0].id;
  const property = (await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Foreign synthetic','TW','TWD','Asia/Taipei') RETURNING id",[ORG2_ID])).rows[0].id;
  const unit = (await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Foreign','whole_unit') RETURNING id",[ORG2_ID,property])).rows[0].id;
  const foreign = (await h.db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-30,current_date+30,'TWD',1000000) RETURNING id",[ORG2_ID,property,unit])).rows[0].id as string;
  await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-30)",[ORG2_ID,property,foreignOwner]);
  assert.equal((await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,'primary' FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant",[ORG2_ID,foreign,USERS.tenant])).rowCount,1);
  await h.db.query("INSERT INTO app.b091_owner_rule_revisions(org_id,owner_contact_id,revision,renewal_rule,previous_rule,request_id,created_by) VALUES($1,$2,1,'delegate_unless_lower','delegate_notify',$3,$4)",[ORG2_ID,foreignOwner,randomUUID(),USERS.owner]);
  const inputs = {...await h.inputs(foreign),rent:'9999'};
  const initial = await call('b071_read_renewal',[foreign,inputs,null,false],'coastAdmin',ORG2_ID);
  assert.equal(initial.status,'ready');
  assert.equal((await call('b071_record_party_intent',[foreign,randomUUID(),'tenant',initial.intentRevision,initial.noticeRevision,initial.intentFingerprint,'renew','phone','2026-11-28',null,false],'coastAdmin',ORG2_ID)).status,'saved');
  const comparable = await call('b071_read_renewal',[foreign,inputs,null,false],'coastAdmin',ORG2_ID);
  assert.equal(comparable.proposalSavable,true);
  assert.equal((await call('b071_save_renewal_terms',[foreign,randomUUID(),comparable.fingerprint,inputs,'',false],'coastAdmin',ORG2_ID)).status,'saved');
  const foreignHome = parseOwnerRenewalHome(await call('b094_owner_renewal_home',[],'owner',ORG2_ID));
  assert.equal(foreignHome?.questions.find(q=>q.leaseId===foreign)?.proposalRevision,1);
  const foreignRead = await call('b071_read_renewal',[foreign,inputs,null,false],'coastAdmin',ORG2_ID);
  const saveArgs = [foreign,randomUUID(),foreignRead.fingerprint,inputs,'',false];
  const legacyArgs = [randomUUID(),foreign,0,'renew'];
  const versionedArgs = [randomUUID(),foreign,0,1,'renew'];
  const foreignBefore = await evidence(foreign);
  assert.equal((await h.db.query('SELECT count(*)::int n FROM org_members WHERE org_id=$1 AND user_id=$2',[ORG2_ID,USERS.admin])).rows[0].n,0);
  assert.equal(await question(foreign),undefined);
  assert.equal((await answer(foreign,0,1)).status,'not_found');
  assert.equal((await call('b094_owner_renewal_answer',legacyArgs,'owner')).status,'conflict');
  assert.equal((await call('b071_read_renewal',[foreign,null,null,false])).status,'not_found');
  // The foreign lease has no scoped snapshot; the supplied non-null fingerprint conflicts.
  assert.ok(foreignRead.fingerprint);
  assert.equal((await call('b071_save_renewal_terms',saveArgs)).status,'conflict');
  await assert.rejects(call('b071_save_renewal_terms',saveArgs,'admin',ORG2_ID,ORG2_ID),{code:'42501'});
  await assert.rejects(call('b071_save_renewal_terms',saveArgs,'coastAdmin',ORG2_ID,ORG_ID),{code:'42501'});
  await assert.rejects(call('b094_owner_renewal_home',[],'owner',ORG2_ID,ORG_ID),{code:'42501'});
  for (const args of [legacyArgs,versionedArgs])
    await assert.rejects(call('b094_owner_renewal_answer',args,'owner',ORG2_ID,ORG_ID),{code:'42501'});
  assert.deepEqual(await evidence(foreign),foreignBefore);
  // Positive controls: the identical scoped save and current-revision answer work with the correct pin.
  assert.equal((await call('b071_save_renewal_terms',saveArgs,'coastAdmin',ORG2_ID)).status,'saved');
  assert.equal((await call('b094_owner_renewal_answer',[randomUUID(),foreign,0,2,'renew'],'owner',ORG2_ID)).status,'saved');
  assert.deepEqual(await evidence(l),saved);
});

test('R2: helpers private, both answer overloads service only; no direct proposal grants', async () => {
  const signatures = [
    ['app.b094_asks_owner(uuid,text,text,text,bigint,text,bigint)',false],
    ['app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,integer,text)',true],
    ['app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,text)',true],
    ['app.b094_owner_renewal_home(uuid,uuid,text,uuid)',true],
    ['app.b071_save_renewal_terms(uuid,uuid,text,uuid,uuid,uuid,text,jsonb,text,boolean)',true],
    ['app.b071_snapshot(uuid,uuid,jsonb)',false],
  ] as const;
  for (const [sig,service] of signatures) {
    const attrs = (await h.db.query("SELECT prosecdef,proconfig,EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) WHERE grantee=0 AND privilege_type='EXECUTE') public_exec FROM pg_proc WHERE oid=$1::regprocedure",[sig])).rows[0];
    assert.equal(attrs.prosecdef,true);
    assert.equal(attrs.public_exec,false);
    assert.equal(attrs.proconfig[0].replaceAll(' ',''),'search_path=pg_catalog,pg_temp');
    for (const role of ['anon','authenticated','service_role'])
      assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok",[role,sig])).rows[0].ok,service&&role==='service_role');
  }
  for (const role of ['anon','authenticated','service_role'])
    assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.lease_renewal_term_revisions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') ok",[role])).rows[0].ok,false);
});
