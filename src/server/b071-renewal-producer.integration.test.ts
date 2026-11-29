import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { renewalHarness, ORG_ID, USERS } from './b071-renewal-fixtures';
import { openRenewalCreate, readRenewalPrefill, saveRenewalTerms } from './b071-renewal';
import { createRenewalLeaseFromForm, createLeaseFromForm } from './lease-form';
let h:Awaited<ReturnType<typeof renewalHarness>>;
const oldDemo=process.env.DEMO_MODE;
test.before(async()=>{h=await renewalHarness();process.env.DEMO_MODE='false';});
test.after(async()=>{if(oldDemo===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=oldDemo;await h?.cleanup();});
async function prepare() {
 const lease=await h.fixture('Asia/Taipei');await h.record(lease);const inputs=await h.inputs(lease),initial=await h.readRenewal(lease,inputs);
 assert.equal((await saveRenewalTerms(h.session(),()=>({leaseId:lease,inputs,fingerprint:initial.fingerprint,requestId:randomUUID()}))).status,'saved');
 const view=await h.readRenewal(lease);
 const opened=await openRenewalCreate(h.session(),()=>({leaseId:lease,termsRevision:Number(view.termsRevision),fingerprint:view.fingerprint}));
 assert.deepEqual(Object.keys(opened),['handoffId']);
 const prefill=await readRenewalPrefill(h.session(),()=>opened);
 const form=new FormData();for(const [k,v] of Object.entries(prefill.inputs))form.set(k,v);
 form.set('renewalHandoffId',opened.handoffId);form.set('idempotencyKey',opened.handoffId);form.set('roomId',prefill.targetId);form.set('tenantMode',prefill.tenantContactId);
 return {lease,inputs,view,opened,form};
}

async function facts(lease:string) {return (await h.db.query("SELECT * FROM app.lease_intent_staff_actions WHERE org_id=$1 AND lease_id=$2 AND kind='renewal_drafted'",[ORG_ID,lease])).rows;}

test('MGT-130 AC6/8 real createLease save emits exactly one linked fact and replay returns same lease',async()=>{
 const f=await prepare();assert.equal((await facts(f.lease)).length,0);
 const prior=(await h.db.query('SELECT renewal_status FROM leases WHERE id=$1',[f.lease])).rows[0].renewal_status;
 const created=await createRenewalLeaseFromForm(h.session(),()=>f.form);
 const rows=await facts(f.lease);assert.equal(rows.length,1);assert.equal(rows[0].source_record_id,created.leaseId);
 const saved=(await h.db.query('SELECT previous_lease_id,status,esign_status FROM leases WHERE id=$1',[created.leaseId])).rows[0];
 assert.deepEqual(saved,{previous_lease_id:f.lease,status:'pending_signature',esign_status:'sent'});
 assert.equal((await h.db.query('SELECT renewal_status FROM leases WHERE id=$1',[f.lease])).rows[0].renewal_status,prior);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM lease_parties WHERE lease_id=$1 AND role='primary'",[created.leaseId])).rows[0].n,1);
 const replay=await createRenewalLeaseFromForm(h.session(),()=>f.form);assert.equal(replay.leaseId,created.leaseId);assert.equal(replay.reused,true);assert.equal((await facts(f.lease)).length,1);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM app.lease_renewal_receipts WHERE lease_id=$1 AND operation='create'",[f.lease])).rows[0].n,1);
 const c=await h.begin('tenant');try {const tenant=await h.call(c,'b089_read',[f.lease,true,false],'tenant');assert.equal(tenant.isAnswerer,true);assert.equal(tenant.staffActed,true);assert.equal(tenant.editable,false);}finally{await h.close(c);}
 await assert.rejects(h.db.query('UPDATE leases SET rent_amount_minor=rent_amount_minor+100 WHERE id=$1',[f.lease]),{code:'42501'});
 await assert.rejects(h.db.query('UPDATE leases SET previous_lease_id=NULL WHERE id=$1',[created.leaseId]),{code:'42501'});
});
test('MGT-130 AC6 compare/open/terms/unsaved and ordinary creates do not emit renewal facts',async()=>{
 const f=await prepare();assert.equal((await facts(f.lease)).length,0);
 assert.equal((await saveRenewalTerms(h.session(),()=>({leaseId:f.lease,inputs:f.inputs,fingerprint:f.view.fingerprint,requestId:randomUUID()}))).status,'saved');
 assert.equal((await facts(f.lease)).length,0);
 // Ordinary create uses the same target and primary but has no renewal handoff.
 f.form.delete('renewalHandoffId');f.form.set('idempotencyKey',randomUUID());
 const ordinary=await createLeaseFromForm(h.session(),f.form);
 assert.equal((await facts(f.lease)).length,0);
 assert.equal((await h.db.query('SELECT previous_lease_id FROM leases WHERE id=$1',[ordinary.leaseId])).rows[0].previous_lease_id,null);
});
test('MGT-130 AC6 forged/expired/changed-terms/other-actor/org/environment ids refuse without writes',async()=>{
 const f=await prepare();
 for(const id of ['forged',randomUUID()]) {
  f.form.set('renewalHandoffId',id);await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>f.form));
 }
 f.form.set('renewalHandoffId',f.opened.handoffId);
 await assert.rejects(createRenewalLeaseFromForm(h.session('manager'),()=>f.form));
 await assert.rejects(createRenewalLeaseFromForm(h.session('coastAdmin'),()=>f.form));
 await assert.rejects(createRenewalLeaseFromForm({...h.session(),environment:'sandbox'},()=>f.form));
 const changed={...f.inputs,rent:'11000'},view=await h.readRenewal(f.lease,changed);
 assert.equal((await saveRenewalTerms(h.session(),()=>({leaseId:f.lease,inputs:changed,fingerprint:view.fingerprint,requestId:randomUUID()}))).status,'saved');
 await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>f.form));
 const expired=await prepare();
 await h.db.query("UPDATE app.b071_renewal_handoffs SET created_at=clock_timestamp()-interval '3 hours',expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1",[expired.opened.handoffId]);
 await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>expired.form));
 for(const fixture of [f,expired]) {
  assert.equal((await facts(fixture.lease)).length,0);
  assert.equal((await h.db.query('SELECT count(*)::int n FROM leases WHERE previous_lease_id=$1',[fixture.lease])).rows[0].n,0);
  assert.equal((await h.db.query('SELECT consumed_at FROM app.b071_renewal_handoffs WHERE id=$1',[fixture.opened.handoffId])).rows[0].consumed_at,null);
 }
});
test('MGT-130 AC6 forged client terms are ignored; consumed ids permit exact replay only',async()=>{
 const f=await prepare();f.form.set('rent','999999');f.form.set('roomId',randomUUID());f.form.set('tenantMode',randomUUID());f.form.set('startDate','forged');f.form.set('months','forged');f.form.set('dueDay','99');f.form.set('depositMonths','999');
 const saved=await createRenewalLeaseFromForm(h.session(),()=>f.form);
 const row=(await h.db.query('SELECT rent_amount_minor,start_date::text,due_day,deposit_months FROM leases WHERE id=$1',[saved.leaseId])).rows[0];
 assert.equal(Number(row.rent_amount_minor),Number(f.inputs.rent)*100);assert.equal(row.start_date,f.inputs.startDate);assert.equal(row.due_day,Number(f.inputs.dueDay));assert.equal(Number(row.deposit_months),Number(f.inputs.depositMonths));
 const handoff=(await h.db.query('SELECT consumed_at,new_lease_id FROM app.b071_renewal_handoffs WHERE id=$1',[f.opened.handoffId])).rows[0];
 assert.ok(handoff.consumed_at);assert.equal(handoff.new_lease_id,saved.leaseId);
 assert.equal((await createRenewalLeaseFromForm(h.session(),()=>f.form)).leaseId,saved.leaseId);
 f.form.set('firstPeriodProrate','true');await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>f.form));
 await assert.rejects(createRenewalLeaseFromForm(h.session('manager'),()=>f.form));
 assert.equal((await facts(f.lease)).length,1);
 assert.equal((await h.db.query('SELECT count(*)::int n FROM leases WHERE previous_lease_id=$1',[f.lease])).rows[0].n,1);
});
test('MGT-130 AC6 audit failure rolls back lease/parties/signatures/fact/receipt in same transaction',async()=>{
 const f=await prepare();
 await h.db.query("CREATE FUNCTION app.b071_test_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='renewal_created' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$");
 await h.db.query('CREATE TRIGGER b071_test_audit_fail BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION app.b071_test_audit_fail()');
 try {await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>f.form));}
 finally{await h.db.query('DROP TRIGGER b071_test_audit_fail ON public.audit_log');await h.db.query('DROP FUNCTION app.b071_test_audit_fail()');}
 assert.equal((await facts(f.lease)).length,0);assert.equal((await h.db.query('SELECT count(*)::int n FROM leases WHERE previous_lease_id=$1',[f.lease])).rows[0].n,0);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM app.lease_renewal_receipts WHERE lease_id=$1 AND operation='create'",[f.lease])).rows[0].n,0);
 assert.equal((await h.db.query('SELECT consumed_at FROM app.b071_renewal_handoffs WHERE id=$1',[f.opened.handoffId])).rows[0].consumed_at,null);
 assert.equal((await createRenewalLeaseFromForm(h.session(),()=>f.form)).reused,false);
});
test('MGT-130 AC8 real installed producer readiness and forged fact denial',async()=>{
 assert.deepEqual((await h.db.query('SELECT app.b089_activation() a')).rows[0].a,{ready:true,missing:[]});
 assert.equal((await h.db.query("SELECT registered_by_migration FROM app.b089_action_fact_producers WHERE kind='renewal_drafted'")).rows[0].registered_by_migration,'20261128110000_b071_renewal_s1.sql');
 const lease=await h.fixture();
 await assert.rejects(h.db.query("INSERT INTO app.lease_intent_staff_actions(org_id,lease_id,kind,source_record_id,actor_user_id) VALUES($1,$2,'renewal_drafted',$3,$4)",[ORG_ID,lease,randomUUID(),USERS.admin]),{code:'23514'});
 assert.equal((await facts(lease)).length,0);
 for(const missing of [[],['renewal_drafted'],['handover_scheduled'],['renewal_drafted','handover_scheduled']]) {
  await h.db.query('BEGIN');try {await h.db.query('DELETE FROM app.b089_action_fact_producers WHERE kind=ANY($1::text[])',[missing]);assert.equal((await h.db.query('SELECT app.b089_activation() a')).rows[0].a.ready,missing.length===0);}finally{await h.db.query('ROLLBACK');}
 }
});

