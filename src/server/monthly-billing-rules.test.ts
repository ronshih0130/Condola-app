import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monthlyBounds,planMonthlyRow,formatMinor,utilityReadiness,validIsoDate, type LeaseSource, type RentSource } from './monthly-billing-rules';
const lease:LeaseSource={id:'1',property_id:'p',property_name:'P',unit_label:'U',start_date:'2020-01-01',end_date:null,terminated_on:null,moved_out_on:null,currency:'USD',rent:'10000',frequency:'monthly',due_day:31,currency_config:{minorUnit:2,displayDecimals:2}};
test('calendar and due-day boundaries',()=>{assert.deepEqual(monthlyBounds('2028-02'),{start:'2028-02-01',end:'2028-02-29'});assert.equal(planMonthlyRow(lease,[],[],'2027-02').dueDate,'2027-02-28');
 // Spec-Change: CoS 2026-12-26, payment day 29 or 30 in a shorter month is its last day, as 31.
 for(const [due_day,month,due] of [[30,'2027-02','2027-02-28'],[29,'2027-02','2027-02-28'],[30,'2028-02','2028-02-29'],[29,'2028-02','2028-02-29'],[28,'2027-02','2027-02-28'],[30,'2027-04','2027-04-30'],[31,'2027-04','2027-04-30']] as const)assert.equal(planMonthlyRow({...lease,due_day},[],[],month).dueDate,due);
 assert.equal(planMonthlyRow({...lease,due_day:0},[],[],'2027-02').dueReason,'due_day_unavailable');
 assert.throws(()=>monthlyBounds('2027-13'));});
test('historical unknown, overlap and independent full-month rent',()=>{const source:RentSource={lease_id:'1',invoice_id:'i',invoice_number:'INV-1',line_id:'l',status:'open',source:'move_in',period:null,amount:'10',currency:'USD',overlaps:false,exact:false};assert.equal(planMonthlyRow(lease,[source],[],'2027-02').reason,'historical_period_unknown');assert.equal(planMonthlyRow(lease,[{...source,period:'x',overlaps:true,exact:true}],[],'2027-02').state,'existing');assert.equal(planMonthlyRow(lease,[{...source,period:'x',overlaps:true,exact:false}],[],'2027-02').reason,'coverage_conflict');assert.equal(planMonthlyRow({...lease,start_date:'2027-02-02'},[],[],'2027-02').reason,'partial_or_moveout');assert.equal(planMonthlyRow({...lease,frequency:'yearly'},[],[],'2027-02').reason,'unsupported_frequency');assert.equal(planMonthlyRow(lease,[],[],'2027-02').rentMinor,'10000');});
test('void and written-off coverage stay uncertain, and money uses app minor units',()=>{const source:RentSource={lease_id:'1',invoice_id:'i',invoice_number:'INV-1',line_id:'l',status:'void',source:'recurring',period:'[2027-02-01,2027-03-01)',amount:'10000',currency:'USD',overlaps:true,exact:true};assert.equal(formatMinor('100000','TWD'),'1000');assert.equal(formatMinor('100000','USD'),'1000.00');assert.equal(formatMinor('900719925474099312345','USD'),'9007199254740993123.45');assert.equal(planMonthlyRow(lease,[source],[],'2027-02').reason,'coverage_conflict');assert.equal(planMonthlyRow(lease,[{...source,status:'written_off'}],[],'2027-02').reason,'coverage_conflict');assert.equal(planMonthlyRow({...lease,end_date:'2019-01-01'},[],[],'2027-02').reason,'date_conflict');});

test('finite dates and utility evidence are fail-closed',()=>{assert.equal(validIsoDate('2028-02-29'),true);for(const date of ['infinity','2028-02-30','0001-01-01 BC','0000-01-01'])assert.equal(validIsoDate(date),false);assert.equal(planMonthlyRow({...lease,end_date:'infinity'},[],[],'2028-02').reason,'invalid_date');const base={postedValid:false,linkedValid:false,linkPresent:false,pointersPresent:false,runStatus:'posted'};assert.equal(utilityReadiness(base).readiness,'unresolved');assert.equal(utilityReadiness({...base,runStatus:'draft'}).readiness,'unposted');assert.equal(utilityReadiness({...base,linkedValid:true,linkPresent:true}).readiness,'existing_posted');assert.equal(utilityReadiness({...base,postedValid:true,pointersPresent:true}).readiness,'existing_posted');assert.equal(utilityReadiness({...base,pointersPresent:true,linkedValid:true,linkPresent:true}).readiness,'unresolved');assert.equal(utilityReadiness({...base,linkPresent:true,runStatus:'draft'}).readiness,'unresolved');});
test('configured currency exponents preserve every significant fractional digit',async()=>{
 const {formatConfiguredMinor,validCurrencyConfig}=await import('./monthly-billing-rules');
 assert.equal(formatConfiguredMinor('100000',{minorUnit:2,displayDecimals:0}),'1000');
 assert.equal(formatConfiguredMinor('100001',{minorUnit:2,displayDecimals:0}),'1000.01');
 assert.equal(formatConfiguredMinor('123',{minorUnit:0,displayDecimals:0}),'123');
 assert.equal(formatConfiguredMinor('123',{minorUnit:3,displayDecimals:2}),'0.123');
 assert.equal(formatConfiguredMinor('120',{minorUnit:3,displayDecimals:2}),'0.12');
 assert.equal(formatConfiguredMinor('3',{minorUnit:0,displayDecimals:2}),'3.00');
 assert.equal(formatConfiguredMinor('900719925474099312345',{minorUnit:2,displayDecimals:2}),'9007199254740993123.45');
 assert.equal(validCurrencyConfig({minorUnit:5,displayDecimals:0}),false);
 assert.throws(()=>formatConfiguredMinor('1',{minorUnit:2.5,displayDecimals:2}));
 assert.equal(planMonthlyRow({...lease,currency_config:null},[],[],'2027-02').reason,'invalid_currency_config');
});

test('empty recorded rent service period remains unknown evidence',()=>{const empty:RentSource={lease_id:'1',invoice_id:'i',invoice_number:'I',line_id:'l',status:'open',source:'recurring',period:'empty',amount:'10',currency:'USD',overlaps:false,exact:false};const row=planMonthlyRow(lease,[empty],[],'2027-02');assert.equal(row.reason,'historical_period_unknown');assert.deepEqual(row.evidenceRefs,[{invoiceId:'i',invoiceNumber:'I',lineId:'l'}]);});
