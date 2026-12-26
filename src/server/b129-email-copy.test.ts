import { lineRentPushStatus } from './line/rent-pushes';
import { Client as PgClient } from 'pg';
import { createHash } from "node:crypto";
import frozenEvents from "./b129-legacy-events.json";
import { renderNotificationMessage, type NotificationMessageInput } from "./notification-event-producers";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { accountMail, accountMailV3, eventMail, eventSentence, invitationMail, formatResendValidity } from './b129-email-copy';
import { accountBrandV3 } from './b129-account-brand';
import { prepareInvitationMail } from './b129-invitation-mail';
import { MAIL_FOOTER } from './mail-copy';
import { eventCopy, accountCopy } from '../i18n/lanes/brand-v3-email';
import frozen from './b129-legacy-email.json';

const now = new Date('2026-11-26T12:00:00Z');
const url = 'https://example.invalid/accept/synthetic';
const base = { company: '測試公司', property: '測試物件', inviter: '邀請人', role: '經理', expires_at: '2026-11-29T12:00:00Z' };
// Spec-Change: r16 tone (Ron 11/23; CoS 12/09): the frozen v2 fixture now carries 你 instead of 您.
test('PLT-57-AC6 v2 signup and reset are byte-identical to origin/main frozen output', () => {
 for (const kind of ['signup','reset'] as const) assert.deepEqual(accountMail(kind, frozen.url, false), frozen[kind]);
});
test('PLT-57-AC1/6 exact Q6 account copy, full links and unchanged footer', () => {
 for (const kind of ['signup','reset','email_change'] as const) {
  const mail = accountMailV3(kind, url)!;
  assert.equal(mail.subject, accountCopy[kind].subject);
  assert.equal(mail.text, `${accountCopy[kind].body}\n\n[${accountCopy[kind].cta}](${url})\n\n${MAIL_FOOTER}`);
  assert.doesNotMatch(mail.text, /您/); assert.match(mail.html, /href="https:\/\/example.invalid\/accept\/synthetic"/);
 }
 assert.doesNotMatch(accountMailV3('email_change',url)!.text, /分鐘|天內|有效|效期/);
 for (const bad of ['/reset','javascript:alert(1)','https://user:pass@example.invalid/reset','https://example.invalid/'])
  assert.equal(accountMailV3('reset',bad),null);
});
for (const kind of ['tenant','owner','staff'] as const) test(`PLT-57-AC5 ${kind}: Q5, real row expiry, resend and v2 unchanged`, () => {
 assert.equal(invitationMail({...base,kind},url,false,now),null);
 const mail = invitationMail({...base,kind},url,true,now)!;
 assert.ok(mail.text.includes('此邀請連結 7 天內有效。'));
 assert.ok(mail.text.includes(`[接受邀請](${url})`));
 assert.ok(mail.text.includes('如你並不認識測試公司，請忽略此信。'));
 assert.ok(mail.text.endsWith(MAIL_FOOTER)); assert.doesNotMatch(mail.text,/您/);
 if(kind !== 'staff') assert.ok(mail.text.includes('此信由租多啦代測試公司寄出。'));
 else assert.ok(mail.text.includes('邀請人邀請你以「經理」身分加入測試公司的租多啦。'));
 const resent=invitationMail({...base,kind},url,true,new Date('2026-11-28T00:00:00Z'),'resend')!;
 assert.ok(resent.text.includes('此邀請連結有效到 11/29 20:00。'));
 assert.equal(invitationMail({...base,kind,signing_version_id:'synthetic'},url,true,now),null);
 for(const expiry of ['invalid','2026-11-26T12:00:00Z','2026-11-25T12:00:00Z'])
  assert.equal(invitationMail({...base,kind,expires_at:expiry},url,true,now),null);
});
const vars = { company:'測試公司',month:'11',amount_minor:'123400',date:'2026-11-26',time:'12:00',item:'冷氣',repair_category:'冷氣',phase:'move_in',property:'測試物件',expiry:'2026-12-31',source:'電話',case:'冷氣維修',tenant:'租客甲',vendor:'廠商甲',owner:'屋主甲',decision:'approved' };
test('PLT-57-AC2/4 all Q4 titles/sentences shared by LINE and Email; AC1 closings', () => {
 for(const kind of Object.keys(eventCopy)) for(const persona of ['tenant','owner','vendor','staff'] as const) {
  const sentence=eventSentence(kind,'zh-TW',vars)!; assert.ok(sentence,kind);
  const mail=eventMail({kind,locale:'zh-TW',vars,company:vars.company,name:'收件人',persona,url})!;
  assert.equal(mail.subject,`租多啦｜${sentence.title}`);
  assert.ok(mail.text.startsWith(`收件人你好：\n\n${sentence.text}\n\n[開啟租多啦](${url})`));
  assert.ok(mail.text.includes(persona==='staff'?'此信依你的通知設定寄出':'此信由租多啦代測試公司寄出'));
  assert.ok(mail.text.endsWith(MAIL_FOOTER)); assert.doesNotMatch(mail.text,/您|\{\w+\}/);
 }
 for(const kind of ['handover_confirmed_on_behalf','owner_agreement_recorded','vendor_acceptance_recorded'])
  assert.match(eventSentence(kind,'zh-TW',vars)!.text,/如非本人.*可在租多啦告知。/);
 assert.equal(eventSentence('repair_decision_recorded','zh-TW',{...vars,decision:'more_information'})!.text,'屋主甲要求補充「冷氣」的估價資料。');
 assert.equal(eventSentence('repair_decision_recorded','zh-TW',{...vars,decision:'rejected'})!.text,'屋主甲已拒絕「冷氣」的估價。');
 assert.equal(eventSentence('payment_confirmed','zh-TW',vars)!.text,'測試公司已確認你 11 月的繳款 NT$1,234。');
 // Without one bill month the payment results name none, in LINE and Email alike.
 for(const month of [undefined,'','0','13']) for(const [kind,text] of [['payment_confirmed','測試公司已確認你的繳款 NT$1,234。'],['payment_rejected','測試公司未能確認你的繳款回報，請查看原因。']]) {
  assert.equal(eventSentence(kind,'zh-TW',{...vars,month})!.text,text);
  const { month: _, ...rest } = vars; void _;
  assert.ok(eventMail({kind,locale:'zh-TW',vars:month===undefined?rest:{...vars,month},company:vars.company,name:'收件人',persona:'tenant',url})!.text.includes(text));
 }
 // Spec-Change: Ron 2026-12-23 decided one sentence for everybody who is told of a confirmed visit time.
 for(const kind of ['visit_agreed','visit_agreed_in_slots','vendor_time_confirmed']) assert.equal(eventSentence(kind,'zh-TW',vars)!.text,'測試物件的到場時間 11/26 12:00 已確認。');
});
test('PLT-57 missing data/unapproved locale cannot fabricate outbound; HTML escapes names', () => {
 // Spec-Change: hub #509 adds EN LINE sentences for three repair kinds; the tenant's two agreed-time kinds use the vendor's.
 for(const kind of Object.keys(eventCopy).filter(kind => !['visit_proposed','visit_agreed','visit_agreed_in_slots','dispatch_assigned','vendor_time_confirmed'].includes(kind))) assert.equal(eventSentence(kind,'en',vars),null);
 assert.equal(eventSentence('tenant_joined','zh-TW',{tenant:'甲'}),null);
 assert.equal(eventSentence('payment_confirmed','zh-TW',{...vars,amount_minor:'NaN'}),null);
 assert.equal(eventSentence('handover_published','zh-TW',{...vars,phase:'other'}),null);
 const input={kind:'payment_confirmed',locale:'zh-TW',vars,company:vars.company,name:'<img src=x>',persona:'tenant' as const,url};
 assert.ok(eventMail(input)!.html.includes('&lt;img src=x&gt;'));
 assert.equal(eventMail({...input,name:''}),null);
 assert.equal(eventMail({...input,name:'header\ninjection'}),null);
});
test('PLT-57 account brand from persisted organizations; missing, mixed, failed reads', async () => {
 assert.equal(await accountBrandV3('u',async()=>[],async()=>true),false);
 assert.equal(await accountBrandV3('u',async()=>['a','b'],async()=>true),true);
 assert.equal(await accountBrandV3('u',async()=>['a','b'],async id=>id==='a'),false);
 await assert.rejects(accountBrandV3('u',async()=>['a'],async()=>{throw Error('classified');}));
});
test('PLT-57 account brand passes exactly one argument per organization', async () => {
 const calls: string[][] = [];
 assert.equal(await accountBrandV3('u',async()=>['a','b'],async (...args: string[])=>{
  calls.push(args);
  return true;
 }),true);
 assert.deepEqual(calls,[['a'],['b']]);
});
test('PLT-57 account brand uses the actual default reader without overriding its dependencies', async t => {
 t.mock.method(PgClient.prototype,'connect',async()=>{});
 t.mock.method(PgClient.prototype,'end',async()=>{});
 const calls: unknown[] = [];
 t.mock.method(PgClient.prototype,'query',async(sql:string,args:unknown[])=>{
  assert.match(sql,/feature_flags/);
  calls.push(args[0]);
  return {rows:[{v2:true,v3:args[0]!=='mixed'}]};
 });
 assert.equal(await accountBrandV3('u',async()=>['a','b']),true);
 assert.deepEqual(calls.slice().sort(),['a','b']);
 const firstCallCount = calls.length;
 assert.equal(await accountBrandV3('u',async()=>['a','mixed']),false);
 assert.deepEqual(calls.slice(firstCallCount).sort(),['a','mixed']);
});
test('PLT-57-AC5 reader uses real invitation row expiry and suppression, zero transport', async () => {
 const calls:string[]=[];
 let suppressed=false;
 const client={query:async(sql:string,args:unknown[])=>{
  calls.push(sql); assert.equal(args[0],'org');
  return {rows:sql.includes("feature_flags")?[{v2:true,v3:true,org_timezone:'America/Los_Angeles'}]:[{...base,kind:'tenant',locale:'zh-TW',email:'synthetic@example.invalid',token:'synthetic',status:'pending',suppressed}]};
 }} as unknown as Client;
 const input={orgId:'org',sourceKind:'invitation',sourceId:'invite',origin:'https://app.condola.app',now,envV2:false};
 const ready=await prepareInvitationMail(client,input);assert.equal(ready.state,'ready');
 if(ready.state==='ready')assert.ok(ready.message.text.includes('7 天內有效'));
 const resent=await prepareInvitationMail(client,{...input,mode:'resend'});
 assert.equal(resent.state,'ready');
 if(resent.state==='ready')assert.ok(resent.message.text.includes('此邀請連結有效到 11/29 04:00。'));
 suppressed=true;assert.equal((await prepareInvitationMail(client,input)).state,'suppressed');
 assert.ok(calls.some(sql=>sql.includes('app.b129_invitation_labels')));
 const sql=readFileSync('supabase/migrations/20261126160000_b129_email_copy_context.sql','utf8');
 assert.ok(sql.includes('i.expires_at')&&sql.includes('b001s3a_generic_invite_suppressed'));
});
test('PLT-57 local OTP config and hosted handoff preserve no-validity email-change', () => {
 assert.match(readFileSync('supabase/config.toml','utf8'),/otp_expiry = 3600/);
 assert.doesNotMatch(accountCopy.email_change.body,/分鐘|天內|有效/);
});

