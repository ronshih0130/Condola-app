import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { loadR3mo, r3moAction, uploadR3mo, readR3moEvidence, sumDepositReceipts, type R3moDeps, type R3moCommand } from './b011-r3mo';
import { R3MO_COPY, r3moMessage } from './b011-r3mo-copy';
import type { Session } from './types';
const id: string = randomUUID();
const reason = (r: object) => 'reason' in r ? r.reason : undefined;
const s: Session = { userId: id, sessionId: id, orgId: id, liveOrgId: id, role: 'admin', kind: 'staff', environment: 'live', locale: 'zh-TW', calendar: 'gregorian', name: '', email: '', leaseId: null };
const deps: R3moDeps = { v3: async () => true, enabled: async () => true };
const form = { requestId: id, leaseId: id, settlementId: id, expectedRevision: '1', op: 'save_line' as const, category: 'Cleaning', amountMinor: '10' };
const saved = { ok: true as const, settlementId: id, revision: '2', replayed: false };

test('MGT-168 OFF and failed flag lookups read no input, params, bytes or gateway', async () => {
 const never = async (): Promise<never> => { throw new Error('input touched'); };
 for (const d of [{ ...deps, v3: async () => false }, { ...deps, enabled: async () => false }, { ...deps, enabled: never }]) {
  assert.equal(reason(await r3moAction(s, never, d)), 'disabled');
  assert.deepEqual(await loadR3mo(s, never, d), { state: 'off' });
  assert.deepEqual(await uploadR3mo(s, never, never, d), { ok: false, reason: 'disabled' });
  assert.deepEqual(await readR3moEvidence(s, never, d), { ok: false, reason: 'disabled' });
 }
});
test('MGT-168 P-MNT denied before input; 1124b #320: P-ACC cannot edit, pick or bind handover, P-MGR edits', async () => {
 assert.equal(reason(await r3moAction({ ...s, role: 'maintenance' }, async () => { throw Error('input read'); }, deps)), 'forbidden');
 const accountant = { ...s, role: 'accountant' as const };
 // Spec-Change: 1124b #320: P-ACC (pay.record, no leases.edit) no longer edits a settlement; P-MGR does.
 let reached = false;
 assert.equal(reason(await r3moAction(accountant, async () => ({ action: 'edit', form }), { ...deps, gateways: { edit: async () => { reached = true; return saved; } } })), 'forbidden');
 assert.equal(reached, false);
 assert.equal((await r3moAction({ ...s, role: 'manager' as const }, async () => ({ action: 'edit', form }), { ...deps, gateways: { edit: async () => saved } })).ok, true);
 for (const command of [{ action: 'picker', form }, { action: 'attach', form: { ...form, lineId: id, evidenceId: id, source: { kind: 'handover_attachment', recordId: id, versionId: id, attachmentId: id } } }] as R3moCommand[]) {
  assert.equal(reason(await r3moAction(accountant, async () => command, deps)), 'forbidden');
 }
});
test('1124b #320 Split by duty: loadR3mo exposes terms permission for admitted staff', async () => {
 const d: R3moDeps = { ...deps, receipts: async () => ({ state: 'ready', amountsMinor: ['1000'] }),
  gateways: { view: async () => ({ state: 'ready', view: { settlementId: id, revision: '1', currency: 'TWD', minorUnit: 0,
   sentVersion: 0, versions: [], draft: { versionNo: 1, snapshot: { totals: { depositMinor: '1000', totalMinor: '0' }, lines: [] } },
   position: null, refunds: [], topups: [] } }) } };
 for (const role of ['accountant', 'manager'] as const) {
  const read = await loadR3mo({ ...s, role }, async () => id, d);
  assert.equal(read.state, 'ready');
  assert.equal(read.view.canEditTerms, role === 'manager');
  assert.equal(read.view.canPickHandover, role === 'manager');
 }
});
test('1124b #320 Split by duty: loadR3mo exposes terms permission when no settlement exists', async () => {
 const d: R3moDeps = { ...deps, gateways: { view: async () => ({ state: 'none' }) } };
 for (const role of ['accountant', 'manager'] as const) {
  const read = await loadR3mo({ ...s, role }, async () => id, d);
  // Spec-Change: 1124b #320 「Split by duty」 UI follow-up
  assert.deepEqual(read, { state: 'none', canEditTerms: role === 'manager' });
 }
});
test('MGT-110 source unavailable is not zero; sums receipts exactly and ignores browser deposit', async () => {
 assert.equal(sumDepositReceipts(['90071992547409','11']), '90071992547420');
 assert.throws(() => sumDepositReceipts(['1.2']));
 // Spec-Change: PR-097(a): open derives receipts atomically in SQL, never passes a caller amount.
 await r3moAction(s, async () => ({ action:'open',form }), {...deps,gateways:{open:async(_,f)=>{assert.equal(f.depositHeldMinor,undefined);assert.equal(f.requestId,id);return saved;}}});
});
test('MGT-168-AC4 partial saves keep results and chain revisions; retries retain request ids', async () => {
 const seen: string[] = [];
 const command: R3moCommand = { action: 'saveDraft', lines: [0,1,2].map(i => ({ clientId: String(i), form: { ...form, requestId: randomUUID() } })) };
 const d: R3moDeps = { ...deps, gateways: { edit: async (_, f) => { seen.push(f.expectedRevision); return seen.length === 1 ? saved : { ok: false as const, reason: 'stale' as const, revision: '3' }; } } };
 const result = await r3moAction(s, async () => command, d);
 assert.equal(result.ok, false); assert.deepEqual(seen, ['1','2']);
 assert.ok('rows' in result && result.rows); assert.equal(result.rows[0].result.ok, true); assert.equal(result.rows[2].result.ok, false);
});
test('MGT-168-AC6 refund cap maps only approved key, preserving exact remaining units', async () => {
 const result = await r3moAction(s, async () => ({ action: 'refund', form: { ...form, paidOn: '2026-11-20', method: 'cash' } }), { ...deps, gateways: { refund: async () => ({ ok: false, reason: 'over_refund', remainingRefundMinor: '30', refundedMinor: '20', toppedUpMinor: '0' }) } });
 assert.equal(result.message?.key, 'overRefund'); assert.ok('remainingRefundMinor' in result); assert.equal(result.remainingRefundMinor, '30');
 assert.equal(R3MO_COPY.overRefund, '退回金額不能超過剩餘的 NT${c}。');
 assert.equal(r3moMessage('conflict'), undefined); assert.equal(r3moMessage('deposit_source_unavailable'), undefined);
});
test('MGT-168-AC3 pending uploads prevent send; no public deposit edit operation', async () => {
 assert.equal(reason(await r3moAction(s, async () => ({ action: 'send', form: { ...form, expectedDepositMinor: '0', expectedTotalDeductionMinor: '0', expectedLineCount: 0 }, uploadsPending: true }), deps)), 'uploads_pending');
 assert.equal(reason(await r3moAction(s, async () => ({ action: 'edit', form: { ...form, op: 'set_deposit' } } as unknown as R3moCommand), deps)), 'invalid');
});

