import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { renewalHarness, ORG_ID, USERS } from './b071-renewal-fixtures';
import { ORG2_ID } from './ids';
import type { Who } from './r34-handover-schedule-fixtures';
import type { RenewalInputs } from '../lib/b071-renewal';
import { compareRenewalTermsFor, saveRenewalTermsFor } from './b071-renewal-ui';
import { partyRevisions } from '../lib/b071-renewal-ui';
import { parseOwnerRenewalHome } from './b094-owner-renewal';

// OWN-36-AC1 / MGT-130 R2: disposable DB; real B-071 and B-094 service gateways.
let h: Awaited<ReturnType<typeof renewalHarness>>;
let owners: string[];
const flag = async (key: string, on: boolean) => {
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
  if (key !== 'brand_v3') await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)) WHERE key=$1", [key, on, ORG_ID]);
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
async function fixture(frequency = 'monthly', rent = 1000000, multi = false) {
  const l = await h.fixture('Asia/Taipei');
  await h.db.query('UPDATE leases SET rent_frequency=$2,rent_amount_minor=$3 WHERE id=$1', [l,frequency,rent]);
  for (const id of owners.slice(0, multi ? 2 : 1))
    await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) SELECT org_id,property_id,$2,current_date-30 FROM leases WHERE id=$1", [l,id]);
  assert.equal((await h.record(l)).status,'saved');
  return l;
}
async function call(name: string, args: unknown[], who: Who = 'admin') {
  const c = await h.begin(who);
  try {
    const result = await h.call(c,name,args,who);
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

test('R2: strict exact quarterly/yearly rent comparisons, including non-divisible stored totals', async () => {
  for (const [frequency, factor] of [['quarterly',3],['yearly',12]] as const) {
    for (const extra of [0,100]) {
      const l = await fixture(frequency,1000000*factor+extra);
      assert.equal((await (await proposal(l,'10000')).save()).status,'saved');
      assert.equal(Boolean(await question(l)),extra>0);
      assert.equal((await h.readRenewal(l)).ready,extra===0);
      assert.equal((await (await proposal(l,'10001')).save()).status,'saved');
      assert.equal(await question(l),undefined);
    }
  }
  const p = (await h.db.query("SELECT app.b094_asks_owner($1,'delegate_unless_lower','TWD','monthly',1000000,'USD',1) ok",[ORG_ID])).rows[0];
  assert.equal(p.ok,false,'different currencies never trigger a question');
});

test('R2: existing lower proposal is hidden and cannot be answered when lease_renewal is OFF', async () => {
  const l = await fixture();
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  assert.equal((await question(l))?.proposalRevision,1);
  const before = await evidence(l);
  await flag('lease_renewal',false);
  try {
    const home = parseOwnerRenewalHome(await call('b094_owner_renewal_home',[],'owner'));
    assert.ok(home,'R1 surface remains admitted');
    assert.equal(home.questions.find(q => q.leaseId === l),undefined);
    assert.equal((await answer(l,0,1)).status,'not_found');
    assert.equal((await call('b094_owner_renewal_answer',[randomUUID(),l,0,'renew'],'owner')).status,'not_found');
    assert.equal((await call('b071_read_renewal',[l,null,null,false])).status,'disabled');
    assert.deepEqual(await evidence(l),before);
  } finally { await flag('lease_renewal',true); }
  assert.equal((await question(l))?.proposalRevision,1);
  assert.equal((await (await proposal(l,'9998')).save()).status,'saved');
  const legacyRequest = randomUUID();
  assert.deepEqual(await call('b094_owner_renewal_answer',[legacyRequest,l,0,'renew'],'owner'),
    { status:'saved',revision:1,choice:'renew',replayed:false });
  assert.equal(await question(l),undefined);
  const receipt = (await h.db.query('SELECT payload FROM app.lease_intent_receipts WHERE org_id=$1 AND request_id=$2',[ORG_ID,legacyRequest])).rows[0];
  assert.deepEqual(receipt.payload,['b094-renew-v2',l,0,2,'renew'],'legacy wrapper uses the latest revision');
});

test('R2: baseline currency change leaves the owner undecided without a question or error', async () => {
  const l = await fixture();
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  assert.equal((await question(l))?.proposalRevision,1);
  // A numeric comparison without the currency check would now auto-delegate.
  await h.db.query("UPDATE properties SET currency='USD' WHERE org_id=$1 AND id=(SELECT property_id FROM leases WHERE id=$2)",[ORG_ID,l]);
  await h.db.query("UPDATE leases SET currency='USD',rent_amount_minor=10000 WHERE org_id=$1 AND id=$2",[ORG_ID,l]);
  const before = await evidence(l);
  const home = parseOwnerRenewalHome(await call('b094_owner_renewal_home',[],'owner'));
  assert.ok(home,'no error or disabled surface');
  assert.equal(home.questions.find(q => q.leaseId === l),undefined);
  const v = await h.readRenewal(l);
  assert.equal(v.status,'ready');
  assert.equal(v.ready,false);
  assert.equal((v.owners as {choice:string}[])[0].choice,'undecided');
  assert.equal((await answer(l,0,1)).status,'not_found');
  assert.equal((await issue(l)).status,'locked');
  assert.deepEqual(await evidence(l),before,'no owner intent, audit or successor');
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
  assert.deepEqual(await evidence(l),before,'earlier intent kept');
  assert.equal((await answer(l,0,2,'renew','owner2')).status,'saved');
  assert.equal(await question(l,'owner2'),undefined);
  const handoff = await issue(l);
  assert.equal(handoff.status,'issued');
  const v = await h.readRenewal(l);
  assert.equal(v.ready,true);
  assert.deepEqual((v.owners as {choice:string;revision:number}[]).map(o=>[o.choice,o.revision]),[['renew',1],['renew',1]]);
  assert.equal((await (await proposal(l,'9997')).save()).status,'saved');
  assert.equal((await call('b071_read_handoff',[handoff.handoffId,false])).status,'conflict','replacement invalidates earlier handoff');
  assert.equal(await question(l),undefined);
  assert.equal(await question(l,'owner2'),undefined);
});

test('R2: explicit decline or staff intent takes precedence over later saved terms', async () => {
  const l = await fixture();
  assert.equal((await (await proposal(l,'9999')).save()).status,'saved');
  assert.equal((await answer(l,0,1,'decline')).status,'saved');
  assert.equal((await (await proposal(l,'10001')).save()).status,'saved');
  assert.equal(await question(l),undefined);
  assert.equal((await h.readRenewal(l)).ready,false);
  assert.equal((await issue(l)).status,'locked');
  const staff = await fixture();
  assert.equal((await (await proposal(staff,'9999')).save()).status,'saved');
  assert.equal((await h.record(staff,'renew','owner:'+owners[0])).status,'saved');
  assert.equal(await question(staff),undefined);
  assert.equal((await (await proposal(staff,'9998')).save()).status,'saved');
  assert.equal(await question(staff),undefined);
  assert.equal((await h.readRenewal(staff)).ready,true);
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
      assert.notEqual((await low.save()).status,'saved');
      assert.deepEqual(await evidence(l),before);
    } finally { await flag(key,true); }
  }
  assert.equal((await low.save()).status,'saved');
  const saved = await evidence(l);
  assert.equal(await question(l,'owner2'),undefined);
  assert.equal((await answer(l,0,1,'renew','owner2')).status,'not_found');
  for (const who of ['admin','tenant'] as const) await assert.rejects(answer(l,0,1,'renew',who),{code:'42501'});
  const c = await h.begin('owner');
  try {
    await c.query("SELECT set_config('app.active_org_id',$1,true)",[randomUUID()]);
    await assert.rejects(h.call(c,'b094_owner_renewal_home',[],'owner'),{code:'42501'});
  } finally { await h.close(c); }
  const foreign = (await h.db.query('SELECT id FROM public.leases WHERE org_id=$1 LIMIT 1',[ORG2_ID])).rows[0].id as string;
  const foreignBefore = await evidence(foreign);
  assert.equal(await question(foreign),undefined);
  assert.equal((await answer(foreign,0,0)).status,'not_found');
  assert.equal((await call('b071_read_renewal',[foreign,null,null,false])).status,'not_found');
  assert.notEqual((await call('b071_save_renewal_terms',[foreign,randomUUID(),low.compared.fingerprint,low.inputs,'',false])).status,'saved');
  assert.deepEqual(await evidence(foreign),foreignBefore);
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