test('PLT-57 rendered values cannot add a second HTML link', () => {
 assert.equal(invitationMail({...base,kind:'tenant',company:'[click](https://evil.invalid/path)'},url,true,now),null);
 assert.equal(accountMailV3('signup','https://example.invalid/a(b)'),null);
});
test('PLT-57 SQL context grants are pinned and org-scoped; no event or flag mutations', () => {
 const sql=readFileSync('supabase/migrations/20261126160000_b129_email_copy_context.sql','utf8');
 assert.equal((sql.match(/SECURITY DEFINER SET search_path=pg_catalog,public,app/g)??[]).length,3);
 assert.match(sql,/FROM PUBLIC,anon,authenticated,service_role/);
 assert.match(sql,/app\.b120_authorized\(p_org,r.id,p_env_v2\)/);
 assert.match(sql,/d.org_id=p_org AND d.claim_id=p_claim/);
 assert.match(sql,/cr.org_id=payment.org_id AND cr.payment_id=payment.id/);
 assert.match(sql,/app.active_org_id/);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE|DELETE FROM|ALTER TABLE)\b/);
});

test('PLT-57 v2 B028 invite/event messages match origin/main bytes in both locales',()=>{
 for(const fixture of frozenEvents) assert.deepEqual(renderNotificationMessage(fixture.input as NotificationMessageInput),fixture.output);
});

