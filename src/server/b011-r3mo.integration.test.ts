import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { receiptAction } from './b011-receipts';
import { r3moAction, loadR3mo, uploadR3mo, type R3moCommand, type R3moDeps } from './b011-r3mo';
import { leasePdfSource } from './queries';
import { ORG_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
import type { Session } from './types';
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, leaseId: string;
const sessions = {} as Record<'admin'|'manager'|'accountant'|'maintenance', Session>;
// Spec-Change: PR-097(a), MGT-110-AC1..4: real receipt source; SQL owns the open amount.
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

test('MGT-107-AC2 / MGT-168-AC3 all action adapters: roles, replay/conflict, partial draft, LPQ-69, stale, refund ceiling, correction/topup', async () => {
 await db.query('UPDATE public.leases SET deposit_amount_minor=greatest(deposit_amount_minor,100) WHERE id=$1',[leaseId]);
 assert.equal((await receiptAction(sessions.admin,async()=>({action:'record',form:{requestId:randomUUID(),leaseId,amountMinor:'100',receivedOn:'2026-11-26'}}))).status,'saved');
 const open: R3moCommand={action:'open',form:{requestId:randomUUID(),leaseId}};
 assert.equal(reason(await run(open,'maintenance')),'forbidden');
 // Spec-Change: 1124b #320 「Split by duty」: open needs leases.edit; the accountant is forbidden, a manager opens and replays.
 assert.equal(reason(await run(open,'accountant')),'forbidden');
 const opened=await run(open,'manager'); assert.ok(opened.ok && 'settlementId' in opened && 'revision' in opened);
 const replay=await run(open,'manager'); assert.ok(replay.ok && 'replayed' in replay && replay.replayed);
 const settlementId=opened.settlementId;
 let revision: string=opened.revision;
 const target=()=>({requestId:randomUUID(),leaseId,settlementId,expectedRevision:revision});
 const add: R3moCommand={action:'edit',form:{...target(),op:'save_line',category:'Cleaning',amountMinor:'20',ownerPart:'company'}};
 const added=await run(add,'manager'); assert.ok(added.ok && 'lineId' in added && added.lineId); assert.ok('revision' in added); revision=added.revision;
 const lineId=added.lineId;
 const duplicate=await run(add,'manager'); assert.ok(duplicate.ok && 'replayed' in duplicate && duplicate.replayed);
 assert.ok(add.form.op === 'save_line');
 assert.equal(reason(await run({...add,form:{...add.form,category:'Changed'}},'manager')),'conflict');
 assert.equal(reason(await run({action:'edit',form:{...target(),expectedRevision:'1',op:'save_line',lineId,category:'Late',amountMinor:'2'}})),'stale');
 // MGT-168-AC4: the most recent stored revision belongs to the manager, not the caller's supplied name.
 const managerName=(await db.query('SELECT display_name FROM public.profiles WHERE id=$1',[USERS.manager])).rows[0].display_name;
 assert.ok(managerName?.trim());
 const staleEdit=()=>({action:'edit' as const,form:{...target(),expectedRevision:'1',op:'save_line' as const,lineId,category:'Late',amountMinor:'2',lastEditorName:'unverified browser'}});
 const stale=await run(staleEdit());
 assert.equal(reason(stale),'stale'); assert.ok('lastEditorName' in stale); assert.equal(stale.lastEditorName,managerName.trim());
 // Spec-Change: 1124b #320 「Split by duty」: send needs leases.edit; a manager sends (the stale editor answer is unchanged).
 const staleSend=await run({action:'send',uploadsPending:false,form:{...target(),expectedRevision:'1',expectedReceiptSourceRevision:'1',expectedDepositMinor:'100',expectedTotalDeductionMinor:'20',expectedLineCount:1}},'manager');
 assert.equal(reason(staleSend),'stale');assert.ok('lastEditorName' in staleSend);assert.equal(staleSend.lastEditorName,managerName.trim());
 const staleBatch=await run({action:'saveDraft',lines:[{clientId:'one',form:staleEdit().form}]});
 assert.ok('rows' in staleBatch&&staleBatch.rows);const staleRow=staleBatch.rows[0].result;
 assert.equal(reason(staleRow),'stale');assert.ok('lastEditorName' in staleRow);assert.equal(staleRow.lastEditorName,managerName.trim());
 // An unavailable profile or membership no longer active must not be guessed from another org or history.
 await db.query('UPDATE public.profiles SET display_name=NULL WHERE id=$1',[USERS.manager]);
 try {const missing=await run(staleEdit());assert.equal(reason(missing),'stale');assert.ok(!('lastEditorName' in missing));}
 finally {await db.query('UPDATE public.profiles SET display_name=$1 WHERE id=$2',[managerName,USERS.manager]);}
 await db.query("UPDATE public.org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2",[ORG_ID,USERS.manager]);
 try {const missing=await run(staleEdit());assert.equal(reason(missing),'stale');assert.ok(!('lastEditorName' in missing));}
 finally {await db.query("UPDATE public.org_members SET status='active' WHERE org_id=$1 AND user_id=$2",[ORG_ID,USERS.manager]);}
 const grants=(await db.query(`SELECT has_function_privilege('service_role','app.b011_stale_editor(uuid,uuid,text,uuid,uuid,uuid,bigint)','EXECUTE') AS svc,
 has_function_privilege('authenticated','app.b011_stale_editor(uuid,uuid,text,uuid,uuid,uuid,bigint)','EXECUTE') AS auth,
 has_function_privilege('anon','app.b011_stale_editor(uuid,uuid,text,uuid,uuid,uuid,bigint)','EXECUTE') AS anon,
 has_table_privilege('service_role','app.deposit_settlement_revisions','SELECT') AS direct`)).rows[0];
 assert.deepEqual(grants,{svc:true,auth:false,anon:false,direct:false});
 // R30-MO-PAGE uses the existing RLS-authorized lease metadata reader.
 const owner=(await db.query(`SELECT c.display_name FROM public.leases l JOIN public.property_owners po ON po.org_id=l.org_id AND po.property_id=l.property_id AND po.is_primary
 JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id WHERE l.org_id=$1 AND l.id=$2`,[ORG_ID,leaseId])).rows[0].display_name;
 assert.ok(owner);
 for(const role of ['admin','manager','accountant'] as const){const metadata=await leasePdfSource(sessions[role],leaseId);assert.equal(metadata?.orgId,ORG_ID);assert.equal(metadata?.ownerName,owner);}

 // Spec-Change: MGT-236-AC3, AC11: before sending, staff say who holds the deposit and what a typed deduction is for.
 const kept=await run({action:'edit',form:{...target(),op:'set_keeper',keeper:'company'}},'manager'); assert.ok(kept.ok&&'revision' in kept&&kept.revision); revision=kept.revision;
 const batch=await run({action:'saveDraft',lines:[{clientId:'one',form:{...target(),op:'save_line',lineId,category:'Cleaning',amountMinor:'20'}},{clientId:'two',form:{...target(),op:'save_line',category:'',amountMinor:'0'}}]});
 assert.ok('rows' in batch && batch.rows); assert.equal(batch.ok,false); assert.ok(batch.revision); revision=batch.revision;
 const pick={leaseId,settlementId,lineId};
 assert.equal(reason(await run({action:'picker',form:pick},'accountant')),'forbidden');
 assert.equal((await run({action:'picker',form:pick},'manager')).ok,true);
 const bytes=new Uint8Array([0x25,0x50,0x44,0x46,0x2d,0x31,0x2e,0x37,0x0a,0x25,0x25,0x45,0x4f,0x46]);
 // Spec-Change: 1124b #320 「Split by duty」: evidence upload/attach is a terms edit; the accountant is forbidden, a manager prepares, uploads and attaches.
 assert.equal(reason(await run({action:'prepareUpload',form:{...target(),lineId,fileName:'proof.pdf',mime:'application/pdf',size:bytes.length}},'accountant')),'forbidden');
 const prepared=await run({action:'prepareUpload',form:{...target(),lineId,fileName:'proof.pdf',mime:'application/pdf',size:bytes.length}},'manager');
 assert.ok('intentId' in prepared && typeof prepared.intentId==='string');
 const send=()=>({action:'send' as const,uploadsPending:false,form:{...target(),expectedReceiptSourceRevision:'1',expectedDepositMinor:'100',expectedTotalDeductionMinor:'20',expectedLineCount:1}});
 // MGT-168-AC3: only the UI's active upload state blocks send.
 assert.equal(reason(await run({...send(), uploadsPending:true})),'uploads_pending');
 // Spec-Change: 1124b #320 「Split by duty」: the manager who prepared the upload sends the bytes.
 const upload=await uploadR3mo(sessions.manager,async()=>({...pick,intentId:prepared.intentId as string}),async()=>bytes,{...deps,seal:async()=>{}});
 assert.ok('status' in upload && upload.status==='uploaded');
 // Spec-Change: 1124b #320 「Split by duty」: the accountant's attach is forbidden; the manager attaches.
 assert.equal(reason(await run({action:'attach',form:{...target(),lineId,evidenceId:randomUUID(),source:{kind:'settlement_upload',completedUploadId:prepared.intentId}}},'accountant')),'forbidden');
 const attached=await run({action:'attach',form:{...target(),lineId,evidenceId:randomUUID(),source:{kind:'settlement_upload',completedUploadId:prepared.intentId}}},'manager');
 assert.ok(attached.ok && 'revision' in attached && attached.revision); revision=attached.revision;
 // MGT-107-AC2: a second prepared-but-never-uploaded intent cannot block send.
 // Spec-Change: 1124b #320 「Split by duty」: a manager prepares the abandoned intent.
 const abandoned=await run({action:'prepareUpload',form:{...target(),lineId,fileName:'abandoned.pdf',mime:'application/pdf',size:bytes.length}},'manager');
 assert.ok('intentId' in abandoned && typeof abandoned.intentId==='string');
 assert.equal((await db.query('SELECT status FROM app.b011_settlement_upload_intents WHERE id=$1',[abandoned.intentId])).rows[0].status,'pending');
 const sendCommand=send();
 // Spec-Change: 1124b #320 「Split by duty」: the accountant's send is forbidden; a manager sends and replays.
 assert.equal(reason(await run(sendCommand,'accountant')),'forbidden');
 const sent=await run(sendCommand,'manager'); assert.ok(sent.ok && 'revision' in sent && sent.revision); revision=sent.revision;
 const sendReplay=await run(sendCommand,'manager'); assert.ok(sendReplay.ok && 'replayed' in sendReplay && sendReplay.replayed);
 const refund: R3moCommand={action:'refund',form:{requestId:randomUUID(),leaseId,settlementId,amountMinor:'81',paidOn:'2026-11-20',method:'cash'}};
 const over=await run(refund,'accountant'); assert.equal(reason(over),'over_refund'); assert.equal(over.message?.key,'overRefund');
 const valid={...refund,form:{...refund.form,amountMinor:'10'}};
 const refunded=await run(valid,'accountant'); assert.ok(refunded.ok && 'revision' in refunded && refunded.revision); revision=refunded.revision;
 const refundReplay=await run(valid,'accountant'); assert.ok(refundReplay.ok && 'replayed' in refundReplay && refundReplay.replayed);
 // Spec-Change: 1124b #320 「Split by duty」: a correction is a terms edit; the accountant is forbidden, a manager begins it.
 assert.equal(reason(await run({action:'edit',form:{...target(),op:'begin_correction'}},'accountant')),'forbidden');
 const correction=await run({action:'edit',form:{...target(),op:'begin_correction'}},'manager'); assert.ok(correction.ok && 'revision' in correction && correction.revision); revision=correction.revision;
 const read=await loadR3mo(sessions.admin,async()=>leaseId,deps); assert.equal(read.state,'ready');
 const draftLine=(await db.query('SELECT id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=2 AND removed_at IS NULL',[settlementId])).rows[0].id;
 // Spec-Change: 1124b #320 「Split by duty」: a manager removes the draft line.
 const removed=await run({action:'edit',form:{...target(),op:'remove_line',lineId:draftLine}},'manager'); assert.ok(removed.ok && 'revision' in removed && removed.revision); revision=removed.revision;
 const debt=await run({action:'edit',form:{...target(),op:'save_line',category:'Repair',amountMinor:'200',ownerPart:'company'}}); assert.ok(debt.ok && 'revision' in debt && debt.revision); revision=debt.revision;
 const corrected=await run({action:'send',uploadsPending:false,form:{...target(),expectedReceiptSourceRevision:'1',expectedDepositMinor:'100',expectedTotalDeductionMinor:'200',expectedLineCount:1}}); assert.ok(corrected.ok);
 const topup: R3moCommand={action:'topup',form:{requestId:randomUUID(),leaseId,settlementId,amountMinor:'20',receivedOn:'2026-11-20'}};
 assert.equal((await run(topup,'accountant')).ok,true); assert.equal((await run(topup,'accountant')).ok,true);
 assert.equal(reason(await run(topup,'maintenance')),'forbidden');
 const all: R3moCommand[]=[open,add,refund,topup,send(),{action:'edit',form:{...target(),op:'begin_correction'}},
  {action:'edit',form:{...target(),op:'remove_line',lineId}},
  {action:'saveDraft',lines:[{clientId:'one',form:{...target(),op:'save_line',category:'X',amountMinor:'1'}}]},
  {action:'prepareUpload',form:{...target(),lineId,fileName:'proof.pdf',mime:'application/pdf',size:bytes.length}},
  {action:'picker',form:pick},
  {action:'attach',form:{...target(),lineId,evidenceId:randomUUID(),source:{kind:'settlement_upload',completedUploadId:prepared.intentId}}}];
 for(const command of all) assert.equal(reason(await run(command,'maintenance')),'forbidden');
 await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 for(const command of all) assert.equal(reason(await run(command)),'disabled');
 assert.deepEqual(await loadR3mo(sessions.admin,async()=>{throw Error('read input');},deps),{state:'off'});
});
