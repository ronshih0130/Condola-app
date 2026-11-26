import { lineRentPushStatus } from './line/rent-pushes';
import { Client as PgClient } from 'pg';
import { createHash } from "node:crypto";
import frozenEvents from "./b129-legacy-events.json";
import { renderNotificationMessage, type NotificationMessageInput } from "./notification-event-producers";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { accountMail, accountMailV3, eventMail, eventSentence, invitationMail } from './b129-email-copy';
import { accountBrandV3 } from './b129-account-brand';
import { prepareInvitationMail } from './b129-invitation-mail';
import { MAIL_FOOTER } from './mail-copy';
import { eventCopy, accountCopy } from '../i18n/lanes/brand-v3-email';
import frozen from './b129-legacy-email.json';

const now = new Date('2026-11-26T12:00:00Z');
const url = 'https://example.invalid/accept/synthetic';
const base = { company: '測試公司', property: '測試物件', inviter: '邀請人', role: '經理', expires_at: '2026-11-29T12:00:00Z' };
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
 assert.ok(resent.text.includes('此邀請連結 1.5 天內有效。'));
 assert.equal(invitationMail({...base,kind,signing_version_id:'synthetic'},url,true,now),null);
 for(const expiry of ['invalid','2026-11-26T12:00:00Z','2026-11-25T12:00:00Z'])
  assert.equal(invitationMail({...base,kind,expires_at:expiry},url,true,now),null);
});
const vars = { company:'測試公司',month:'11',amount_minor:'123400',date:'2026-11-26',time:'12:00',item:'冷氣',phase:'move_in',property:'測試物件',expiry:'2026-12-31',source:'電話',case:'冷氣維修',tenant:'租客甲',vendor:'廠商甲',owner:'屋主甲',decision:'approved' };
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
 assert.equal(eventSentence('repair_decision_recorded','zh-TW',{...vars,decision:'more_information'})!.text,'屋主甲要求補充「冷氣維修」的估價資料。');
 assert.equal(eventSentence('repair_decision_recorded','zh-TW',{...vars,decision:'rejected'})!.text,'屋主甲已拒絕「冷氣維修」的估價。');
 assert.equal(eventSentence('payment_confirmed','zh-TW',vars)!.text,'測試公司已確認你 11 月的繳款 NT$1,234。');
 assert.equal(eventSentence('visit_agreed_in_slots','zh-TW',vars)!.text,'測試公司安排的師傅將於 2026-11-26 12:00 到場處理「冷氣」，在你方便的時段內。如不方便，可更改時間。');
});
test('PLT-57 missing data/unapproved locale cannot fabricate outbound; HTML escapes names', () => {
 for(const kind of Object.keys(eventCopy)) assert.equal(eventSentence(kind,'en',vars),null);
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
test('PLT-57-AC5 reader uses real invitation row expiry and suppression, zero transport', async () => {
 const calls:string[]=[];
 let suppressed=false;
 const client={query:async(sql:string,args:unknown[])=>{
  calls.push(sql); assert.equal(args[0],'org');
  return {rows:sql.includes("feature_flags")?[{v2:true,v3:true}]:[{...base,kind:'tenant',email:'synthetic@example.invalid',token:'synthetic',status:'pending',suppressed}]};
 }} as unknown as Client;
 const input={orgId:'org',sourceKind:'invitation',sourceId:'invite',origin:'https://app.condola.app',now,envV2:false};
 const ready=await prepareInvitationMail(client,input);assert.equal(ready.state,'ready');
 if(ready.state==='ready')assert.ok(ready.message.text.includes('7 天內有效'));
 const resent=await prepareInvitationMail(client,{...input,mode:'resend'});
 assert.equal(resent.state,'ready');
 if(resent.state==='ready')assert.ok(resent.message.text.includes('3 天內有效'));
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

test('PLT-57 missing invitation cannot fall back to legacy; only known other events pass through',async()=>{
 const state: {row?: Record<string,unknown>} = {};
 const client={query:async(sql:string)=>({rows:sql.includes('feature_flags')?[{v2:true,v3:true}]:state.row?[state.row]:[]})} as unknown as Client;
 const input={orgId:'org',sourceKind:'b028_event',sourceId:'event',origin:'https://app.condola.app',now,envV2:false};
 assert.equal((await prepareInvitationMail(client,input)).state,'unavailable');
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
test('PLT-55-AC6 fallback label requires an actual event Email queue, not LINE failure or B010 ownership', async t => {
 let queued=false;
 let lineRows: {channel:string;status:string;error:string}[]=[{channel:'line',status:'skipped',error:'line_unavailable'}];
 t.mock.method(PgClient.prototype,'connect',async()=>{});
 t.mock.method(PgClient.prototype,'end',async()=>{});
 t.mock.method(PgClient.prototype,'query',async(sql:string)=>({rows:
  sql.includes('b129_fallback_email_queued')?[{queued}]:
  sql.includes('FROM public.deliveries')?lineRows:
  sql.includes('FROM public.notifications')?[{status:'pending'}]:[]}));
 assert.equal((await lineRentPushStatus('org','notification')).label,'');
 queued=true;
 assert.equal((await lineRentPushStatus('org','notification')).label,'改以 Email 通知');
 lineRows=[]; // B120 has a real queue without legacy deliveries bookkeeping.
 assert.equal((await lineRentPushStatus('org','notification')).label,'改以 Email 通知');
 queued=false;
 assert.notEqual((await lineRentPushStatus('org','notification')).label,'改以 Email 通知');
});