test('PLT-57 missing B028 event retains legacy adapter path',async()=>{
 const state: {row?: Record<string,unknown>} = {};
 const client={query:async(sql:string)=>({rows:sql.includes('feature_flags')?[{v2:true,v3:true}]:state.row?[state.row]:[]})} as unknown as Client;
 const input={orgId:'org',sourceKind:'b028_event',sourceId:'event',origin:'https://app.condola.app',now,envV2:false};
 assert.equal((await prepareInvitationMail(client,input)).state,'legacy');
 state.row={kind:'other'};assert.equal((await prepareInvitationMail(client,input)).state,'other');
});

test('PLT-57 hosted upload variants keep legacy bytes and preserve the signup token-hash landing',()=>{
 const hashes = {"supabase/templates/confirmation.html": "87ad3d84c59d0e2b0a9999a0bbebff4e5beec500d956b6db0c6b8d907e22bf59", "supabase/templates/confirmation.patch.json": "02469cfa18f74a68d21b7c0033de2a27adf7148b3f56555af700dc3cc2f1858b"};
 for(const [file,sha] of Object.entries(hashes))assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),sha);
 const html=readFileSync('supabase/templates/confirmation.v3.html','utf8').trimEnd();
 const patch=JSON.parse(readFileSync('supabase/templates/confirmation.v3.patch.json','utf8'));
 assert.equal(patch.mailer_templates_confirmation_content,html);
 assert.equal(patch.mailer_subjects_confirmation,'租多啦｜請確認你的電子郵件');
 assert.ok(html.includes('請於 60 分鐘內點選下方按鈕，確認你的電子郵件並完成註冊。'));
 assert.ok(html.includes('{{ .SiteURL }}/signup/confirm?token_hash={{ .TokenHash }}&type=signup'));
 assert.ok(html.includes(MAIL_FOOTER));assert.doesNotMatch(html,/您/);
});