test('MGT-168 projection separates published and draft money; no floats or read receipts', async () => {
 const { projectR3mo, parseR3moAmount } = await import('./b011-r3mo-projection');
 const line={lineId:id,category:'Repair',amountMinor:'150',note:null,evidence:[]};
 const projected=projectR3mo({settlementId:id,revision:4,currency:'TWD',minorUnit:0,sentVersion:1,
  versions:[{versionNo:1,sentAt:'2026-11-26T00:00:00Z',depositMinor:'100',totalMinor:'10',lines:[],removed:[]}],
  draft:{versionNo:2,snapshot:{totals:{depositMinor:'100',totalMinor:'150'},lines:[line]}},
  position:{versionNo:1,depositMinor:'100',totalMinor:'10',refundDueMinor:'90',topupDueMinor:'0',refundedMinor:'20',toppedUpMinor:'0',remainingRefundMinor:'70',remainingTopupMinor:'0'},refunds:[],topups:[]});
 assert.equal(projected.totals.remainingTopupMinor,'70'); assert.equal(projected.publishedPosition?.remainingRefundMinor,'70');
 assert.equal(projected.lines[0].evidenceCount,0);
 assert.deepEqual(parseR3moAmount('12.34',2),{ok:true,amountMinor:'1234'});
 assert.deepEqual(parseR3moAmount('12.3',0),{ok:false,code:'precision',message:{key:'noDecimals'}});
 assert.equal(parseR3moAmount('0',0).ok,false); assert.equal(parseR3moAmount('',0).ok,false);
});
test('MGT-168 byte receiver caps storage input and obeys LPQ-69 cancellation', async () => {
 const { receiveR3moBytes }=await import('./b011-r3mo');
 const controller=new AbortController(); controller.abort();
 await assert.rejects(receiveR3moBytes(new Request('http://localhost',{method:'POST',body:'x'}),controller.signal));
 await assert.rejects(receiveR3moBytes(new Request('http://localhost',{method:'POST',body:'x',headers:{'content-length':String(5*1024*1024+1)}}),new AbortController().signal));
 assert.equal((await receiveR3moBytes(new Request('http://localhost',{method:'POST',body:'abc'}),new AbortController().signal)).length,3);
});
test('MGT-168-AC2 invalid line fields use approved keys and never write', async () => {
 const r=await r3moAction(s,async()=>({action:'edit',form:{...form,category:' ',amountMinor:''}}),{...deps,gateways:{edit:async()=>{throw Error('must not write');}}});
 assert.equal(r.ok,false); assert.ok('fields' in r && r.fields);
 assert.equal(r.fields.category?.key,'categoryRequired'); assert.equal(r.fields.amountMinor?.key,'amountRequired');
});

