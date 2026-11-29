import test from 'node:test';
import assert from 'node:assert/strict';
import { renewalTerms, renewalEntry, effectiveOwnerIntent, renewalReady, type RenewalInputs } from './b071-renewal';
import { addCalendarMonths } from '../server/money';
const inputs: RenewalInputs = {startDate:'2026-01-31',months:'1',rent:'10000',dueDay:'5',depositMonths:'1.5'};
test('MGT-130 AC5 exact wizard tuple and calendar overflow round trip',()=>{
 const result=renewalTerms(inputs,'TWD',2)!;
 assert.equal(result.endDate,addCalendarMonths(inputs.startDate,1));assert.equal(result.endDate,'2026-03-02');
 assert.equal(result.rentMinor,'1000000');assert.equal(result.depositMinor,'1500000');
 for(const [field,value] of [['startDate',''],['startDate','2026-02-30'],['months',''],['months','0'],['months','1.5'],['rent',''],['rent','1.01'],['dueDay','32'],['depositMonths','0.25']] as const)
  assert.equal(renewalTerms({...inputs,[field]:value},'TWD',2),null,field+value);
 assert.equal(renewalTerms({...inputs,rent:'0',depositMonths:'0'},'TWD',2)?.depositMinor,'0');
 assert.equal(renewalTerms({...inputs,startDate:'2024-02-29',months:'12'},'TWD',2)?.endDate,addCalendarMonths('2024-02-29',12));
});
test('MGT-130 AC1 Taipei midnight and inclusive -1/0/60/61 day boundaries',()=>{
 const now=new Date('2026-11-27T16:00:00Z'),base={status:'active',startDate:'2026-01-01',endDate:'2026-11-28'};
 for(const [endDate,on] of [['2026-11-27',false],['2026-11-28',true],['2027-01-27',true],['2027-01-28',false]] as const) assert.equal(renewalEntry({...base,endDate},now),on);
 for(const status of ['ended','terminated','cancelled','pending_signature']) assert.equal(renewalEntry({...base,status},now),false);
 for(const key of ['linked','renewed','terminated']) assert.equal(renewalEntry({...base,[key]:true},now),false);
});
test('MGT-130 AC2 explicit owners, no owners, OFF/ambiguous and exact rational rule',()=>{
 const old={currency:'TWD',frequency:'quarterly',rentMinor:'10000'},candidate={currency:'TWD',rentMinor:'3333'};
 for(const explicit of ['renew','decline','undecided'] as const) assert.equal(effectiveOwnerIntent(explicit,{enabled:false},old,null),explicit);
 assert.equal(effectiveOwnerIntent(null,{enabled:false},old,candidate),'undecided');
 assert.equal(effectiveOwnerIntent(null,{enabled:true,revision:0},old,null),'renew');
 assert.equal(effectiveOwnerIntent(null,{enabled:true,value:'delegate_unless_lower'},old,candidate),'undecided');
 assert.equal(effectiveOwnerIntent(null,{enabled:true,value:'delegate_unless_lower'},old,{...candidate,rentMinor:'3334'}),'renew');
 assert.equal(effectiveOwnerIntent(null,{enabled:true,value:'delegate_unless_lower'},old,{...candidate,currency:'USD'}),'undecided');
 assert.equal(renewalReady('renew',[]),true);assert.equal(renewalReady('renew',['renew','undecided']),false);
 assert.equal(renewalReady('undecided',[]),false);
});

test('MGT-130 AC5 TWD deposit uses existing wizard whole-dollar rounding for odd rent and half month',()=>{
 assert.equal(renewalTerms({...inputs,rent:'101',depositMonths:'0.5'},'TWD',2)?.depositMinor,'5100');
});