// Spec-Change: Ron R26 fix-round-1 answers, PLT-55-AC6 / PLT-57-AC2/5.
test('PLT-57 fresh invitation keeps seven days despite dispatch delay', () => {
 const mail=invitationMail({...base,kind:'tenant'},url,true,now)!;
 assert.match(mail.text,/此邀請連結 7 天內有效。/);
});
test('PLT-57 staff invitation cannot enter mail preparation', async () => {
 const client={query:async(sql:string)=>({rows:sql.includes('feature_flags')?[{v2:true,v3:true}]:[
  {...base,kind:'staff',role:'manager',email:'synthetic@example.invalid',status:'pending',suppressed:false}
 ]})} as unknown as Client;
 const result=await prepareInvitationMail(client,{orgId:'org',sourceKind:'invitation',sourceId:'invite',origin:'https://app.condola.app',now,envV2:false, ...{issuedTeamToken:'synthetic'}});
 assert.equal(result.state,'unavailable');
});
// Spec-Change: .b129-ref/BCD-DESIGN.md Fix round 3 (Ron option a).
test('PLT-55-AC6 fallback label requires an event Email queue AND a real org/environment lane', async t => {
 const env = {};
 const enabledLane = { realEmailLaneEnabled: (org: string, actualEnv: Record<string, string | undefined>) => {
  assert.equal(org, 'org'); assert.equal(actualEnv, env); return true;
 } };
 let queued=false;
 let lineRows: {channel:string;status:string;error:string}[]=[{channel:'line',status:'skipped',error:'line_unavailable'}];
 t.mock.method(PgClient.prototype,'connect',async()=>{});
 t.mock.method(PgClient.prototype,'end',async()=>{});
 t.mock.method(PgClient.prototype,'query',async(sql:string)=>({rows:
  sql.includes('b120_brand')?[{v3:true}]:
  sql.includes('b129_fallback_email_queued')?[{queued}]:
  sql.includes('FROM public.deliveries')?lineRows:
  sql.includes('FROM public.notifications')?[{status:'pending'}]:[]}));
 assert.equal((await lineRentPushStatus('org','notification')).label,'');
 assert.equal((await lineRentPushStatus('org','notification','zh-TW',env,enabledLane)).label,'');
 queued=true;
 assert.equal((await lineRentPushStatus('org','notification')).label,'');
 assert.equal((await lineRentPushStatus('org','notification','zh-TW',env,enabledLane)).label,'改以 Email 通知');
 lineRows=[]; // B120 has a real queue without legacy deliveries bookkeeping.
 assert.equal((await lineRentPushStatus('org','notification','zh-TW',env,enabledLane)).label,'改以 Email 通知');
 queued=false;
 assert.notEqual((await lineRentPushStatus('org','notification')).label,'改以 Email 通知');
});