test('MGT-168-AC4 empty saveDraft is invalid and writes nothing', async () => {
 let writes = 0;
 const result = await r3moAction(s, async () => ({ action: 'saveDraft', lines: [] }), {
  ...deps, transaction: async () => { writes++; throw Error('unexpected transaction'); },
  gateways: { edit: async () => { writes++; return saved; } },
 });
 assert.equal(result.ok, false);
 assert.equal(reason(result), 'invalid');
 assert.notEqual(result.message?.key, 'draftSaved');
 assert.equal(writes, 0);
});
test('MGT-168-AC3 UI upload state refuses send with uploading and zero writes', async () => {
 let writes = 0, sends = 0;
 const result = await r3moAction(s, async () => ({ action: 'send', uploadsPending: true,
  form: { ...form, expectedDepositMinor: '0', expectedTotalDeductionMinor: '0', expectedLineCount: 0 } }), {
  ...deps, transaction: async () => { writes++; throw Error('unexpected transaction'); },
  gateways: { send: async () => { sends++; return saved; } },
 });
 assert.equal(result.ok, false);
 assert.equal(reason(result), 'uploads_pending');
 assert.equal(result.message?.key, 'uploading');
 assert.equal(writes, 0); assert.equal(sends, 0);
});

// MGT-168-AC4: the adapter carries the verified gateway name through a partial draft save or a direct send.
test('MGT-168-AC4 verified stale actor survives the R3mo response mapping', async () => {
 const stale={ok:false as const,reason:'stale' as const,revision:'2',lastEditorName:'王怡君'};
 const d:R3moDeps={...deps,gateways:{edit:async()=>stale,send:async()=>stale}};
 const batch=await r3moAction(s,async()=>({action:'saveDraft',lines:[{clientId:'one',form}]}),d);
 assert.ok('rows' in batch&&batch.rows);assert.deepEqual(batch.rows[0].result,stale);
 const sent=await r3moAction(s,async()=>({action:'send',form:{...form,expectedDepositMinor:'100',expectedTotalDeductionMinor:'10',expectedLineCount:1},uploadsPending:false}),d);
 assert.deepEqual(sent,stale);
});

