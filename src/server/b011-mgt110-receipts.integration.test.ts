import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { ORG_ID, ORG2_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone:Awaited<ReturnType<typeof cloneTestDatabase>>|undefined, db:Client, lease:string;
const sessions:Record<string,string>={};
type Answer={status:string;[k:string]:unknown};
const signatures={void:'app.b011_receipt_void(uuid,uuid,text,uuid,uuid,uuid,uuid,int,text)',write:'app.b011_receipt_write(uuid,uuid,text,uuid,uuid,uuid,uuid,int,text,text,text,uuid,boolean,bigint,bigint,bigint)',legacyWrite:'app.b011_receipt_write(uuid,uuid,text,uuid,uuid,uuid,uuid,int,text,text,text,uuid,boolean,bigint,bigint)',access:'app.b011_receipt_access(uuid,uuid,text,uuid,uuid,text,jsonb)',open:'app.b011_open(uuid,uuid,text,uuid,uuid,uuid,bigint)',send:'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,int,bigint)',edit:'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)'};
async function begin(c:Client,role='admin') {
 await c.query('BEGIN');
 await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS[role as keyof typeof USERS],ORG_ID]);
 await c.query('SET LOCAL ROLE service_role');
}
async function call(c:Client,fn:keyof typeof signatures,args:unknown[],role='admin'):Promise<Answer> {
 // Existing scenarios explicitly capture a displayed revision once per command; retries reuse it.
 if(fn==='write' && args.length===11) {
 const source=(await db.query('SELECT source_revision FROM app.deposit_receipt_state WHERE org_id=$1 AND lease_id=$2',[ORG_ID,args[1]])).rows[0];
 args.push(String(source?.source_revision??'0'));
 }
 const sig=signatures[fn],types=sig.slice(sig.indexOf('(')+1,-1).split(',');
 return (await c.query(`SELECT ${sig.split('(')[0]}(${types.map((t,i)=>`$${i+1}::${t}`).join(',')}) r`,[ORG_ID,ORG_ID,'live',sessions[role],...args])).rows[0].r;
}
async function gw(fn:keyof typeof signatures,args:unknown[],role='admin') {
 if(fn==='write' && args.length===11) {
 const source=(await db.query('SELECT source_revision FROM app.deposit_receipt_state WHERE org_id=$1 AND lease_id=$2',[ORG_ID,args[1]])).rows[0];
 args.push(String(source?.source_revision??'0'));
 }
 await begin(db,role);try {const r=await call(db,fn,args,role);await db.query('COMMIT');return r;}catch(e){await db.query('ROLLBACK');throw e;}
}
const writeArgs=(amount='10',extra:Partial<{request:string;receipt:string;revision:number;date:string;confirm:boolean;source:string;agreed:string;proof:string}>={})=>[extra.request??randomUUID(),lease,extra.receipt??null,extra.revision??null,extra.date??'2026-11-26',amount,null,extra.proof??null,extra.confirm??false,extra.source??null,extra.agreed??null];
const read=()=>gw('access',[lease,'read',{}]);
const open=()=>gw('open',[randomUUID(),lease,null]);
async function header() {return (await db.query('SELECT * FROM app.deposit_settlement_records WHERE org_id=$1 AND lease_id=$2 AND status<>\'void\'',[ORG_ID,lease])).rows[0];}
async function sendArgs() {const h=await header();return [randomUUID(),lease,h.id,h.document_revision,h.draft_deposit_minor,'0',0,h.receipt_source_revision];}
async function freshLease(status='ended') {
 const original=(await db.query("SELECT * FROM public.leases WHERE org_id=$1 AND status='active' ORDER BY id LIMIT 1",[ORG_ID])).rows[0];
 lease=randomUUID();
 await db.query(`INSERT INTO public.leases(id,org_id,property_id,unit_id,target_unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,created_by)
 VALUES($1,$2,$3,$4,$5,$6,$9::public.lease_status,'2020-01-01','2020-12-31',$7,100,100,$8)`,[lease,ORG_ID,original.property_id,original.unit_id,original.target_unit_id,original.target_room_id,original.currency,USERS.admin,status]);
}
test.before(async()=>{
 clone=await cloneTestDatabase();db=new Client({connectionString:process.env.DATABASE_URL});await db.connect();
 const demo=process.env.DEMO_MODE,key=process.env.ID_DOC_ENCRYPTION_KEY;
 try{process.env.DEMO_MODE='true';process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString('hex');await resetAndSeed();}finally{if(demo===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=demo;if(key===undefined)delete process.env.ID_DOC_ENCRYPTION_KEY;else process.env.ID_DOC_ENCRYPTION_KEY=key;}
 for(const role of ['admin','manager','accountant','maintenance','tenant','owner'] as const){sessions[role]=randomUUID();await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')",[sessions[role],USERS[role],randomUUID()]);}
 await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1",[ORG_ID]);
 await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='deposit_settlement'",[ORG_ID]);
});
test.after(async()=>{try{await db?.end();}finally{await clone?.cleanup();}});
test.beforeEach(async()=>{await freshLease();});

test('PR-097(a) MGT-110-AC1/2/3/6 empty=0, partial/multiple, correction lineage, replay and draft refresh',async()=>{
 assert.equal((await read()).amountMinor,'0');
 const opened=await open();assert.equal(opened.status,'saved');assert.equal((await header()).draft_deposit_minor,'0');
 const args=writeArgs('20'),r=await gw('write',args);assert.equal(r.status,'saved');
 assert.equal((await gw('write',args)).replayed,true);
 const mismatch=[...args];mismatch[5]='21';assert.equal((await gw('write',mismatch)).status,'conflict');
 assert.equal((await gw('write',writeArgs('30'))).status,'saved');
 assert.equal((await read()).amountMinor,'50');assert.equal((await header()).draft_deposit_minor,'50');
 const corrected=await gw('write',writeArgs('25',{receipt:r.receiptId as string,revision:1}));assert.equal(corrected.status,'saved');
 assert.equal((await read()).amountMinor,'55');assert.equal((await header()).receipt_source_revision,'3');
 assert.equal((await gw('write',writeArgs('26',{receipt:r.receiptId as string,revision:1}))).status,'stale');
 const history=(await db.query('SELECT revision_no,amount_minor,supersedes_id FROM app.deposit_receipts WHERE receipt_id=$1 ORDER BY revision_no',[r.receiptId])).rows;
 assert.deepEqual(history.map(x=>x.amount_minor),['20','25']);assert.ok(history[1].supersedes_id);
 assert.equal((await gw('open',[randomUUID(),lease,'999'])).status,'invalid');
});
test('PR-097(a) MGT-110-AC4 warn makes no writes; confirm must bind source AND agreed amount',async()=>{
 const req=randomUUID();let warning=await gw('write',writeArgs('101',{request:req}));assert.equal(warning.status,'over_receipt');
 assert.equal((await read()).sourceRevision,'0');
 assert.equal((await db.query('SELECT count(*) FROM app.b011_requests WHERE org_id=$1 AND request_id=$2',[ORG_ID,req])).rows[0].count,'0');
 await gw('write',writeArgs('1'));
 warning=await gw('write',writeArgs('101',{request:req,confirm:true,source:'0',agreed:'100'}));assert.equal(warning.status,'over_receipt');assert.equal(warning.sourceRevision,'1');
 await db.query('UPDATE public.leases SET deposit_amount_minor=90 WHERE id=$1',[lease]);
 warning=await gw('write',writeArgs('101',{request:req,confirm:true,source:'1',agreed:'100'}));assert.equal(warning.status,'over_receipt');assert.equal(warning.agreedMinor,'90');
 const args=writeArgs('101',{request:req,confirm:true,source:'1',agreed:'90'});assert.equal((await gw('write',args)).status,'saved');assert.equal((await gw('write',args)).replayed,true);
 assert.equal((await read()).amountMinor,'102');
});
test('PR-097(a) MGT-110-AC7 roles, SQL validation, cross-org and disabled',async()=>{
 for(const role of ['admin','manager','accountant'])assert.equal((await gw('write',writeArgs('1'),role)).status,'saved');
 await assert.rejects(()=>gw('write',writeArgs('1'),'maintenance'),(e:unknown)=>(e as {code:string}).code==='42501');
 for(const amount of ['0','-1','1.5','1000000000000001']) assert.equal((await gw('write',writeArgs(amount))).status,'invalid');
 for(const date of ['2023-02-29','infinity','2024-04-31'])assert.equal((await gw('write',writeArgs('1',{date}))).status,'invalid');
 const other=(await db.query('SELECT id FROM public.leases WHERE org_id=$1 LIMIT 1',[ORG2_ID])).rows[0].id;
 const args=writeArgs();args[1]=other;assert.equal((await gw('write',args)).status,'not_found');
 await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 try{assert.equal((await gw('write',writeArgs())).status,'disabled');assert.equal((await open()).status,'disabled');}finally{await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1",[ORG_ID]);}
});
test('PR-097(a) MGT-110-AC6 sent snapshot unchanged; correction opens current source; net-unchanged receipt invalidates send',async()=>{
 const r=await gw('write',writeArgs('20'));await open();const command=await sendArgs();assert.equal((await gw('send',command)).status,'saved');
 const before=(await db.query('SELECT to_jsonb(v) v FROM app.deposit_settlement_versions v WHERE lease_id=$1',[lease])).rows[0].v;
 await gw('write',writeArgs('10'));
 assert.deepEqual((await db.query('SELECT to_jsonb(v) v FROM app.deposit_settlement_versions v WHERE lease_id=$1',[lease])).rows[0].v,before);
 assert.equal((await gw('send',command)).replayed,true);
 let h=await header();assert.equal(h.draft_version,null);
 assert.equal((await gw('edit',[randomUUID(),lease,h.id,h.document_revision,'begin_correction',null,null,null,null,null,null])).status,'saved');
 h=await header();assert.equal(h.draft_deposit_minor,'30');
 const stale=await sendArgs();await gw('write',writeArgs('20',{receipt:r.receiptId as string,revision:1}));assert.equal((await gw('send',stale)).status,'stale');
});
async function waitForAdvisory(c:Client,pid:number){
 const end=Date.now()+2000;
 while(Date.now()<end){const r=await c.query("SELECT wait_event FROM pg_stat_activity WHERE pid=$1",[pid]);if(r.rows[0]?.wait_event==='advisory')return;await new Promise(r=>setTimeout(r,10));}
 assert.fail('second connection did not block on lease advisory lock');
}
test('PR-097(a) MGT-110-AC6 two connections: receipt-first makes send stale; send-first freezes pre-receipt amount',async()=>{
 for(const receiptFirst of [true,false]){
 if(!receiptFirst)await freshLease();
 await gw('write',writeArgs('10'));await open();const args=await sendArgs();
 const first=new Client({connectionString:process.env.DATABASE_URL}),second=new Client({connectionString:process.env.DATABASE_URL});await first.connect();await second.connect();
 let pending:Promise<Answer>|undefined;
 try{
 const pid=(await second.query('SELECT pg_backend_pid() pid')).rows[0].pid;
 await begin(first);await begin(second);
 assert.equal((await call(first,receiptFirst?'write':'send',receiptFirst?writeArgs('5'):args)).status,'saved');
 pending=call(second,receiptFirst?'send':'write',receiptFirst?args:writeArgs('5'));
 await waitForAdvisory(db,pid);await first.query('COMMIT');const r=await pending;await second.query('COMMIT');
 assert.equal(r.status,receiptFirst?'stale':'saved');
 const versions=(await db.query('SELECT deposit_held_minor FROM app.deposit_settlement_versions WHERE lease_id=$1',[lease])).rows;
 if(receiptFirst)assert.equal(versions.length,0);else assert.equal(versions[0].deposit_held_minor,'10');
 assert.equal((await read()).amountMinor,'15');
 }finally{await first.query('ROLLBACK');await second.query('ROLLBACK');await pending?.catch(()=>{});await first.end();await second.end();}
 }
});
test('PR-097(a) old-shape open replay accepts new callers, requires exact legacy amount, never recomputes',async()=>{
 const request=randomUUID(),answer={status:'saved',settlementId:randomUUID(),revision:1,draftVersion:1};
 await db.query("INSERT INTO app.b011_requests(org_id,request_id,op,actor_user_id,payload,answer) VALUES($1,$2,'open',$3,$4::jsonb,$5::jsonb)",[ORG_ID,request,USERS.admin,JSON.stringify({lease,deposit:'70'}),JSON.stringify(answer)]);
 assert.deepEqual(await gw('open',[request,lease,null]),{...answer,replayed:true});
 assert.equal((await gw('open',[request,lease,'70'])).replayed,true);
 assert.equal((await gw('open',[request,lease,'71'])).status,'conflict');
 await gw('write',writeArgs('5'));assert.deepEqual(await gw('open',[request,lease,null]),{...answer,replayed:true});
 assert.equal((await db.query('SELECT count(*) FROM app.deposit_settlement_records WHERE lease_id=$1',[lease])).rows[0].count,'0');
});
test('PR-097(a) MGT-110-AC2 optional proof is receipt-purpose, verified and same lease; original proof persists',async()=>{
 const prepared=await gw('access',[lease,'prepare',{requestId:randomUUID(),fileName:'proof.pdf',mime:'application/pdf',size:12}]);assert.equal(prepared.status,'prepared');
 const proof=prepared.intentId as string;
 assert.equal((await gw('write',writeArgs('1',{proof}))).status,'not_found');
 assert.equal((await gw('access',[lease,'bytes',{intentId:proof,sha256:'a'.repeat(64)}])).status,'ready');
 const r=await gw('write',writeArgs('1',{proof}));assert.equal(r.status,'saved');
 assert.equal((await gw('access',[lease,'proof',{intentId:proof}])).status,'ready');
 await gw('write',writeArgs('2',{receipt:r.receiptId as string,revision:1}));
 assert.equal((await gw('access',[lease,'proof',{intentId:proof}])).status,'ready');
 assert.equal((await gw('write',writeArgs('1',{proof:randomUUID()}))).status,'not_found');
});

test('PR-097(a) MGT-110-AC6 receipt writes never post rent, allocations, ledger or notifications',async()=>{
 const counts=async()=>(await db.query(`SELECT (SELECT count(*) FROM public.payments) payments,(SELECT count(*) FROM public.invoices) invoices,
 (SELECT count(*) FROM public.ledger_transactions) ledger,(SELECT count(*) FROM public.ledger_entries) entries,(SELECT count(*) FROM public.notifications) notifications`)).rows[0];
 const before=await counts();await gw('write',writeArgs('1'));assert.deepEqual(await counts(),before);
 const request=randomUUID();const original=await gw('open',[request,lease,null]);
 await gw('write',writeArgs('1'));
 assert.deepEqual(await gw('open',[request,lease,null]),{...original,replayed:true});
 await db.query('UPDATE public.leases SET deposit_amount_minor=99 WHERE id=$1',[lease]);assert.equal((await read()).amountMinor,'2');
});
test('PR-097(a) MGT-110-AC6/AC7 append-only history, private tables and pinned gateway privileges',async()=>{
 for(const table of ['deposit_receipts','deposit_receipt_heads','deposit_receipt_state','b011_receipt_proofs']) {
 assert.equal((await db.query('SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass',[`app.${table}`])).rows[0].relrowsecurity,true);
 for(const role of ['anon','authenticated','service_role'])assert.equal((await db.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') allowed",[role,`app.${table}`])).rows[0].allowed,false);
 }
 for(const sig of [signatures.write,signatures.void,signatures.access,signatures.send]) {
 const fn=(await db.query('SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure',[sig])).rows[0];assert.equal(fn.prosecdef,true);assert.ok(fn.proconfig.includes('search_path=pg_catalog, pg_temp'));
 for(const role of ['anon','authenticated'])assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') allowed",[role,sig])).rows[0].allowed,false);
 }
 const r=await gw('write',writeArgs('1'));
 await assert.rejects(()=>db.query('UPDATE app.deposit_receipts SET amount_minor=2 WHERE receipt_id=$1',[r.receiptId]),(e:unknown)=>(e as {code:string}).code==='23514');
 await assert.rejects(()=>db.query('DELETE FROM app.deposit_receipts WHERE receipt_id=$1',[r.receiptId]),(e:unknown)=>(e as {code:string}).code==='23514');
});
test('PR-097(a) MGT-110-AC6 audit failure rolls back receipt, head, source and draft refresh',async()=>{
 await open();const before=await header();
 await db.query(`CREATE FUNCTION public.mgt110_test_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.event_type='deposit_receipt_recorded' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF;RETURN NEW;END $$;
 CREATE TRIGGER mgt110_test_audit_failure BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.mgt110_test_audit_failure()`);
 try{await assert.rejects(()=>gw('write',writeArgs('1')),/synthetic audit failure/);assert.equal((await read()).sourceRevision,'0');assert.deepEqual(await header(),before);}
 finally{await db.query('DROP TRIGGER mgt110_test_audit_failure ON public.audit_log; DROP FUNCTION public.mgt110_test_audit_failure()');}
});

// Round 33 MGT-110-AC9/AC10. DB-only tests; no external sends.
const voidArgs=(receipt:string,revision=1,reason:unknown='重複記錄',request=randomUUID())=>[request,lease,receipt,revision,reason];
test('Round 33 MGT-110-AC10 void appends, excludes only its lineage, refreshes draft and replays once',async()=>{
 const r=await gw('write',writeArgs('20'));await gw('write',writeArgs('30'));await open();
 const before=await header();
 const old=(await db.query('SELECT to_jsonb(r) r FROM app.deposit_receipts r WHERE receipt_id=$1',[r.receiptId])).rows[0].r;
 const args=voidArgs(r.receiptId as string),v=await gw('void',args);
 assert.equal(v.status,'saved');assert.equal(v.revision,2);assert.equal(v.amountMinor,'30');
 assert.deepEqual(await gw('void',args),{...v,replayed:true});
 const changed=[...args];changed[4]='另一原因';assert.equal((await gw('void',changed)).status,'conflict');
 assert.equal((await gw('write',writeArgs('1',{request:args[0] as string}))).status,'conflict');
 assert.equal((await read()).amountMinor,'30');assert.equal((await read()).sourceRevision,'3');
 const h=await header();assert.equal(h.draft_deposit_minor,'30');assert.equal(h.receipt_source_revision,'3');assert.equal(BigInt(h.document_revision),BigInt(before.document_revision)+BigInt(1));
 const history=(await db.query('SELECT to_jsonb(r) r FROM app.deposit_receipts r WHERE receipt_id=$1 ORDER BY revision_no',[r.receiptId])).rows.map(x=>x.r);
 assert.equal(history.length,2);assert.deepEqual(history[0],old);
 assert.equal(history[1].event_type,'void');assert.equal(history[1].void_reason,'重複記錄');assert.equal(history[1].amount_minor,old.amount_minor);assert.equal(history[1].supersedes_id,old.id);
 const rows=(await read()).receipts as {eventType:string;voidReason:string|null}[];
 assert.equal(rows.filter(x=>x.eventType==='void' && x.voidReason==='重複記錄').length,1);
 assert.equal((await db.query("SELECT count(*) FROM public.audit_log WHERE request_id=$1 AND event_type='deposit_receipt_voided'",[args[0]])).rows[0].count,'1');
 assert.equal((await db.query("SELECT count(*) FROM app.deposit_settlement_revisions WHERE settlement_id=$1 AND operation='void_deposit_receipt'",[h.id])).rows[0].count,'1');
});
test('Round 33 MGT-110-AC10 reason bound, current head only, terminal void cannot be corrected',async()=>{
 const r=await gw('write',writeArgs('20')),id=r.receiptId as string;
 for(const reason of [null,'',' \t\n','字'.repeat(501)]) assert.equal((await gw('void',voidArgs(id,1,reason))).status,'invalid');
 assert.equal((await read()).sourceRevision,'1');
 assert.equal((await gw('write',writeArgs('25',{receipt:id,revision:1}))).status,'saved');
 assert.equal((await gw('void',voidArgs(id,1))).status,'stale');
 assert.equal((await gw('void',voidArgs(randomUUID()))).status,'not_found');
 assert.equal((await gw('void',voidArgs(id,2,'字'.repeat(500)))).status,'saved');
 assert.equal((await gw('void',voidArgs(id,2))).status,'stale');
 assert.equal((await gw('void',voidArgs(id,3))).status,'state');
 assert.equal((await gw('write',writeArgs('20',{receipt:id,revision:3}))).status,'state');
 assert.equal((await read()).sourceRevision,'3');assert.equal((await read()).amountMinor,'0');
});
test('Round 33 MGT-110-AC10 sent version stays byte-for-byte unchanged after void; correction uses zero',async()=>{
 const r=await gw('write',writeArgs('20'));await open();const args=await sendArgs();assert.equal((await gw('send',args)).status,'saved');
 const before=(await db.query('SELECT to_jsonb(v) v FROM app.deposit_settlement_versions v WHERE lease_id=$1',[lease])).rows;
 assert.equal((await gw('void',voidArgs(r.receiptId as string))).status,'saved');
 assert.deepEqual((await db.query('SELECT to_jsonb(v) v FROM app.deposit_settlement_versions v WHERE lease_id=$1',[lease])).rows,before);
 assert.equal((await gw('send',args)).replayed,true);
 const h=await header();assert.equal(h.draft_version,null);assert.equal(h.deposit_held_minor,'20');
 assert.equal((await gw('edit',[randomUUID(),lease,h.id,h.document_revision,'begin_correction',null,null,null,null,null,null])).status,'saved');
 assert.equal((await header()).draft_deposit_minor,'0');
});
test('Round 33 MGT-110-AC10 void role matrix, cross-org, disabled replay and scope precedence',async()=>{
 for(const role of ['admin','manager','accountant']){
 const r=await gw('write',writeArgs('1'),role);assert.equal((await gw('void',voidArgs(r.receiptId as string),role)).status,'saved');
 }
 const r=await gw('write',writeArgs('1')),args=voidArgs(r.receiptId as string);
 for(const role of ['maintenance','tenant','owner']) await assert.rejects(()=>gw('void',args,role),(e:unknown)=>(e as {code:string}).code==='42501');
 const other=(await db.query('SELECT id FROM public.leases WHERE org_id=$1 LIMIT 1',[ORG2_ID])).rows[0].id;
 const foreign=[...args];foreign[1]=other;assert.equal((await gw('void',foreign)).status,'not_found');
 assert.equal((await gw('void',args)).status,'saved');
 await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 try{
 assert.equal((await gw('void',args)).status,'disabled');
 assert.equal((await gw('void',[null,lease,null,null,null])).status,'disabled');
 await begin(db);await db.query("SELECT set_config('app.active_org_id',$1,true)",[ORG2_ID]);
 try{await assert.rejects(()=>call(db,'void',args),(e:unknown)=>(e as {code:string}).code==='42501');}finally{await db.query('ROLLBACK');}
 }finally{await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1",[ORG_ID]);}
});
test('MGT-110-AC10 clarification (hub #194): a receipt on a lease later cancelled can still be voided, never recorded or corrected',async()=>{
 await freshLease('pending_signature');
 const r=await gw('write',writeArgs('30')),id=r.receiptId as string; assert.equal(r.status,'saved');
 await db.query("UPDATE public.leases SET status='cancelled' WHERE id=$1",[lease]);
 assert.equal((await gw('write',writeArgs('5'))).status,'state');
 assert.equal((await gw('write',writeArgs('31',{receipt:id,revision:1}))).status,'state');
 assert.equal((await gw('void',voidArgs(id,1))).status,'saved');
 assert.equal((await read()).amountMinor,'0');
});
test('Round 33 MGT-110-AC9 allowed/rejected lease states and required/invalid/unbounded dates',async()=>{
 for(const status of ['pending_signature','active','ended','terminated','draft','cancelled']){
 // Insert a fresh fixture in its target state, avoiding lifecycle transition triggers.
 await freshLease(status);
 const allowed=!['draft','cancelled'].includes(status);
 assert.equal((await gw('write',writeArgs('1',{date:'0001-01-01'}))).status,allowed?'saved':'state',status);
 assert.equal((await gw('write',writeArgs('1',{date:'9999-12-31'}))).status,allowed?'saved':'state',status);
 if(status==='pending_signature' || status==='active') await db.query("UPDATE public.leases SET status='ended' WHERE id=$1",[lease]);
 }
 await freshLease();
 for(const date of ['', ' \t', null]){
 const args=writeArgs();args[4]=date;
 assert.deepEqual(await gw('write',args),{status:'invalid',field:'receivedOn',key:'dateRequired'});
 }
 for(const date of ['0000-01-01','2023-02-29','2024-04-31','infinity','2024-1-01','2024-02-29T00:00:00Z'])assert.deepEqual(await gw('write',writeArgs('1',{date})),{status:'invalid',field:'receivedOn',key:'dateInvalid'});
 assert.equal((await gw('write',writeArgs('1',{date:'2000-02-29'}))).status,'saved');
});
test('Round 33 MGT-110-AC10 two connections: void-first stales send; send-first preserves pre-void snapshot',async()=>{
 for(const voidFirst of [true,false]){
 if(!voidFirst)await freshLease();
 const receipt=await gw('write',writeArgs('10'));await open();const send=await sendArgs(),cancel=voidArgs(receipt.receiptId as string);
 const first=new Client({connectionString:process.env.DATABASE_URL}),second=new Client({connectionString:process.env.DATABASE_URL});await first.connect();await second.connect();
 let pending:Promise<Answer>|undefined;
 try{
 const pid=(await second.query('SELECT pg_backend_pid() pid')).rows[0].pid;
 await begin(first);await begin(second);
 assert.equal((await call(first,voidFirst?'void':'send',voidFirst?cancel:send)).status,'saved');
 pending=call(second,voidFirst?'send':'void',voidFirst?send:cancel);
 // Attach rejection handling while observing the blocked connection.
 void pending.catch(()=>{});
 await waitForAdvisory(db,pid);await first.query('COMMIT');const r=await pending;await second.query('COMMIT');
 assert.equal(r.status,voidFirst?'stale':'saved');
 const versions=(await db.query('SELECT deposit_held_minor FROM app.deposit_settlement_versions WHERE lease_id=$1',[lease])).rows;
 if(voidFirst){assert.equal(versions.length,0);assert.equal((await header()).draft_deposit_minor,'0');}
 else assert.equal(versions[0].deposit_held_minor,'10');
 assert.equal((await read()).amountMinor,'0');
 }finally{await first.query('ROLLBACK');await pending?.catch(()=>{});await second.query('ROLLBACK');await first.end();await second.end();}
 }
});

test('Round 33 MGT-110-AC10 void audit failure rolls back event, head, source, draft and replay',async()=>{
 const r=await gw('write',writeArgs('10'));await open();const before=await header(),args=voidArgs(r.receiptId as string);
 const receipts=await read();
 await db.query(`CREATE FUNCTION public.mgt110_void_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.event_type='deposit_receipt_voided' THEN RAISE EXCEPTION 'synthetic void audit failure'; END IF;RETURN NEW;END $$;
 CREATE TRIGGER mgt110_void_audit_failure BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.mgt110_void_audit_failure()`);
 try{
 await assert.rejects(()=>gw('void',args),/synthetic void audit failure/);
 assert.deepEqual(await read(),receipts);assert.deepEqual(await header(),before);
 assert.equal((await db.query('SELECT count(*) FROM app.b011_requests WHERE org_id=$1 AND request_id=$2',[ORG_ID,args[0]])).rows[0].count,'0');
 }finally{await db.query('DROP TRIGGER mgt110_void_audit_failure ON public.audit_log; DROP FUNCTION public.mgt110_void_audit_failure()');}
 assert.equal((await gw('void',args)).status,'saved');
});

test('MGT-110-AC11 two writers displayed N: blocked second returns stale with zero mutations',async()=>{
 await open();
 const n=(await read()).sourceRevision;
 const firstArgs=[...writeArgs('10'),n],secondArgs=[...writeArgs('15'),n];
 const first=new Client({connectionString:process.env.DATABASE_URL}),second=new Client({connectionString:process.env.DATABASE_URL});
 await first.connect();await second.connect();let pending:Promise<Answer>|undefined;
 const snapshot=async()=> (await db.query(`SELECT
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM app.deposit_receipts r WHERE lease_id=$1) receipts,
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY receipt_id) FROM app.deposit_receipt_heads r WHERE lease_id=$1) heads,
 (SELECT jsonb_agg(to_jsonb(r)) FROM app.deposit_receipt_state r WHERE lease_id=$1) source,
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM app.deposit_settlement_records r WHERE lease_id=$1) settlement,
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY revision) FROM app.deposit_settlement_revisions r WHERE lease_id=$1) revisions,
 (SELECT count(*) FROM public.audit_log WHERE org_id=$2) audits,
 (SELECT count(*) FROM app.b011_requests WHERE org_id=$2) requests,
 (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM app.b011_receipt_proofs r WHERE lease_id=$1) proofs`,[lease,ORG_ID])).rows[0];
 try {
  const pid=(await second.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  await begin(first);await begin(second);
  assert.equal((await call(first,'write',firstArgs)).status,'saved');
  pending=call(second,'write',secondArgs);
  await waitForAdvisory(db,pid);await first.query('COMMIT');
  assert.deepEqual(await pending,{status:'stale'});
  const before=await snapshot();
  await second.query('COMMIT');
  assert.deepEqual(await snapshot(),before);
  assert.equal((await read()).amountMinor,'10');
  assert.equal((await gw('write',firstArgs)).replayed,true);
  assert.equal((await gw('write',[...firstArgs.slice(0,11),'99'])).status,'conflict');
 } finally {
  await first.query('ROLLBACK');await second.query('ROLLBACK');await pending?.catch(()=>{});
  await first.end();await second.end();
 }
});
test('MGT-110-AC11 legacy signature fails closed; a sent revision is checked, an absent one keeps merged #363 behaviour; scope mismatch stays 42501 while OFF',async()=>{
 assert.deepEqual(await gw('legacyWrite',writeArgs()),{status:'stale'});
 assert.equal((await read()).amountMinor,'0');
 // A displayed revision that no longer matches is stale and writes nothing (the 押金 page always sends it).
 assert.deepEqual(await gw('write',[...writeArgs(),'99']),{status:'stale'});
 assert.equal((await read()).amountMinor,'0');
 // No revision sent: server callers keep the merged behaviour (b011-r3mo integration relies on it).
 assert.equal((await gw('write',[...writeArgs(),null])).status,'saved');
 await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 try {
  for(const fn of ['write','legacyWrite'] as const) {
   await begin(db);
   try {
    await db.query("SELECT set_config('app.active_org_id',$1,true)",[ORG2_ID]);
    await assert.rejects(()=>call(db,fn,fn==='write'?[...writeArgs(),'0']:writeArgs()),(e:unknown)=>(e as {code:string}).code==='42501');
   } finally {await db.query('ROLLBACK');}
  }
 } finally {await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1",[ORG_ID]);}
});