// Spec-Change: hub #172, PLT-57-AC5; Ron final resend copy.
test('PLT-57-AC5 final resend validity boundaries and org timezone',()=>{
 const expiry = new Date('2026-12-03T01:05:00Z');
 const day = 86_400_000;
 for (const remaining of [7*day, 8*day])
  assert.equal(formatResendValidity(remaining, expiry), '此邀請連結 7 天內有效。');
 assert.equal(formatResendValidity(7*day-3_600_000, expiry), '此邀請連結有效到 12/3 09:05。');
 assert.equal(formatResendValidity(day, new Date('2026-12-02T16:00:00Z')), '此邀請連結有效到 12/3 00:00。');
 assert.equal(formatResendValidity(day, new Date('2026-01-02T01:05:00Z')), '此邀請連結有效到 1/2 09:05。');
 assert.equal(formatResendValidity(day, expiry, 'America/Los_Angeles'), '此邀請連結有效到 12/2 17:05。');
 for (const remaining of [0, -1, NaN, Infinity]) assert.equal(formatResendValidity(remaining, expiry), null);
 for (const mode of ['fresh','resend'] as const) {
  const mail = invitationMail({...base,kind:'tenant',expires_at:expiry},url,true,new Date(expiry.getTime()-7*day),mode)!;
  assert.ok(mail.text.includes('此邀請連結 7 天內有效。'));
 }
});
for(const edge of ['en','no-token','no-email'] as const) test(`PLT-57 ${edge} retains legacy invitation preparation`,async()=>{
 const client={query:async(sql:string)=>({rows:sql.includes('feature_flags')?[{v2:true,v3:true}]:
  sql.includes('portal_invite_secrets')?(edge==='no-token'?[]:[{token:'synthetic'}]):
  [{...base,kind:'tenant',locale:edge==='en'?'en':'zh-TW',email:edge==='no-email'?null:'synthetic@example.invalid',status:'pending',suppressed:false}]})} as unknown as Client;
 assert.equal((await prepareInvitationMail(client,{orgId:'org',sourceKind:'invitation',sourceId:'invite',origin:'https://app.condola.app',now,envV2:false})).state,'legacy');
});
test('PLT-55 v2 fallback status retains origin/main label without v3 queue query',async t=>{
 t.mock.method(PgClient.prototype,'connect',async()=>{});
 t.mock.method(PgClient.prototype,'end',async()=>{});
 t.mock.method(PgClient.prototype,'query',async(sql:string)=>{
  assert.ok(!sql.includes('b129_fallback_email_queued'));
  return {rows:sql.includes('b120_brand')?[{v3:false}]:sql.includes('FROM public.deliveries')?[{channel:'line',status:'skipped',error:'line_unavailable'}]:[]};
 });
 assert.deepEqual(await lineRentPushStatus('org','notification'),{status:'email_fallback',label:'改以 Email 通知',reason:'line_unavailable'});
});