test('MGT-170 AC5/6 dedicated action checks full bill before reading input and requires terms permission', async () => {
 const command: R3moCommand={action:'addElectricity',form:{requestId:id,leaseId:id,settlementId:id,registrationId:id,expectedRevision:'1'}};
 const never=async():Promise<never>=>{throw Error('input read');};
 assert.equal(reason(await r3moAction(s,never,{...deps,fullBill:async()=>false},'addElectricity')),'disabled');
 assert.equal(reason(await r3moAction(s,never,{...deps,fullBill:never},'addElectricity')),'disabled');
 const d:R3moDeps={...deps,fullBill:async()=>true,gateways:{addElectricity:async(_,f)=>{assert.deepEqual(f,command.form);return saved;}}};
 assert.equal(reason(await r3moAction({...s,role:'accountant'},async()=>command,d,'addElectricity')),'forbidden');
 assert.equal(reason(await r3moAction({...s,role:'maintenance'},never,d,'addElectricity')),'forbidden');
 assert.equal((await r3moAction(s,async()=>command,d,'addElectricity')).ok,true);
});

test('MGT-170 projection requires precise money, dates, state and registration identity',async()=>{
 const {projectPostLeaseElectricity}=await import('./b011-r3mo-projection');
 const row={registrationId:id,periodStart:'2026-12-01',periodEnd:'2026-12-20',amountMinor:'861',currency:'TWD',kwh:'210',rateMinor:'4.1',shared:false,state:'unbilled'};
 assert.deepEqual(projectPostLeaseElectricity([row]),[row]);
 const shared={...row,shared:true,kwh:null,rateMinor:null};
 assert.deepEqual(projectPostLeaseElectricity([shared]),[shared]);
 for(const bad of [{amountMinor:861},{state:'unknown'},{registrationId:'bad'},{periodEnd:'bad'},{shared:'false'},{rateMinor:4.1}])
  assert.throws(()=>projectPostLeaseElectricity([{...row,...bad}]));
});

test('MGT-170 C5 body-only add is disabled with full bill OFF; ordinary removal stays available',async()=>{
 const command:R3moCommand={action:'addElectricity',form:{requestId:id,leaseId:id,settlementId:id,registrationId:id,expectedRevision:'1'}};
 const remove:R3moCommand={action:'edit',form:{...form,op:'remove_line',lineId:id}};
 const d:R3moDeps={...deps,fullBill:async()=>false,gateways:{edit:async()=>saved,addElectricity:async()=>{throw Error('unexpected add');}}};
 assert.equal(reason(await r3moAction(s,async()=>command,d)),'disabled');
 assert.equal(reason(await r3moAction(s,async()=>command,{...d,fullBill:async()=>true})),'invalid');
 assert.equal((await r3moAction({...s,role:'manager'},async()=>remove,d)).ok,true);
 for(const role of ['accountant','maintenance'] as const)assert.equal(reason(await r3moAction({...s,role},async()=>remove,d)),'forbidden');
 for(const kind of ['tenant','owner'] as const)assert.equal(reason(await r3moAction({...s,kind,role:null},async()=>command,{...d,fullBill:async()=>true},'addElectricity')),'forbidden');
});
test('MGT-170 C10 unnamed send stale maps without invented editor',async()=>{
 const stale={ok:false as const,reason:'stale' as const,revision:'2'};
 const sent=await r3moAction(s,async()=>({action:'send',form:{...form,expectedDepositMinor:'100',expectedTotalDeductionMinor:'10',expectedLineCount:1},uploadsPending:false}),{...deps,gateways:{send:async()=>stale}});
 assert.deepEqual(sent,stale);
});