test('MGT-130 AC6 simultaneous distinct create keys for one old lease produce one successor',async()=>{
 const f=await prepare(),second=await openRenewalCreate(h.session(),()=>({leaseId:f.lease,termsRevision:Number(f.view.termsRevision),fingerprint:f.view.fingerprint}));
 const secondForm=new FormData();for(const [key,value] of f.form.entries())secondForm.set(key,value);
 secondForm.set('renewalHandoffId',second.handoffId);secondForm.set('idempotencyKey',second.handoffId);
 const results=await Promise.allSettled([createRenewalLeaseFromForm(h.session(),()=>f.form),createRenewalLeaseFromForm(h.session(),()=>secondForm)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await facts(f.lease)).length,1);
});

test('MGT-130 AC6 concurrent retries of the same handoff return one lease and fact',async()=>{
 const f=await prepare();
 const results=await Promise.all([createRenewalLeaseFromForm(h.session(),()=>f.form),createRenewalLeaseFromForm(h.session(),()=>f.form)]);
 assert.equal(results[0].leaseId,results[1].leaseId);assert.equal((await facts(f.lease)).length,1);
 assert.equal((await h.db.query('SELECT count(*)::int n FROM leases WHERE previous_lease_id=$1',[f.lease])).rows[0].n,1);
});