for(const edge of ['no-token','no-email','en','missing-event','signing'] as const) test(`PLT-57 delivery ${edge} preserves adapter and signing boundaries`,async t=>{
 const {createCaptureAdapter,runDeliveryAttempts}=await import('./notification-delivery');
 const completions:unknown[][]=[];
 t.mock.method(PgClient.prototype,'connect',async()=>{});
 t.mock.method(PgClient.prototype,'end',async()=>{});
 t.mock.method(PgClient.prototype,'query',async(sql:string,args:unknown[]=[])=>{
  if(sql.includes('b028_delivery_complete')) completions.push(args);
  return {rows:
   sql.includes('b028_delivery_claim')?[{attempt_id:'attempt',token:'opaque',source_kind:'b028_event',source_id:'event',recipient_key:'contact:opaque',attempt:1}]:
   sql.includes('f14_email_fallback_scope')?[{kind:'invite_issued',personas:['tenant']}]:
   sql.includes('b120_legacy_email_allowed')?[{ok:true}]:
   sql.includes('feature_flags')?[{v2:true,v3:true}]:
   sql.includes('b129_invitation_labels')?(edge==='missing-event'?[]:[{...base,kind:'tenant',locale:edge==='en'?'en':'zh-TW',email:edge==='no-email'?null:'synthetic@example.invalid',status:'pending',suppressed:edge==='signing'}]):
   sql.includes('portal_invite_secrets')?(edge==='no-token'?[]:[{token:'synthetic'}]):
   sql.includes('b001s3a_generic_invite_suppressed')?[{suppressed:edge==='signing'}]:[]};
 });
 const adapter=createCaptureAdapter('email');
 assert.equal(await runDeliveryAttempts('org',adapter,1,{env:{},origin:'https://app.condola.app'}),1);
 assert.equal(adapter.captures.length,edge==='signing'?0:1);
 if(edge!=='signing')assert.equal(adapter.captures[0].message,undefined);
 assert.equal(completions[0][2],edge==='signing'?'failed':'captured');
 assert.equal(completions[0][4],edge==='signing'?'signing_invitation':null);
});
test('MGT-160 / TEN-60-AC11 signing resend captures locally without a generic send',async t=>{
 const {resendPortalInvite}=await import('./portal-resend');
 const {simulatedResult}=await import('../lib/portal-resend-state');
 t.mock.method(PgClient.prototype,'connect',async()=>{});
 t.mock.method(PgClient.prototype,'end',async()=>{});
 t.mock.method(PgClient.prototype,'query',async(sql:string,args:unknown[]=[])=>({rows:
  sql.includes('b005_resend_claim')?[{claimed:true,status:'processing',deadline_at:new Date(Date.now()+2000)}]:
  sql.includes('b005_resend_settle')?[{status:args[2]}]:
  sql.includes('feature_flags')?[{v2:true,v3:true}]:
  sql.includes('b129_invitation_labels')?[{...base,kind:'tenant',locale:'zh-TW',status:'pending',suppressed:true}]:[]}));
 const session={kind:'staff',role:'admin',orgId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',userId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',environment:'live',liveOrgId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',sessionId:'session',email:'',name:'',locale:'zh-TW',calendar:'gregorian',leaseId:null} as const;
 let calls=0;
 assert.deepEqual(await resendPortalInvite(session,{sourceId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',requestId:'dddddddd-dddd-4ddd-8ddd-dddddddddddd'},{transport:async()=>{calls++;return 'captured';}}),simulatedResult('captured'));
 assert.equal(calls,0);
});

test('PLT-57 staff context localizes every persisted org_role using existing labels',()=>{
 const sql=readFileSync('supabase/migrations/20261126160000_b129_email_copy_context.sql','utf8');
 const translations=JSON.parse(readFileSync('src/i18n/zh-TW.json','utf8'));
 for(const role of ['admin','manager','accountant','maintenance'])assert.ok(sql.includes(`WHEN '${role}' THEN '${translations['i_role_'+role]}'`));
 assert.match(sql,/recipient\.org_id=i\.org_id AND recipient\.id=i\.contact_id/);
 assert.match(sql,/recipient\.locale::text AS locale/);
});

test("MGT-172 PLT-57 room delivery never falls through to the legacy adapter on flag/target refusal",async()=>{
 for(const mode of ["brand-off","flag-off","target-on","earlier-email"] as const){
  const calls:string[]=[];
  const c={query:async(sql:string,args:unknown[])=>{
   calls.push(sql);
   if(sql.includes("mgt172_room_invitation_source")){
    assert.deepEqual(args,["org","invitation","invite"]);
    return {rows:[{v2:true,v3:mode!=="brand-off",room_invitation:true}]};
   }
   if(sql.includes("b129_invitation_labels"))return {rows:[{...base,property:null,invitation_id:"invite",kind:"tenant",locale:"zh-TW",email:"synthetic@example.invalid",status:"pending",suppressed:false}]};
   if(sql.includes("AS invited_contact"))return {rows:[{invited_contact:"contact"}]}; // PLT-77-AC4
   if(sql.includes("plt77_email_taken"))return {rows:[{taken:mode==="earlier-email",unused:false}]};
   if(sql.includes("target_room_id"))return {rows:[{property:"Fixture property",enabled:mode==="target-on"}]};
   if(sql.includes("portal_invite_secrets"))return {rows:[{token:"synthetic"}]};
   assert.fail("Unexpected query");
  }} as unknown as Client;
  const result=await prepareInvitationMail(c,{orgId:"org",sourceKind:"invitation",sourceId:"invite",origin:"https://app.condola.app",now,envV2:true});
  if(mode==="target-on"){
   assert.equal(result.state,"ready");
   assert.ok(result.state==="ready"&&result.message.text.includes("Fixture property"));
  }else{
   assert.equal(result.state,"unavailable");
   assert.ok(!calls.some(sql=>sql.includes("portal_invite_secrets")));
  }
 }
});

test("MGT-174-AC2 resend control uses the room predicate, keeps the lease path, and reads no invitations when OFF",async t=>{
 const {portalResendControl}=await import("./portal-resend");
 const {roomInviteTargetSql}=await import("./portal-tenant-gate");
 const orgId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",contactId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
 const targetId="cccccccc-cccc-4ccc-8ccc-cccccccccccc",leaseId="dddddddd-dddd-4ddd-8ddd-dddddddddddd";
 const session={kind:"staff",role:"admin",orgId,userId:contactId,environment:"live",liveOrgId:orgId,sessionId:"session",email:"",name:"",locale:"en",calendar:"gregorian",leaseId:null} as const;
 const row={id:"synthetic-invite",company:"Synthetic company"};
 let enabled=true,found=true;
 const reads:{sql:string;args:unknown[]}[]=[];
 t.mock.method(PgClient.prototype,"connect",async()=>{});
 t.mock.method(PgClient.prototype,"end",async()=>{});
 t.mock.method(PgClient.prototype,"query",async(sql:string,args:unknown[]=[])=>{
  if(sql.includes("key='INVITE_RESEND_RESULTS'"))return {rows:[{value:{enabled,allowed_org_ids:[orgId]},feature_flags:{INVITE_RESEND_RESULTS:true}}]};
  if(sql.includes("FROM invitations i")){
   reads.push({sql,args});
   return {rows:found?[row]:[]};
  }
  return {rows:[]};
 });
 assert.deepEqual(await portalResendControl(session,contactId,"tenant",undefined,targetId),row);
 assert.deepEqual(reads[0].args,[orgId,contactId,targetId]);
 assert.ok(reads[0].sql.includes(roomInviteTargetSql("i")));
 assert.match(reads[0].sql,/i\.kind='tenant' AND i\.status='pending'/);
 assert.match(reads[0].sql,/coalesce\(i\.target_room_id,i\.target_unit_id\)=\$3/);
 found=false;
 assert.equal(await portalResendControl(session,contactId,"tenant",undefined,targetId),null);
 found=true;
 assert.deepEqual(await portalResendControl(session,contactId,"tenant",leaseId),row);
 assert.deepEqual(reads[2].args,[orgId,contactId,"tenant",leaseId]);
 assert.ok(reads[2].sql.includes("AND ($3='owner' OR i.lease_id=$4)"));
 assert.ok(!reads[2].sql.includes("target_room_id"));
 enabled=false;
 assert.equal(await portalResendControl(session,contactId,"tenant",undefined,targetId),null);
 assert.equal(reads.length,3);
});
