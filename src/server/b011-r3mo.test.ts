import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { depositKeeper, loadR3mo, previewSettlement, r3moAction, uploadR3mo, readR3moEvidence, sumDepositReceipts, type R3moDeps, type R3moCommand } from './b011-r3mo';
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
  // MGT-193-AC4 (harness only): an empty draft also asks whether someone is leaving.
  gateways: { leaving: async () => true, view: async () => ({ state: 'ready', view: { settlementId: id, revision: '1', currency: 'TWD', minorUnit: 0,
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
 // Spec-Change: MGT-193-AC4: an editor now gets an unsaved view (next test); the reader's answer is unchanged when someone is leaving.
 const d: R3moDeps = { ...deps, gateways: { view: async () => ({ state: 'none' }), leaving: async () => true, preview: async () => { throw Error('readers never preview'); } } };
 const read = await loadR3mo({ ...s, role: 'accountant' }, async () => id, d);
 // Spec-Change: 1124b #320 「Split by duty」 UI follow-up
 assert.deepEqual(read, { state: 'none', canEditTerms: false });
});
test('MGT-193-AC4: opening is a read; the start page follows the signs, and an empty draft counts as none', async () => {
 const line = { lineId: id, category: 'Cleaning', amountMinor: '10', note: null, evidence: [] };
 const view = (over: { lines?: unknown[]; sent?: boolean } = {}) => ({ state: 'ready' as const, view: { settlementId: id, revision: '1', currency: 'TWD', minorUnit: 0,
  sentVersion: over.sent ? 1 : 0, versions: over.sent ? [{ versionNo: 1, sentAt: '2026-12-01T00:00:00Z', depositMinor: '1000', totalMinor: '0', lines: [], removed: [] }] : [],
  draft: over.sent ? null : { versionNo: 1, snapshot: { totals: { depositMinor: '1000', totalMinor: '0' }, lines: over.lines ?? [] } }, position: null, refunds: [], topups: [] } });
 const written: string[] = [];
 const never = async (): Promise<never> => { written.push('write'); throw Error('write'); };
 const load = (role: 'manager' | 'accountant', g: NonNullable<R3moDeps['gateways']>) => loadR3mo({ ...s, role }, async () => id,
  { ...deps, receipts: async () => ({ state: 'ready', amountsMinor: ['1000'] }), gateways: { open: never, edit: never, ...g } });
 const none = async () => ({ state: 'none' as const }), preview = async () => view();
 for (const leaving of [false, true]) {
  const editor = await load('manager', { view: none, preview, leaving: async () => leaving });
  assert.equal(editor.state, 'ready');
  assert.deepEqual([editor.view.settlementId, editor.view.unsaved, editor.start], ['', true, leaving ? undefined : { canStart: true }]);
  const old = await load('manager', { view: async () => view(), preview: never, leaving: async () => leaving });
  assert.equal(old.state, 'ready'); assert.deepEqual([old.view.settlementId, old.view.unsaved, old.start], [id, undefined, leaving ? undefined : { canStart: true }]);
  assert.deepEqual(await load('accountant', { view: none, preview: never, leaving: async () => leaving }),
   { state: 'none', canEditTerms: false, ...(leaving ? {} : { start: { canStart: false } }) });
 }
 const reader = await load('accountant', { view: async () => view(), preview: never, leaving: async () => false });
 assert.ok(reader.state === 'ready'); assert.deepEqual(reader.start, { canStart: false });
 // A line or a sent version shows at once and never asks who is leaving.
 for (const started of [view({ lines: [line] }), view({ sent: true })]) {
  const read = await load('manager', { view: async () => started, preview: never, leaving: never });
  assert.equal(read.state, 'ready'); assert.equal('start' in read, false);
 }
 // A lease that can't have a settlement yet: the sentence, no button.
 assert.deepEqual(await load('manager', { view: none, preview: async () => ({ state: 'state' }), leaving: async () => false }), { state: 'none', canEditTerms: true, start: { canStart: false } });
 // Someone saved the first draft in between: theirs is shown, as saved.
 let reads = 0;
 const raced = await load('manager', { view: async () => reads++ ? view({ lines: [line] }) : { state: 'none' }, preview: async () => ({ state: 'exists' }), leaving: never });
 assert.ok(raced.state === 'ready'); assert.deepEqual([raced.view.settlementId, raced.view.unsaved], [id, undefined]);
 // A failure is never "nobody is leaving".
 assert.equal((await load('manager', { view: none, preview, leaving: async () => { throw Error('timeout'); } })).state, 'unavailable');
 assert.equal((await load('manager', { view: none, preview: async () => ({ state: 'unavailable' }), leaving: async () => false })).state, 'unavailable');
 assert.equal((await load('manager', { view: none, preview, leaving: async () => null })).state, 'invalid');
 assert.deepEqual(written, []);
});
test('MGT-193-AC4: 「記下退租通知」 is offered only with the start button, and only while the feature is on for the company', async () => {
 const view = { state: 'ready' as const, view: { settlementId: id, revision: '1', currency: 'TWD', minorUnit: 0, sentVersion: 0, versions: [],
  draft: { versionNo: 1, snapshot: { totals: { depositMinor: '1000', totalMinor: '0' }, lines: [] } }, position: null, refunds: [], topups: [] } };
 const asked: string[] = [];
 const start = async (role: 'manager' | 'accountant', on: boolean | 'fails', leaving = false) => {
  const read = await loadR3mo({ ...s, role }, async () => id, { ...deps, receipts: async () => ({ state: 'ready', amountsMinor: ['1000'] }), gateways: { view: async () => view, leaving: async () => leaving,
   notice: async x => { asked.push(x.orgId); if (on === 'fails') throw Error('timeout'); return on; } } });
  assert.ok(read.state === 'ready'); return read.start;
 };
 assert.deepEqual(await start('manager', true), { canStart: true, recordNotice: true });
 for (const off of [false, 'fails'] as const) assert.deepEqual(await start('manager', off), { canStart: true });
 assert.deepEqual(asked, [s.orgId, s.orgId, s.orgId]);
 assert.deepEqual(await start('accountant', true), { canStart: false }); assert.equal(await start('manager', true, true), undefined);
 assert.equal(asked.length, 3, 'no button, no question');
});
test('MGT-193-AC4: the preview always rolls back, whatever the gateway answers', async () => {
 for (const mode of ['ready', 'state', 'exists', 'throw'] as const) {
  const seen: string[] = [];
  const transaction = (async (_user: string, fn: (c: unknown) => Promise<unknown>) => await fn({ query: async (sql: string) => {
   seen.push(/b011_open/.test(sql) ? 'open' : /b011_view/.test(sql) ? 'view' : /SAVEPOINT/.test(sql) ? sql : '');
   if (/b011_open/.test(sql)) { if (mode === 'throw') throw Error('lost connection'); return { rows: [{ result: mode === 'ready' ? { status: 'saved', settlementId: id, revision: 1, draftVersion: 1, replayed: false } : { status: mode, settlementId: id } }] }; }
   return { rows: [{ result: null }] };
  } })) as unknown as NonNullable<R3moDeps['transaction']>;
  const result = await previewSettlement(s, id, { ...deps, transaction });
  assert.equal(result.state, mode === 'ready' ? 'none' : mode === 'throw' ? 'unavailable' : mode);
  const steps = seen.filter(Boolean);
  assert.equal(steps[0], 'SAVEPOINT r3mo_preview'); assert.equal(steps.at(-1), 'ROLLBACK TO SAVEPOINT r3mo_preview');
  assert.equal(steps.filter(x => x === 'open').length, 1);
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

test('MGT-168-AC11 the server asks as well: an agreed deposit, nothing received and no answer sends nothing', async () => {
 let sends = 0, reads = 0;
 const d = (agreedDepositMinor: string | null): R3moDeps => ({ ...deps, gateways: { send: async () => { sends++; return saved; },
  view: async () => { reads++; return { state: 'ready', view: { settlementId: id, position: null, agreedDepositMinor } }; } } });
 const send = (depositMinor: string, extra: { notReceived?: boolean } = {}): R3moCommand => ({ action: 'send', uploadsPending: false, ...extra, form: { ...form, expectedDepositMinor: depositMinor, expectedTotalDeductionMinor: '0', expectedLineCount: 0 } });
 for (const extra of [{}, { notReceived: false }, { notReceived: 'true' as unknown as boolean }]) {
  const refused = await r3moAction(s, async () => send('0', extra), d('24000'));
  assert.equal(reason(refused), 'deposit_unrecorded'); assert.equal(R3MO_COPY[refused.message!.key], '請先勾選，或先記錄收到的押金。');
 }
 assert.equal(sends, 0);
 assert.equal((await r3moAction(s, async () => send('0', { notReceived: true }), d('24000'))).ok, true);
 for (const none of ['0', null]) assert.equal((await r3moAction(s, async () => send('0'), d(none))).ok, true);
 reads = 0; assert.equal((await r3moAction(s, async () => send('100'), d('24000'))).ok, true);
 // Spec-Change: MGT-170-AC8 every sending reads the draft once, for deductions above the registered electricity.
 assert.equal(reads, 1, 'a received deposit needs no answer');
 assert.equal(sends, 4);
 const unread = await r3moAction(s, async () => send('0'), { ...deps, gateways: { send: async () => { sends++; return saved; }, view: async () => ({ state: 'unavailable' }) } });
 assert.equal(reason(unread), 'failed'); assert.equal(sends, 4, 'what cannot be checked is not sent');
});
test('MGT-168-AC12 the keeper: the newest revision of each receipt that counts, and one answer or none', () => {
 const row = (receiptId: string, revision: number, eventType: string, depositCustodian?: unknown) => ({ receiptId, revision, eventType, depositCustodian });
 assert.equal(depositKeeper([row('a', 1, 'record', 'owner')]), 'owner');
 assert.equal(depositKeeper([row('a', 1, 'record', 'company'), row('b', 1, 'record', 'company')]), 'company');
 assert.equal(depositKeeper([row('a', 1, 'record', 'owner'), row('b', 1, 'record', 'company')]), null);
 assert.equal(depositKeeper([row('a', 2, 'correct', 'company'), row('a', 1, 'record', 'owner')]), 'company');
 assert.equal(depositKeeper([row('a', 1, 'record', 'owner'), row('a', 2, 'void', 'owner'), row('b', 1, 'record', 'company')]), 'company');
 assert.equal(depositKeeper([row('a', 1, 'record', 'owner'), row('b', 1, 'record', null)]), null);
 for (const none of [undefined, [], [row('a', 1, 'record')], [row('a', 1, 'record', 'somebody')], [row('a', 1, 'record', 'owner'), row('a', 2, 'void', 'owner')]]) assert.equal(depositKeeper(none), null);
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
 const agreed=(agreedDepositMinor?:unknown)=>projectR3mo({settlementId:id,revision:1,currency:'TWD',minorUnit:0,sentVersion:0,versions:[],draft:null,position:null,refunds:[],topups:[],agreedDepositMinor}).agreedDepositMinor;
 assert.equal(agreed('24000'),'24000');assert.equal(agreed(null),undefined);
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
 const d:R3moDeps={...deps,gateways:{edit:async()=>stale,send:async()=>stale,view:async()=>({state:'ready',view:{settlementId:id,position:null}})}};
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

test('MGT-157-AC9 a bill is added by the settlement\'s editors only, and a refused sending names the lines',async()=>{
 const command:R3moCommand={action:'addBill',form:{requestId:id,leaseId:id,settlementId:id,invoiceId:id,expectedRevision:'1'}};
 const refused={ok:false as const,reason:'bills' as const,lines:[{lineId:id,problem:'changed' as const}],revision:'1'};
 const d:R3moDeps={...deps,gateways:{addBill:async(_,f)=>{assert.deepEqual(f,command.form);return saved;},send:async()=>refused,view:async()=>({state:'ready',view:{settlementId:id,position:null}})}};
 for(const role of ['accountant','maintenance'] as const)assert.equal(reason(await r3moAction({...s,role},async()=>command,d)),'forbidden');
 for(const kind of ['tenant','owner'] as const)assert.equal(reason(await r3moAction({...s,kind,role:null},async()=>command,d)),'forbidden');
 assert.equal((await r3moAction(s,async()=>command,d)).ok,true);
 assert.deepEqual(await r3moAction(s,async()=>({action:'send',form:{...form,expectedDepositMinor:'100',expectedTotalDeductionMinor:'10',expectedLineCount:1},uploadsPending:false}),d),refused);
});
test('MGT-157-AC9 projection of the unpaid bills is exact',async()=>{
 const {projectUnpaidBills}=await import('./b011-r3mo-projection');
 const row={invoiceId:id,month:'2026-10',dueOn:'2026-10-01',charge:'rent',amountMinor:'20000',owed:true,state:'added',problem:'changed'};
 const shown={invoiceId:id,month:'2026-10',charge:'rent',amountMinor:'20000',owed:true,state:'added'};
 assert.deepEqual(projectUnpaidBills([row]),[{...shown,problem:'changed'}]);assert.deepEqual(projectUnpaidBills([{...row,problem:null}]),[shown]);
 for(const bad of [{amountMinor:1},{state:'paid'},{invoiceId:'x'},{month:'2026-13'},{charge:'deposit'},{problem:'other'},{state:'open'},{owed:null}])assert.throws(()=>projectUnpaidBills([{...row,...bad}]));
 assert.throws(()=>projectUnpaidBills([row,row]));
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
 const sent=await r3moAction(s,async()=>({action:'send',form:{...form,expectedDepositMinor:'100',expectedTotalDeductionMinor:'10',expectedLineCount:1},uploadsPending:false}),{...deps,gateways:{send:async()=>stale,view:async()=>({state:'ready',view:{settlementId:id,position:null}})}});
 assert.deepEqual(sent,stale);
});

test('MGT-170-AC8 a deduction added by hand goes to the electricity writer, with its amount and the draft\'s revision',async()=>{
 const seen:unknown[]=[];
 const d:R3moDeps={...deps,gateways:{edit:async(_,f)=>{seen.push(['edit',f.expectedRevision,'registrationId' in f]);return saved;},addElectricity:async(_,f)=>{seen.push(['electricity',f.expectedRevision,f.registrationId,f.byHand]);return saved;}}};
 const line={...form,category:'電費',amountMinor:'420',note:'12/1–12/20'};
 assert.equal((await r3moAction(s,async()=>({action:'saveDraft',lines:[{clientId:'a',form},{clientId:'b',form:{...line,registrationId:id}}]}),d)).ok,true);
 assert.deepEqual(seen,[['edit','1',false],['electricity','2',id,{category:'電費',amountMinor:'420',note:'12/1–12/20'}]]);
 seen.length=0;
 assert.equal((await r3moAction(s,async()=>({action:'saveDraft',lines:[{clientId:'b',form:{...line,amountMinor:'',registrationId:id}}]}),d)).ok,false);
 assert.deepEqual(seen,[],'an empty amount is refused as for every deduction');
 assert.equal((await r3moAction({...s,role:'accountant'},async()=>({action:'saveDraft',lines:[{clientId:'b',form:{...line,registrationId:id}}]}),d)).ok,false);assert.deepEqual(seen,[]);
});
test('MGT-170-AC8 more than the registered electricity is sent only with the tick for exactly this line and amount',async()=>{
 let sends=0;
 const d=(amountMinor:string):R3moDeps=>({...deps,gateways:{send:async()=>{sends++;return saved;},view:async()=>({state:'ready',view:{settlementId:id,position:null,
  draft:{versionNo:1,snapshot:{totals:{depositMinor:'1000',totalMinor:amountMinor},lines:[{lineId:id,category:'電費',amountMinor,note:null,evidence:[],sourceElectricityRegistrationId:id}]}},
  postLeaseElectricity:[{registrationId:id,periodStart:'2026-12-01',periodEnd:'2026-12-20',amountMinor:'861',currency:'TWD',kwh:'210',rateMinor:'4.1',shared:false,state:'added',byHand:true,deductedMinor:null}]}})}});
 const send=(amountMinor:string,electricityChecked?:unknown)=>r3moAction(s,async()=>({action:'send',uploadsPending:false,electricityChecked,form:{...form,expectedDepositMinor:'1000',expectedTotalDeductionMinor:amountMinor,expectedLineCount:1}}) as R3moCommand,d(amountMinor));
 for(const none of [undefined,true,[],[null],[{lineId:id,amountMinor:'861'}],[{lineId:id}],[{lineId:'other',amountMinor:'862'}]])assert.equal(reason(await send('862',none)),'electricity_unchecked');
 assert.equal(sends,0);
 assert.equal((await send('862',[{lineId:id,amountMinor:'862'}])).ok,true);assert.equal((await send('861')).ok,true);assert.equal(sends,2);
});
