import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { r3moAction, uploadR3mo, type R3moCommand, type R3moDeps } from './b011-r3mo';
import { prepareRefundProofUpload, uploadRefundProofBytes, openRefundProof } from './deposit-settlement-refund-proof';
import { svc } from './db';
import { receiptAction } from './b011-receipts';
import { ORG_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
import type { Session } from './types';
// Direct gateway calls need the same org/env scope the adapter sets; without it b011_scope
// rejects first and every direct assertion would pass for the wrong reason.
const scopedSvc=<T,>(userId:string,fn:(c:Client)=>Promise<T>)=>svc(userId,async c=>{await c.query(`SELECT set_config('app.active_org_id',$1,true), set_config('app.env','live',true)`,[ORG_ID]);return fn(c);});
const directCode=(userId:string,sql:string,params:unknown[])=>scopedSvc(userId,async c=>{try{await c.query(sql,params);return 'ok';}catch(e){return (e as {code?:string}).code??'unknown';}});
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, leaseId: string;
const sessions = {} as Record<'admin'|'manager'|'accountant'|'maintenance', Session>;
// Spec-Change: PR-097(a), MGT-110-AC1..4: real receipt source (recorded below); SQL owns the open amount.
const deps: R3moDeps = { v3: async () => true };
const reason = (r: object) => 'reason' in r ? r.reason : undefined;
const run = (command: R3moCommand, role: keyof typeof sessions = 'admin') => r3moAction(sessions[role], async () => command, deps);
test.before(async () => {
 clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
 try { process.env.DEMO_MODE='true'; process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString('hex'); await resetAndSeed(); }
 finally { if(demo===undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE=demo; if(key===undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY=key; }
 leaseId = (await db.query("SELECT id FROM public.leases WHERE org_id=$1 AND status='active' ORDER BY id LIMIT 1",[ORG_ID])).rows[0].id;
 for (const role of ['admin','manager','accountant','maintenance'] as const) {
  const sessionId=randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')",[sessionId,USERS[role],randomUUID()]);
  sessions[role]={userId:USERS[role],sessionId,orgId:ORG_ID,liveOrgId:ORG_ID,kind:'staff',role,environment:'live',locale:'zh-TW',calendar:'gregorian',name:'Synthetic',email:'',leaseId:null};
 }
 await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true}'::jsonb WHERE id=$1",[ORG_ID]);
 await db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='deposit_settlement'",[ORG_ID]);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

// These are real DB gateways with an in-memory private-object seam: no external upload or send.
test('MGT-168-AC5/AC6 cancel, draft evidence release, immutable sent history, proof attach/download and staff matrix',async()=>{
 await db.query('UPDATE public.leases SET deposit_amount_minor=greatest(deposit_amount_minor,100) WHERE id=$1',[leaseId]);
 assert.equal((await receiptAction(sessions.admin,async()=>({action:'record',form:{requestId:randomUUID(),leaseId,amountMinor:'100',receivedOn:'2026-11-26'}}))).status,'saved');
 const opened=await run({action:'open',form:{leaseId,requestId:randomUUID()}});assert.ok(opened.ok&&'settlementId' in opened&&'revision' in opened&&opened.revision);
 const settlementId=opened.settlementId;let revision=opened.revision;
 const target=()=>({leaseId,settlementId,requestId:randomUUID(),expectedRevision:revision});
 assert.equal(reason(await run({action:'edit',form:{...target(),op:'cancel_correction'}})),'state');
 const added=await run({action:'edit',form:{...target(),op:'save_line',category:'Cleaning',amountMinor:'10',ownerPart:'company'}});
 assert.ok(added.ok&&'revision' in added&&added.revision);revision=added.revision;
 // Spec-Change: MGT-236-AC3, AC11: before sending, staff say who holds the deposit and what a typed deduction is for.
 const kept=await run({action:'edit',form:{...target(),op:'set_keeper',keeper:'company'}}); assert.ok(kept.ok&&'revision' in kept&&kept.revision); revision=kept.revision;
 const bytes=Buffer.from('%PDF-proof');const objects=new Map<string,Uint8Array>();
 const storage={seal:async(path:string,data:Uint8Array)=>{objects.set(path,data);},read:async(path:string)=>{const data=objects.get(path);assert.ok(data);return data;}};
 assert.ok('lineId' in added&&added.lineId);
 const originalLine=added.lineId;
 const initial=await run({action:'prepareUpload',form:{...target(),lineId:originalLine,fileName:'sent.pdf',mime:'application/pdf',size:bytes.length}});
 assert.ok('intentId' in initial&&typeof initial.intentId==='string');
 await uploadR3mo(sessions.admin,async()=>({leaseId,settlementId,lineId:originalLine,intentId:initial.intentId as string}),async()=>bytes,{...deps,...storage});
 const initialLink=await run({action:'attach',form:{...target(),lineId:originalLine,evidenceId:randomUUID(),source:{kind:'settlement_upload',completedUploadId:initial.intentId}}});
 assert.ok(initialLink.ok&&'revision' in initialLink&&initialLink.revision);revision=initialLink.revision;
 const sent=await run({action:'send',uploadsPending:false,form:{...target(),expectedReceiptSourceRevision:'1',expectedDepositMinor:'100',expectedTotalDeductionMinor:'10',expectedLineCount:1}});
 assert.ok(sent.ok&&'revision' in sent&&sent.revision);revision=sent.revision;
 const original=(await db.query('SELECT to_jsonb(v) value FROM app.deposit_settlement_versions v WHERE settlement_id=$1',[settlementId])).rows;

 // Spec-Change: 1124b #320 「Split by duty」: correction, evidence upload/attach and cancel are terms edits; the accountant is forbidden on each.
 const accountantTerms: R3moCommand[]=[{action:'edit',form:{...target(),op:'begin_correction'}},{action:'edit',form:{...target(),op:'cancel_correction'}},
  {action:'prepareUpload',form:{...target(),lineId:originalLine,fileName:'draft.pdf',mime:'application/pdf',size:bytes.length}},
  {action:'attach',form:{...target(),lineId:originalLine,evidenceId:randomUUID(),source:{kind:'settlement_upload',completedUploadId:initial.intentId as string}}}];
 for(const command of accountantTerms)
  assert.equal(reason(await run(command,'accountant')),'forbidden');
 // Spec-Change: 1124b #320 「Split by duty」: admin and manager run the correction/evidence matrix (accountant removed; refused above).
 for(const role of ['admin','manager'] as const){
  const began=await run({action:'edit',form:{...target(),op:'begin_correction'}},role);assert.ok(began.ok&&'revision' in began&&began.revision);revision=began.revision;
  const line=(await db.query('SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=2',[settlementId])).rows[0].id;
  const prep=await run({action:'prepareUpload',form:{...target(),lineId:line,fileName:'draft.pdf',mime:'application/pdf',size:bytes.length}},role);
  assert.ok('intentId' in prep&&typeof prep.intentId==='string');
  const up=await uploadR3mo(sessions[role],async()=>({leaseId,settlementId,lineId:line,intentId:prep.intentId as string}),async()=>bytes,{...deps,...storage});assert.ok('status' in up&&up.status==='uploaded');
  const attached=await run({action:'attach',form:{...target(),lineId:line,evidenceId:randomUUID(),source:{kind:'settlement_upload',completedUploadId:prep.intentId}}},role);
  assert.ok(attached.ok&&'revision' in attached&&attached.revision);revision=attached.revision;
  const cancel={action:'edit' as const,form:{...target(),op:'cancel_correction' as const}};
  assert.equal(reason(await run({...cancel,form:{...cancel.form,expectedRevision:'1'}},role)),'stale');
  assert.equal(reason(await run(cancel,'maintenance')),'forbidden');
  const cancelled=await run(cancel,role);assert.ok(cancelled.ok&&'revision' in cancelled&&'cancelled' in cancelled&&cancelled.cancelled&&cancelled.revision);revision=cancelled.revision;
  const replay=await run(cancel,role);assert.ok(replay.ok&&'replayed' in replay&&replay.replayed);
  assert.equal(reason(await run({...cancel,form:{...target(),op:'cancel_correction'}},role)),'state');
  assert.equal((await db.query('SELECT draft_version FROM app.deposit_settlement_records WHERE id=$1',[settlementId])).rows[0].draft_version,null);
  assert.equal((await db.query('SELECT count(*)::int n FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=2',[settlementId])).rows[0].n,0);
  assert.equal((await db.query('SELECT count(*)::int n FROM app.deposit_settlement_evidence WHERE settlement_id=$1 AND version_no=2',[settlementId])).rows[0].n,0);
  assert.equal((await db.query('SELECT count(*)::int n FROM app.b011_cancelled_uploads WHERE id=$1',[prep.intentId])).rows[0].n,1);
  assert.equal((await db.query("SELECT snapshot->'lines' lines FROM app.deposit_settlement_revisions WHERE settlement_id=$1 AND revision=$2 AND operation='cancel_correction'",[settlementId,revision])).rows[0].lines.length,1);
  assert.equal((await db.query("SELECT count(*)::int n FROM public.audit_log WHERE request_id=$1 AND event_type='deposit_settlement_correction_cancelled'",[cancel.form.requestId])).rows[0].n,1);
  assert.equal((await db.query('SELECT count(*)::int n FROM app.deposit_settlement_evidence WHERE settlement_id=$1 AND version_no=1',[settlementId])).rows[0].n,1);
  assert.equal((await db.query('SELECT count(*)::int n FROM app.b011_evidence_assets WHERE upload_intent_id=$1',[initial.intentId])).rows[0].n,1);
  assert.deepEqual((await db.query('SELECT to_jsonb(v) value FROM app.deposit_settlement_versions v WHERE settlement_id=$1',[settlementId])).rows,original);
  // A fresh begin/cancel iteration must work at the same next sent version, without old lines or assets resurfacing.
 }
 for(const role of ['admin','manager','accountant'] as const){
  const form={leaseId,settlementId,requestId:randomUUID(),fileName:'refund.pdf',mime:'application/pdf',size:bytes.length};
  const prep=await prepareRefundProofUpload(sessions[role],form);assert.equal(prep.status,'prepared');assert.ok('intentId' in prep&&typeof prep.intentId==='string');
  const retry=await prepareRefundProofUpload(sessions[role],form);assert.ok('replayed' in retry&&retry.replayed);
  const upload={leaseId,settlementId,intentId:prep.intentId};
  await assert.rejects(uploadRefundProofBytes(sessions[role],upload,Buffer.from('not a PDF!!!'),storage));
  assert.equal((await uploadRefundProofBytes(sessions[role],upload,bytes,storage)).status,'uploaded');
  const payment={action:'refund' as const,form:{leaseId,settlementId,requestId:randomUUID(),amountMinor:'1',paidOn:'2026-11-20',method:'bank_transfer' as const,proofIntentId:prep.intentId}};
  const paid=await run(payment,role);assert.ok(paid.ok&&'paymentId' in paid);assert.ok('revision' in paid&&paid.revision);revision=paid.revision;
  const replay=await run(payment,role);assert.ok(replay.ok&&'replayed' in replay&&replay.replayed);
  assert.equal(reason(await run({...payment,form:{...payment.form,proofIntentId:randomUUID()}},role)),'conflict');
  assert.equal((await db.query('SELECT status,payment_id FROM app.b011_refund_proofs WHERE id=$1',[prep.intentId])).rows[0].payment_id,paid.paymentId);
  for(const reader of ['admin','manager','accountant'] as const){assert.deepEqual((await openRefundProof(sessions[reader],{leaseId,settlementId,paymentId:paid.paymentId},storage))?.bytes,bytes);}
  await assert.rejects(openRefundProof(sessions.maintenance,{leaseId,settlementId,paymentId:paid.paymentId},storage));
  assert.equal(await openRefundProof(sessions.admin,{leaseId,settlementId,paymentId:randomUUID()},storage),null);
 }
 for(const bad of [{mime:'text/html',size:10},{mime:'application/pdf',size:5242881}]){
  await assert.rejects(prepareRefundProofUpload(sessions.admin,{leaseId,settlementId,requestId:randomUUID(),fileName:'x',...bad}));
  const direct=await scopedSvc(sessions.admin.userId,async c=>(await c.query(`SELECT app.b011_prepare_refund_proof($1,$1,'live',$2,$3,$4,$5,'x',$6,$7) result`,[ORG_ID,sessions.admin.sessionId,randomUUID(),leaseId,settlementId,bad.mime,bad.size])).rows[0].result);
  assert.equal(direct.status,'invalid');
 }
 for(const role of ['maintenance','tenant','owner'] as const){
  const userId=USERS[role], sessionId=randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",[sessionId,userId,randomUUID()]);
  assert.equal(await directCode(userId,`SELECT app.b011_prepare_refund_proof($1,$1,'live',$2,$3,$4,$5,'x.pdf','application/pdf',8)`,[ORG_ID,sessionId,randomUUID(),leaseId,settlementId]),'42501');
 }
 const before=(await db.query('SELECT count(*)::int n FROM public.audit_log WHERE org_id=$1',[ORG_ID])).rows[0].n;
 await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 assert.equal(reason(await run({action:'edit',form:{...target(),op:'cancel_correction'}})),'disabled');
 const disabled=await prepareRefundProofUpload(sessions.admin,{leaseId,settlementId,requestId:randomUUID(),fileName:'x.pdf',mime:'application/pdf',size:bytes.length});assert.equal(disabled.status,'disabled');
 assert.equal((await uploadRefundProofBytes(sessions.admin,{leaseId,settlementId,intentId:randomUUID()},async()=>assert.fail('OFF receives bytes'),storage)).status,'disabled');
 assert.equal(await openRefundProof(sessions.admin,{leaseId,settlementId,paymentId:randomUUID()},storage),null);
 assert.equal(await directCode(sessions.admin.userId,`SELECT app.b011_prepare_refund_proof($1,$2,'live',$3,$4,$5,$6,'x.pdf','application/pdf',8)`,[ORG_ID,randomUUID(),sessions.admin.sessionId,randomUUID(),leaseId,settlementId]),'42501');
 assert.equal((await db.query('SELECT count(*)::int n FROM public.audit_log WHERE org_id=$1',[ORG_ID])).rows[0].n,before);
});
