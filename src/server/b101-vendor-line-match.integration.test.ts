import "next/dist/server/node-environment-baseline";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { createSession } from "./auth";
import { approveVendorSharing, dispatchVendor } from "./vendor-repair";
import { claimVendorAccount, inviteVendorAccount, rebindVendorAccount, syncVendorAccount, vendorAccountHistory, vendorAccountLinkEvents } from "./vendor-accounts";
import { vendorLineEntryEnabled } from "./line/vendor-entry";
import type { Session } from "./types";
import { lineHash } from "./line/login-token";
import { providerUserHash } from "./line/webhook";
import { randomProof } from "./line/login-link";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE, LINE_PKCE_COOKIE } from "./line/login-routes";
import { GET as review, POST as act } from "../app/(line)/v/link/route";
import { POST as flows } from "../app/api/line/flows/route";
import { POST as exchange } from "../app/api/line/session/route";
import { GET as start } from "../app/api/line/login/start/route";
import { GET as history } from "../app/api/vendor-account/route";
import { GET as vendorLiff } from "../app/(line)/v/liff/route";
import { vendorLineMatchCopy as copy } from "../i18n/lanes/brand-v3-vendor-line-match";

// Operator only: migrate the full chain (including B101) into a disposable local DB first.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin="https://app.condola.app", secret="b101-test-secret", pepper="b101-test-pepper", sub=`U${"b".repeat(32)}`;
const meta={ua:"local-b101",ip:null};
let db:Client,clone:Awaited<ReturnType<typeof cloneTestDatabase>>,channel:string,browser:string,csrf:string;
let admin:Session,foreignAdmin:Session;
const previous={...process.env},savedFetch=globalThis.fetch;
function jwt(patch: Record<string, unknown> = {}) {
 const now = Math.floor(Date.now()/1000);
 const raw = [{ alg: "HS256" }, { iss: "https://access.line.me", aud: "b101-login", sub, iat: now-1, exp: now+300, ...patch }].map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return `${raw}.${createHmac("sha256",secret).update(raw).digest("base64url")}`;
}
const cookieValue = (r: Response, name: string) => new RegExp(`${name}=([^;,]+)`).exec(r.headers.get("set-cookie") ?? "")?.[1];
async function flag(key: string, value: unknown = true, orgValue: unknown = true, org = ORG_ID) {
 await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[key,JSON.stringify({ enabled: value, allowed_org_ids: [ORG_ID,ORG2_ID] })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::jsonb) WHERE id=$1",[org,key,JSON.stringify(orgValue)]);
}
function req(path:string,input?:Record<string,string>,opts:{flow?:string;session?:string;browser?:string;extra?:string;origin?:string}={}) {
 return new Request(origin+path,{method:input?"POST":"GET",headers:{Origin:opts.origin??origin,"Content-Type":"application/json",
 Cookie:`${LINE_BROWSER_COOKIE}=${opts.browser??browser}; ${LINE_CSRF_COOKIE}=${csrf}${opts.flow?`; ${LINE_FLOW_COOKIE}=${opts.flow}`:""}${opts.session?`; condola_session=${opts.session}`:""}${opts.extra?`; ${opts.extra}`:""}`},
 ...(input?{body:JSON.stringify({csrf,...input})}:{})});
}
async function parsed(r:Response,status=200) {assert.equal(r.status,status,await r.clone().text());return r.json();}
async function snapshot() {
 const result:Record<string,unknown>={};
 for(const table of ["auth.users","app.b026_vendor_accounts","app.b026_vendor_job_accounts","app.b026_vendor_link_events","app.b033_line_identities","line_account_links","auth_sessions","notifications","deliveries","app.b033_push_reservations","app.b101_vendor_confirmations"])
  result[table]=(await db.query(`SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]') data FROM ${table} t`)).rows[0].data;
 return result;
}
async function issue(staff = admin, vendorId?: string) {
 const ticketId = randomUUID();
 await db.query(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,description,status)
  SELECT $1,$2,id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),'plumbing','PRIVATE INTERNAL TITLE','PRIVATE INTERNAL DESCRIPTION','open'
  FROM properties WHERE org_id=$2 AND archived_at IS NULL ORDER BY id LIMIT 1`,[ticketId,staff.orgId]);
 await flag("vendor_link");
 try {
  const job = await dispatchVendor(staff,ticketId,{ vendorId, vendorName: vendorId ? "" : `B101-${randomUUID()}`,vendorPhone:"0912111222",vendorTrade:"plumbing",contactWindow:"Monday" },origin);
  await approveVendorSharing(staff,ticketId,job.jobId,{ description:"Approved scoped repair",attachmentIds:[] });
  const contact = (await db.query("SELECT vendor_contact_id FROM repair_vendor_jobs WHERE id=$1",[job.jobId])).rows[0].vendor_contact_id as string;
  return { ...job,ticketId,contact,token:new URL(job.url).pathname.slice(3) };
 } finally { /* test fixture keeps sharing enabled */ }
}
test.before(async () => { clone = await cloneTestDatabase(); db = new Client({connectionString:process.env.DATABASE_URL}); await db.connect();
 globalThis.fetch = async () => { throw new Error("B101 HTTP forbidden"); }; });
test.beforeEach(async () => {
 rendered.clear();
 process.env.DEMO_MODE="true"; process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString("hex"); await resetAndSeed(); process.env.DEMO_MODE="false";
 process.env.LINE_PLATFORM_ENABLED="true"; process.env.BRAND_V2="false"; browser=randomProof();csrf=randomProof();
 for (const org of [ORG_ID,ORG2_ID]) {
  for (const key of ["line_platform","line_vendor_portal","line_tenant_portal","line_owner_portal"]) await flag(key,true,true,org);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"vendor_dispatch\":true,\"vendor_link\":true}' WHERE id=$1",[org]);
 }
 await flag("vendor_link"); await flag("vendor_account"); await flag("vendor_line_match");
 await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}' WHERE id=$1`,[ORG_ID]);
 channel=(await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
 await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')",[channel]);
 await db.query("UPDATE line_channels SET login_channel_id='b101-login',login_channel_secret_ref='b101-local' WHERE id=$1",[channel]);
 await db.query("SELECT app.b033_channel_verify($1)",[channel]);
 process.env.LINE_CHANNEL_SECRETS=JSON.stringify({"b101-local":{secret,identityPepper:pepper,destination:"local"}});
 const staff = async (user:string,org:string):Promise<Session> => {
  const token=await createSession(user,false,meta); const sid=(await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1",[lineHash(token)])).rows[0].id;
  return {userId:user,sessionId:sid,orgId:org,liveOrgId:org,kind:"staff",role:"admin",environment:"live",locale:"zh-TW",calendar:"gregorian",email:"local@example.test",name:"Local",leaseId:null};
 };
 admin=await staff(USERS.admin,ORG_ID); foreignAdmin=await staff(USERS.coastAdmin,ORG2_ID);
});
test.after(async()=>{globalThis.fetch=savedFetch;await db?.end();await clone?.cleanup();
 for(const key of ["DEMO_MODE","ID_DOC_ENCRYPTION_KEY","LINE_PLATFORM_ENABLED","LINE_CHANNEL_SECRETS","BRAND_V2"]){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}});

async function flow(token?:string,orgId=ORG_ID) {
 return parsed(await flows(req("/api/line/flows",{purpose:"login",persona:"vendor",orgId,vendorMatch:"true",...(token?{jobToken:token}:{})})),201);
}
async function oauth(f:{flow:string},subject=sub,opts:{session?:string;browser?:string;state?:string;nonce?:string;verifier?:string;aud?:string;expired?:boolean;cancel?:boolean;beforeCallback?:()=>Promise<void>}={}) {
 const started=await start(req(`/api/line/login/start?flow=${f.flow}`)); assert.equal(started.status,302);
 const auth=new URL(started.headers.get("location")!),verifier=cookieValue(started,LINE_PKCE_COOKIE)!;
 if(opts.beforeCallback)await opts.beforeCallback();
 const handlers=createLineHandlers({resolveSecret:async()=>({secret,identityPepper:pepper,destination:"local"}),
 exchangeCode:async()=>jwt({sub:subject,nonce:opts.nonce??auth.searchParams.get("nonce"),aud:opts.aud??"b101-login",...(opts.expired?{exp:1}:{})})});
 return handlers.callback(req(`/api/line/login/callback?state=${opts.state??auth.searchParams.get("state")}&${opts.cancel?"error=access_denied":"code=mock"}`,undefined,
  {flow:f.flow,session:opts.session,browser:opts.browser,extra:`${LINE_PKCE_COOKIE}=${opts.verifier??verifier}`}));
}
async function matched(token?:string,subject=sub) {
 const f=await flow(token),r=await oauth(f,subject);
 assert.equal(r.status,303,await r.clone().text());assert.equal(r.headers.get("location"),origin+"/v/link");
 assert.ok(!cookieValue(r,"condola_session"));
 return f;
}
// Any sign-in with nothing to review skips V-LINK; the session is issued without any job link or confirm event.
async function signedIn(f:{flow:string},subject=sub,opts:Parameters<typeof oauth>[2]={}) {
 const r=await oauth(f,subject,opts);assert.equal(r.status,303,await r.clone().text());
 assert.ok([origin+"/vendor-account",origin+"/consent?next=%2Fvendor-account"].includes(r.headers.get("location")!),r.headers.get("location")!);
 const token=cookieValue(r,"condola_session");assert.ok(token);return token!;
}
// Review r1 finding 2: what each V-LINK page rendered (flow id + frozen-snapshot digest), keyed by flow cookie handle.
const rendered=new Map<string,{flow:string;snapshot:string}>();
const bootstrap=(html:string)=>JSON.parse(/id="match-bootstrap">([^<]+)</.exec(html)![1]) as {flow:string;snapshot:string};
async function list(f:{flow:string}) {
 const r=await review(req("/v/link",undefined,f));assert.equal(r.status,200);const text=await r.text();
 assert.ok(!text.includes('id="match-review" hidden'),text);
 const shown=bootstrap(text);rendered.set(f.flow,{flow:shown.flow,snapshot:shown.snapshot});return text;
}
// A V-LINK POST from the page last rendered for flow `f` (or from `page`, an older tab's render).
function vlink(f:{flow:string},input:Record<string,string>,opts:Parameters<typeof req>[2]={},page=rendered.get(f.flow)) {
 return req("/v/link",{...page,...input},{...f,...opts});
}
async function rejected(f:{flow:string},subject=sub,opts:Parameters<typeof oauth>[2]={}) {
 const before=await snapshot(),r=await oauth(f,subject,opts);
 assert.equal(r.status,303,await r.clone().text());assert.equal(r.headers.get("location"),origin+"/v/link?error=1");
 assert.ok(!cookieValue(r,"condola_session"));assert.deepEqual(await snapshot(),before);
}

test("VEN-31-AC2/3: first sign-in binds, audits, lists only exact org/contact open jobs; no session/history or message before confirmation",async()=>{
 const j=await issue(),same=await issue(admin,j.contact),other=await issue(),foreign=await issue(foreignAdmin);
 const before=await snapshot(),f=await matched(j.token),html=await list(f);
 for(const id of [j.jobId,same.jobId])assert.ok(html.includes(`data-job="${id}"`));
 for(const id of [other.jobId,foreign.jobId,"PRIVATE INTERNAL"])assert.ok(!html.includes(id));
 assert.ok(html.includes(copy.title));assert.ok(html.includes(copy.remove));assert.ok(html.includes(copy.continue));
 const a=(await db.query("SELECT * FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows[0];assert.ok(a.line_identity_id);assert.equal(a.invite_id,null);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_job_accounts")).rows[0].n,0);
 const events=await vendorAccountLinkEvents(admin,j.jobId);assert.ok(events.some(e=>e.reason==="line_first_binding"));
 assert.equal((await db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='vendor_line_first_binding' AND row_id=$1",[j.contact])).rows[0].n,1);
 assert.equal((await history(req("/api/vendor-account",undefined,{flow:f.flow}))).status,403);
 assert.equal((await review(req("/v/link",undefined,{flow:j.token}))).status,404);
 const link=(await db.query("SELECT notification_opt_in,is_friend FROM line_account_links WHERE login_identity_id=$1",[a.line_identity_id])).rows[0];assert.deepEqual(link,{notification_opt_in:false,is_friend:false});
 const after=await snapshot();for(const key of ["auth_sessions","notifications","deliveries","app.b033_push_reservations"])assert.deepEqual(after[key],before[key]);
});
test("VEN-15-AC3/4: durable removal, no unseen/foreign attachments; existing portal sync respects tombstones and confirmation",async()=>{
 const j=await issue(),same=await issue(admin,j.contact),other=await issue(),f=await matched(j.token);await list(f);
 const unseen=await issue(admin,j.contact);
 await parsed(await act(vlink(f,{action:"remove",jobId:other.jobId})),404);
 await parsed(await act(vlink(f,{action:"remove",jobId:unseen.jobId})),404);
 const removed=await parsed(await act(vlink(f,{action:"remove",jobId:j.jobId})));
 // The removal response carries the new digest; the same tab's confirm must present it (the old one is now stale).
 assert.match(removed.snapshot,/^[0-9a-f]{64}$/);const shown=rendered.get(f.flow)!;assert.notEqual(removed.snapshot,shown.snapshot);
 await parsed(await act(vlink(f,{action:"confirm"})),404);shown.snapshot=removed.snapshot;
 assert.ok(!removed.jobs.some((x:{id:string})=>x.id===j.jobId));
 assert.deepEqual((await db.query("SELECT user_id,manual FROM app.b026_vendor_job_accounts WHERE job_id=$1",[j.jobId])).rows[0],{user_id:null,manual:true});
 assert.ok((await vendorAccountLinkEvents(admin,j.jobId)).some(e=>e.reason==="vendor_not_mine"));
 const done=await act(vlink(f,{action:"confirm"})),data=await parsed(done);
 assert.equal(data.next,"/consent?next=%2Fvendor-account");const token=cookieValue(done,"condola_session");assert.ok(token);
 const jobs=(await vendorAccountHistory(token)).jobs;assert.deepEqual(jobs.map(j=>j.jobId),[same.jobId]);
 await syncVendorAccount(token);assert.deepEqual((await vendorAccountHistory(token)).jobs.map(j=>j.jobId),[same.jobId]);
 await parsed(await act(vlink(f,{action:"confirm"})),409);
 // Round-2 finding 1: a repeat sign-in with a newly assigned job shows V-LINK listing exactly that job (never the removed
 // or already linked one) and attaches it only after the vendor confirms.
 const before=await snapshot(),again=await matched(),html=await list(again);
 assert.ok(html.includes(`data-job="${unseen.jobId}"`));for(const id of [j.jobId,same.jobId])assert.ok(!html.includes(id));
 assert.ok(html.includes(copy.remove));
 const pending=await snapshot();for(const key of ["app.b026_vendor_job_accounts","app.b026_vendor_link_events","auth_sessions"])assert.deepEqual(pending[key],before[key],key);
 assert.ok(!(await vendorAccountLinkEvents(admin,unseen.jobId)).some(e=>e.reason==="line_confirmed"));
 const confirmed=await act(vlink(again,{action:"confirm"}));await parsed(confirmed);
 const repeat=cookieValue(confirmed,"condola_session")!;assert.ok(repeat);
 assert.deepEqual((await vendorAccountHistory(repeat)).jobs.map(x=>x.jobId).sort(),[same.jobId,unseen.jobId].sort());
 assert.ok((await vendorAccountLinkEvents(admin,unseen.jobId)).some(e=>e.reason==="line_confirmed"));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_link_events WHERE reason='line_first_binding'")).rows[0].n,1);
});
test("VEN-31: no token needed after exact binding; unknown identity without token fails",async()=>{
 await rejected(await flow());
 const j=await issue(),f=await matched(j.token);await list(f);await parsed(await act(vlink(f,{action:"confirm"})));
 // Zero candidates on the repeat sign-in: no V-LINK and no job link/confirm row is written.
 const before=await snapshot();await signedIn(await flow());const after=await snapshot();
 for(const key of ["app.b026_vendor_job_accounts","app.b026_vendor_link_events","app.b026_vendor_accounts"])assert.deepEqual(after[key],before[key],key);
});
test("VEN-31: first binding refuses a different LINE identity already bound to the contact",async()=>{
 const j=await issue();await matched(j.token);await rejected(await flow(j.token),`U${"c".repeat(32)}`);
});
test("VEN-31: one verified identity cannot bind another contact or organization",async()=>{
 const j=await issue();await matched(j.token);
 const other=await issue();await rejected(await flow(other.token));
 const foreign=await issue(foreignAdmin);
 await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"vendor_account":true,"vendor_line_match":true,"brand_v2":true,"brand_v3":true}' WHERE id=$1`,[ORG2_ID]);
 await rejected(await flow(foreign.token,ORG2_ID));
});
for(const [label,user] of [["staff",USERS.admin],["tenant",USERS.tenant],["owner",USERS.owner]] as const)test(`VEN-31: ${label} identity cannot become a vendor login`,async()=>{
 const j=await issue();
 const provider=(await db.query("SELECT line_provider_id FROM line_channels WHERE id=$1",[channel])).rows[0].line_provider_id;
 await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'vendor')",[channel,providerUserHash(provider,sub,pepper),user]);
 await rejected(await flow(j.token));
});
for(const state of ["archived","reassigned","revoked","expired","unshared","closed","retargeted-job"] as const)test(`VEN-31: ${state} after flow creation denies FIRST binding atomically`,async()=>{
 const j=await issue(),other=await issue(),f=await flow(j.token);
 if(state==="archived")await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1",[j.contact]);
 if(state==="reassigned")await db.query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1",[j.ticketId,other.contact]);
 if(state==="retargeted-job"){
  await db.query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1",[j.ticketId,other.contact]);
  await db.query("UPDATE repair_vendor_jobs SET vendor_contact_id=$2 WHERE id=$1",[j.jobId,other.contact]);
 }
 if(state==="revoked")await db.query("UPDATE repair_vendor_jobs SET revoked_at=now(),active=false WHERE id=$1",[j.jobId]);
 if(state==="expired")await db.query("UPDATE repair_vendor_jobs SET expires_at=now()-interval '1 second' WHERE id=$1",[j.jobId]);
 if(state==="unshared")await db.query("UPDATE repair_vendor_jobs SET sharing_approved_at=NULL WHERE id=$1",[j.jobId]);
 if(state==="closed")await db.query("UPDATE maintenance_tickets SET status='closed' WHERE id=$1",[j.ticketId]);
 await rejected(f);
});
for(const key of ["vendor_line_match","brand_v3","vendor_account","line_vendor_portal","line_platform"] as const)test(`VEN-31 gates: ${key} OFF before exchange or review denies without account writes`,async()=>{
 const j=await issue(),f=await flow(j.token),ready=await matched(j.token);await list(ready);
 let before:Awaited<ReturnType<typeof snapshot>>|undefined;
 let attempts:unknown;
 const callback=await oauth(f,sub,{beforeCallback:async()=>{
  if(key==="brand_v3")await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v3":false}' WHERE id=$1`,[ORG_ID]);else await flag(key,false);
  before=await snapshot();
  attempts=(await db.query("SELECT attempts,verified_hash FROM app.b033_line_flows WHERE flow_hash=$1",[lineHash(f.flow)])).rows;
 }});
 assert.notEqual(callback.headers.get("location"),origin+"/v/link");assert.ok(!cookieValue(callback,"condola_session"));
 assert.notEqual((await act(vlink(ready,{action:"confirm"}))).status,200);
 assert.notEqual((await flows(req("/api/line/flows",{purpose:"login",persona:"vendor",jobToken:j.token,vendorMatch:"true"}))).status,201);
 assert.deepEqual(await snapshot(),before);
 assert.deepEqual((await db.query("SELECT attempts,verified_hash FROM app.b033_line_flows WHERE flow_hash=$1",[lineHash(f.flow)])).rows,attempts);
});
for(const opts of [{state:"wrong"},{nonce:"wrong"},{verifier:"wrong"},{aud:"wrong"},{expired:true},{cancel:true}])test(`VEN-31 verifier denial ${JSON.stringify(opts)} preserves account state`,async()=>{
 const j=await issue();await rejected(await flow(j.token),sub,opts);
});
test("VEN-31 browser proof, OAuth/confirmation replay, CSRF and different browser sessions fail closed",async()=>{
 const j=await issue(),f=await flow(j.token),before=await snapshot();
 const denied=await oauth(f,sub,{browser:randomProof()});assert.notEqual(denied.status,303);assert.deepEqual(await snapshot(),before);
 const fresh=await flow(j.token),staffSession=await createSession(USERS.admin,false,meta);await rejected(fresh,sub,{session:staffSession});
 const ready=await matched(j.token);await list(ready);
 const beforeActions=await snapshot();
 await parsed(await act(vlink(ready,{action:"confirm"},{browser:randomProof()})),404);
 await parsed(await act(vlink(ready,{action:"confirm"},{origin:"https://foreign.test"})),403);
 await parsed(await act(vlink(ready,{action:"confirm"},{session:staffSession})),409);
 await parsed(await exchange(req("/api/line/session",{flow:ready.flow,idToken:jwt()})),409);
 assert.deepEqual(await snapshot(),beforeActions);
});
test("VEN-31: a bare LIFF ID token cannot perform first binding",async()=>{
 const j=await issue(),f=await flow(j.token),before=await snapshot();
 await parsed(await exchange(req("/api/line/session",{flow:f.flow,idToken:jwt()})),404);
 assert.deepEqual(await snapshot(),before);
});
for(const change of ["identity-revoked","link-unlinked","contact-archived","user-became-staff"] as const)test(`VEN-31 confirmation rechecks ${change}`,async()=>{
 const j=await issue(),f=await matched(j.token);await list(f);
 const a=(await db.query("SELECT * FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows[0];
 if(change==="identity-revoked")await db.query("UPDATE app.b033_line_identities SET status='revoked',unlinked_at=now() WHERE id=$1",[a.line_identity_id]);
 if(change==="link-unlinked")await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE login_identity_id=$1",[a.line_identity_id]);
 if(change==="contact-archived")await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1",[j.contact]);
 if(change==="user-became-staff")await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')",[ORG_ID,a.user_id]);
 const before=await snapshot();await parsed(await act(vlink(f,{action:"confirm"})),404);assert.deepEqual(await snapshot(),before);
});
test("VEN-31 confirmation drops reassigned/closed candidates and never resurrects a management tombstone",async()=>{
 const j=await issue(),same=await issue(admin,j.contact),closed=await issue(admin,j.contact),other=await issue(),f=await matched(j.token);await list(f);
 await db.query("UPDATE maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1",[same.ticketId,other.contact]);
 await db.query("UPDATE maintenance_tickets SET status='closed' WHERE id=$1",[closed.ticketId]);
 await db.query("INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id,manual) VALUES($1,$2,$3,NULL,true)",[j.jobId,ORG_ID,j.contact]);
 await parsed(await act(vlink(f,{action:"confirm"})));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_job_accounts WHERE user_id IS NOT NULL")).rows[0].n,0);
});
test("VEN-31 concurrent confirmations create one session and one durable set of links",async()=>{
 const j=await issue(),f=await matched(j.token);await list(f);
 const results=await Promise.all([act(vlink(f,{action:"confirm"})),act(vlink(f,{action:"confirm"}))]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_link_events WHERE job_id=$1 AND reason='line_confirmed'",[j.jobId])).rows[0].n,1);
});
test("VEN-31 PRINCIPLES 75: private relation/columns, function ACLs and fixed search_path; anon/authenticated cannot invoke",async()=>{
 for(const role of ["anon","authenticated","service_role"]){
  const direct=(await db.query("SELECT has_table_privilege($1,'app.b101_vendor_confirmations','SELECT,INSERT,UPDATE,DELETE') permitted",[role])).rows[0];assert.equal(direct.permitted,false);
 }
 for(const signature of ["app.b101_match(uuid,boolean)","app.b101_review(uuid,boolean,text,uuid,text)","app.b101_enabled(uuid,boolean)","app.b101_identity_managed(uuid,boolean)"]){
  const row=(await db.query("SELECT prosecdef,proconfig,has_function_privilege('anon',oid,'EXECUTE') anon,has_function_privilege('authenticated',oid,'EXECUTE') authenticated,has_function_privilege('service_role',oid,'EXECUTE') service FROM pg_proc WHERE oid=$1::regprocedure",[signature])).rows[0];
  assert.equal(row.prosecdef,true);assert.deepEqual(row.proconfig,["search_path=pg_catalog, app"]);assert.equal(row.anon,false);assert.equal(row.authenticated,false);assert.equal(row.service,true);
 }
 for(const role of ["anon","authenticated"]){
  await db.query("BEGIN");try{await db.query(`SET LOCAL ROLE ${role}`);
   await assert.rejects(db.query("SELECT app.b101_match($1,true)",[randomUUID()]),(e:unknown)=>(e as {code?:string}).code==="42501");
  }finally{await db.query("ROLLBACK");}
 }
});

test("VEN-31 concurrent first sign-ins bind only one identity to the contact",async()=>{
 const j=await issue(),one=await flow(j.token),two=await flow(j.token);
 const results=await Promise.all([oauth(one),oauth(two,`U${"c".repeat(32)}`)]);
 assert.deepEqual(results.map(r=>r.headers.get("location")).sort(),[origin+"/v/link",origin+"/v/link?error=1"]);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_link_events WHERE reason='line_first_binding' AND contact_id=$1",[j.contact])).rows[0].n,1);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows[0].n,1);
});

test("review r3: a user removed by a staff rebind cannot return by unlinking and relinking after the new invite lapses",async()=>{
 const j=await issue(),f=await matched(j.token);await list(f);await parsed(await act(vlink(f,{action:"confirm"})));
 const invitee=randomUUID();
 await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())",[invitee,`b101-lapsed-${invitee}@example.test`]);
 assert.equal((await rebindVendorAccount(admin,j.contact,invitee)).status,"invited");
 // The old user unlinks their LINE link and the new invite lapses unclaimed.
 await db.query("UPDATE public.line_account_links SET status='unlinked',unlinked_at=clock_timestamp() WHERE org_id=$1 AND contact_id=$2",[ORG_ID,j.contact]);
 await db.query("UPDATE app.b026_vendor_account_invites SET revoked_at=clock_timestamp() WHERE org_id=$1 AND contact_id=$2 AND claimed_at IS NULL",[ORG_ID,j.contact]);
 const audits=async()=>(await db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='vendor_line_first_binding'")).rows[0].n;
 const before=await audits();
 await rejected(await flow(j.token));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows[0].n,0);
 assert.equal(await audits(),before);
});
test("review finding 1: after a staff rebind the removed LINE user cannot silently re-create the account; the invitee still claims",async()=>{
 const j=await issue(),f=await matched(j.token);await list(f);await parsed(await act(vlink(f,{action:"confirm"})));
 const invitee=randomUUID();
 await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())",[invitee,`b101-invitee-${invitee}@example.test`]);
 const rebound=await rebindVendorAccount(admin,j.contact,invitee);assert.equal(rebound.status,"invited");
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows[0].n,0);
 const audits=async()=>(await db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='vendor_line_first_binding'")).rows[0].n;
 const auditBefore=await audits();
 await rejected(await flow(j.token)); // the still-valid job link
 await rejected(await flow());        // tokenless repeat entry
 assert.equal(await audits(),auditBefore);
 const credential=await createSession(invitee,false,meta);
 assert.equal((await claimVendorAccount(credential,rebound.invitation!)).status,"claimed");
 assert.deepEqual((await db.query("SELECT user_id,line_identity_id FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows,[{user_id:invitee,line_identity_id:null}]);
});
test("review finding 1: every account B-101 creates carries a management-visible link event and audit row",async()=>{
 const j=await issue();await matched(j.token);
 // Existing unbound vendor identity for an existing user: account + link are created for that user.
 const k=await issue(),user=randomUUID(),subject=`U${"d".repeat(32)}`;
 await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())",[user,`b101-existing-${user}@example.test`]);
 const provider=(await db.query("SELECT line_provider_id FROM line_channels WHERE id=$1",[channel])).rows[0].line_provider_id;
 await db.query("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'vendor')",[channel,providerUserHash(provider,subject,pepper),user]);
 await matched(k.token,subject);
 const rows=(await db.query(`SELECT a.contact_id,a.user_id,
  (SELECT count(*)::int FROM app.b026_vendor_link_events e WHERE e.org_id=a.org_id AND e.contact_id=a.contact_id AND e.user_id=a.user_id AND e.reason='line_first_binding') events,
  (SELECT count(*)::int FROM audit_log l WHERE l.org_id=a.org_id AND l.row_id=a.contact_id::text AND l.event_type='vendor_line_first_binding') audits
  FROM app.b026_vendor_accounts a WHERE a.line_identity_id IS NOT NULL`)).rows;
 assert.equal(rows.length,2);for(const row of rows)assert.deepEqual([row.events,row.audits],[1,1],JSON.stringify(row));
 assert.equal(rows.find(row=>row.contact_id===k.contact)?.user_id,user);
});
test("round-2 finding 1: a zero-candidate first sign-in writes no job link or confirm event, and V-LINK still appears when a job arrives",async()=>{
 const j=await issue();
 await db.query("INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id,manual) VALUES($1,$2,$3,NULL,true)",[j.jobId,ORG_ID,j.contact]);
 await signedIn(await flow(j.token));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b101_vendor_confirmations WHERE contact_id=$1 AND closed_at IS NOT NULL AND candidate_ids='{}'",[j.contact])).rows[0].n,1);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_job_accounts WHERE user_id IS NOT NULL")).rows[0].n,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_link_events WHERE reason='line_confirmed'")).rows[0].n,0);
 assert.ok((await vendorAccountLinkEvents(admin,j.jobId)).some(e=>e.reason==="line_first_binding"));
 const arrived=await issue(admin,j.contact),later=await matched(),html=await list(later);
 assert.ok(html.includes(`data-job="${arrived.jobId}"`));assert.ok(!html.includes(`data-job="${j.jobId}"`));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_job_accounts WHERE job_id=$1",[arrived.jobId])).rows[0].n,0);
 await parsed(await act(vlink(later,{action:"confirm"})));
 assert.ok((await vendorAccountLinkEvents(admin,arrived.jobId)).some(e=>e.reason==="line_confirmed"));
});
for(const state of ["unlinked","linked"] as const)test(`round-2 finding 2: an old ${state} contact link without a current account ${state==="unlinked"?"does not block":"blocks"} a new LINE binding`,async()=>{
 const j=await issue();await matched(j.token);
 if(state==="unlinked")await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE contact_id=$1",[j.contact]);
 await db.query("DELETE FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact]);
 const subject=`U${"e".repeat(32)}`;
 if(state==="linked"){await rejected(await flow(j.token),subject);return;}
 const f=await matched(j.token,subject);await list(f);
 const a=(await db.query("SELECT a.user_id,i.provider_user_hash FROM app.b026_vendor_accounts a JOIN app.b033_line_identities i ON i.id=a.line_identity_id WHERE a.contact_id=$1",[j.contact])).rows;
 assert.equal(a.length,1);
 assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE contact_id=$1 AND status='linked'",[j.contact])).rows[0].n,1);
 // MGT-136-AC6: a DIFFERENT LINE account after the old one was unlinked is a first binding, never 重新綁定.
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_link_events WHERE contact_id=$1 AND reason='line_relink'",[j.contact])).rows[0].n,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM audit_log WHERE row_id=$1 AND event_type='vendor_line_relink'",[j.contact])).rows[0].n,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM audit_log WHERE row_id=$1 AND event_type='vendor_line_first_binding'",[j.contact])).rows[0].n,2);
});
test("round-2 finding 3: an invitation account that used LINE once keeps B-026 auto-link with vendor_line_match off and on",async()=>{
 const j=await issue(),user=randomUUID();
 await db.query("INSERT INTO auth.users(id,email,email_confirmed_at,encrypted_password) VALUES($1,$2,now(),'set')",[user,`b101-invited-${user}@example.test`]);
 const invitation=await inviteVendorAccount(admin,j.contact,user);assert.equal(invitation.status,"invited");
 const credential=await createSession(user,false,meta);
 assert.equal((await claimVendorAccount(credential,invitation.invitation!)).status,"claimed");
 // The claim already linked the open job through B-026, so this LINE sign-in has nothing to review:
 // it skips V-LINK and goes straight to consent, writing no job link or confirm event.
 // Spec-Change: the account has a password, and its holder is signed in when LINE is connected. Without that nothing is connected, and the sign-in comes first.
 const before=await snapshot(),asked=await oauth(await flow(j.token),sub);
 assert.deepEqual([asked.status,asked.headers.get("location"),cookieValue(asked,"condola_session")],[303,origin+"/login?next=%2Fvendor-account",undefined]);
 assert.deepEqual(await snapshot(),before);
 const f=await flow(j.token),r=await oauth(f,sub,{session:await createSession(user,false,meta)});
 assert.equal(r.status,303);assert.equal(r.headers.get("location"),origin+"/consent?next=%2Fvendor-account");
 const a=(await db.query("SELECT user_id,invite_id,line_identity_id FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows[0];
 assert.equal(a.user_id,user);assert.ok(a.invite_id);assert.ok(a.line_identity_id);
 for(const on of [false,true]){
  await flag("vendor_line_match",on);
  const next=await issue(admin,j.contact);
  assert.deepEqual(await syncVendorAccount(credential),{linked:1},`vendor_line_match ${on}`);
  assert.ok((await vendorAccountLinkEvents(admin,next.jobId)).some(e=>e.reason==="login_open_job"));
 }
});
test("round-2 finding 4: a pending staff invitation blocks LINE first binding with only the approved V-LINK error",async()=>{
 const j=await issue(),user=randomUUID();
 await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())",[user,`b101-pending-${user}@example.test`]);
 assert.equal((await inviteVendorAccount(admin,j.contact,user)).status,"invited");
 const f=await flow(j.token);await rejected(f);
 const page=await (await review(req("/v/link?error=1",undefined,f))).text();
 assert.ok(page.includes('id="match-review" hidden'));assert.ok(page.includes(`<p role="alert">${copy.error}</p>`));
 assert.ok(page.includes(copy.retry));assert.ok(page.includes(`href="/v/${encodeURIComponent(j.token)}"`));assert.ok(!page.includes(`data-job=`));
});
test("review r1 finding 1: the invitee's own LINE cannot pre-empt a live invitation even with a matching contacts.user_id; after the email claim LINE binds",async()=>{
 const j=await issue(),user=randomUUID();
 await db.query("INSERT INTO auth.users(id,email,email_confirmed_at,encrypted_password) VALUES($1,$2,now(),'set')",[user,`b101-own-invite-${user}@example.test`]);
 const invitation=await inviteVendorAccount(admin,j.contact,user);assert.equal(invitation.status,"invited");
 await db.query("UPDATE contacts SET user_id=$2 WHERE id=$1",[j.contact,user]);
 // Denied with no rows written (rejected() compares every account/identity/link/session/confirmation table).
 const f=await flow(j.token);await rejected(f);
 const page=await (await review(req("/v/link?error=1",undefined,f))).text();
 assert.ok(page.includes('id="match-review" hidden'));assert.ok(page.includes(`<p role="alert">${copy.error}</p>`));assert.ok(!page.includes("data-job="));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_line_identities WHERE user_id=$1",[user])).rows[0].n,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows[0].n,0);
 // The invitee claims by email first; a later LINE sign-in then binds to that claimed account.
 const credential=await createSession(user,false,meta);
 assert.equal((await claimVendorAccount(credential,invitation.invitation!)).status,"claimed");
 // Spec-Change: the account has a password; signed in to it.
 await signedIn(await flow(j.token),sub,{session:await createSession(user,false,meta)});
 const a=(await db.query("SELECT a.user_id,a.invite_id,i.user_id identity_user FROM app.b026_vendor_accounts a JOIN app.b033_line_identities i ON i.id=a.line_identity_id WHERE a.contact_id=$1",[j.contact])).rows;
 assert.equal(a.length,1);assert.equal(a[0].user_id,user);assert.equal(a[0].identity_user,user);assert.ok(a[0].invite_id);
});
test("review r1 finding 2: a second-tab retry replaces the flow cookie; the original tab cannot approve the newer unseen list",async()=>{
 const j=await issue(),f=await matched(j.token);await list(f);
 const original=rendered.get(f.flow)!;
 // Second tab (same browser, same CSRF): 「再試一次」 replaces the flow cookie, then a new job is assigned before its OAuth.
 const retry=await parsed(await act(vlink(f,{action:"retry"}))),second={flow:/^\/v\/liff\?flow=([\w-]{43})$/.exec(retry.next)![1]};
 const newer=await issue(admin,j.contact);
 const r=await oauth(second);assert.equal(r.headers.get("location"),origin+"/v/link");
 const html=await list(second);assert.ok(html.includes(`data-job="${newer.jobId}"`));assert.ok(html.includes(`data-job="${j.jobId}"`));
 assert.notEqual(rendered.get(second.flow)!.flow,original.flow);
 const before=await snapshot();
 // The original tab submits what IT rendered while the browser's cookie now names the second flow.
 for(const input of [{action:"confirm"},{action:"remove",jobId:j.jobId},{action:"retry"}] as Record<string,string>[]){
  const res=await act(vlink(second,input,{},original));assert.equal(res.status,404,JSON.stringify(input));assert.ok(!cookieValue(res,"condola_session"));
 }
 // Even a forged current flow id with the original tab's list digest is refused.
 const forged=await act(vlink(second,{action:"confirm"},{},{flow:rendered.get(second.flow)!.flow,snapshot:original.snapshot}));
 assert.equal(forged.status,404);assert.ok(!cookieValue(forged,"condola_session"));
 assert.deepEqual(await snapshot(),before,"no session, job link, event or confirmation write from the stale tab");
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_job_accounts WHERE job_id=ANY($1)",[[j.jobId,newer.jobId]])).rows[0].n,0);
 // The tab that rendered the newer list still confirms it.
 const done=await act(vlink(second,{action:"confirm"}));await parsed(done);assert.ok(cookieValue(done,"condola_session"));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_link_events WHERE reason='line_confirmed' AND job_id=ANY($1)",[[j.jobId,newer.jobId]])).rows[0].n,2);
});
test("review findings 2/3: vendor_line_match OFF keeps every pre-B-101 path; B-101-bound identities use the ordinary B033 vendor sign-in",async()=>{
 const j=await issue(),f=await matched(j.token);await list(f);await parsed(await act(vlink(f,{action:"confirm"})));
 assert.ok((await (await vendorLiff(req(`/v/liff?org=${ORG_ID}`))).text()).includes('"vendorMatch":true'));
 assert.equal(await vendorLineEntryEnabled(j.token,true),true);
 // ON: the generic LIFF ID-token exchange cannot bypass V-LINK for a B-101 identity.
 const blocked=await parsed(await flows(req("/api/line/flows",{purpose:"login",persona:"vendor",orgId:ORG_ID})),201);
 await parsed(await exchange(req("/api/line/session",{flow:blocked.flow,idToken:jwt()})),404);
 await flag("vendor_line_match",false);
 const boot=await vendorLiff(req(`/v/liff?org=${ORG_ID}`));assert.equal(boot.status,200);assert.ok(!(await boot.text()).includes("vendorMatch"));
 assert.equal(await vendorLineEntryEnabled(j.token,true),false);assert.equal(await vendorLineEntryEnabled(j.token),true);
 assert.notEqual((await flows(req("/api/line/flows",{purpose:"login",persona:"vendor",jobToken:j.token,vendorMatch:"true"}))).status,201);
 const before=await snapshot();
 assert.notEqual((await act(vlink(f,{action:"confirm"}))).status,200);assert.deepEqual(await snapshot(),before);
 const legacy=await parsed(await flows(req("/api/line/flows",{purpose:"login",persona:"vendor",orgId:ORG_ID})),201);
 const signed=await exchange(req("/api/line/session",{flow:legacy.flow,idToken:jwt()})),body=await parsed(signed);
 assert.ok(["/vendor-account","/consent?next=%2Fvendor-account"].includes(body.next),JSON.stringify(body));assert.ok(cookieValue(signed,"condola_session"));
});
test("review finding 5: the 5-minute window covers OAuth, V-LINK and confirm; after expiry 「再試一次」 restarts sign-in on the committed binding",async()=>{
 const j=await issue(),f=await matched(j.token);await list(f);
 await db.query("UPDATE app.b033_line_flows SET expires_at=now()-interval '1 second' WHERE flow_hash=$1",[lineHash(f.flow)]);
 const page=await (await review(req("/v/link",undefined,f))).text();
 assert.ok(page.includes('id="match-review" hidden'));assert.ok(page.includes(copy.error));assert.ok(page.includes(`id="match-retry" class="v-token-secondary">${copy.retry}<`));
 const before=await snapshot();
 await parsed(await act(vlink(f,{action:"confirm"})),404);assert.deepEqual(await snapshot(),before);
 const retry=await parsed(await act(vlink(f,{action:"retry"}))),again={flow:/^\/v\/liff\?flow=([\w-]{43})$/.exec(retry.next)![1]};
 const r=await oauth(again);assert.equal(r.headers.get("location"),origin+"/v/link");
 await list(again);const done=await act(vlink(again,{action:"confirm"}));await parsed(done);assert.ok(cookieValue(done,"condola_session"));
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_link_events WHERE reason='line_first_binding' AND contact_id=$1",[j.contact])).rows[0].n,1);
});
test("LPQ-19 / MGT-136-AC6: the same LINE identity, unlinked by the vendor while the account stays theirs, relinks through a job token as its own event",async()=>{
 // Counterpart of "review r3": there the account was rebound away and relinking is refused; here it is still owned.
 const j=await issue(),f=await matched(j.token);await list(f);await parsed(await act(vlink(f,{action:"confirm"})));
 const account=async()=>(await db.query("SELECT user_id,line_identity_id FROM app.b026_vendor_accounts WHERE contact_id=$1",[j.contact])).rows;
 const owned=await account();assert.equal(owned.length,1);assert.ok(owned[0].user_id&&owned[0].line_identity_id);
 const links=async()=>(await db.query("SELECT status,login_identity_id,unlinked_at IS NULL live FROM line_account_links WHERE org_id=$1 AND contact_id=$2 ORDER BY created_at,id",[ORG_ID,j.contact])).rows;
 const [first]=await links();assert.deepEqual([first.status,first.login_identity_id],["linked",owned[0].line_identity_id]);
 // The vendor's own unlink: the exact row write unlinkLine() makes (B-033); a LINE-only account has no password to step up with.
 await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE org_id=$1 AND contact_id=$2",[ORG_ID,j.contact]);
 assert.deepEqual(await account(),owned,"unlinking LINE does not release the account");
 // Relink through the still-valid job token: allowed, signed in as the same user, one new LINKED row for the same identity.
 const token=await signedIn(await flow(j.token));
 assert.equal((await db.query("SELECT user_id FROM auth_sessions WHERE token_hash=$1",[lineHash(token)])).rows[0]?.user_id,owned[0].user_id);
 assert.deepEqual((await links()).map(l=>[l.status,l.login_identity_id,l.live]),
  [["unlinked",owned[0].line_identity_id,false],["linked",owned[0].line_identity_id,true]]);
 assert.deepEqual(await account(),owned,"same account, same identity: no new account is created");
 // MGT-136-AC6 (OQ-119 = A): the relink is its own event, not a second first binding; the first link keeps its own.
 const events=async()=>(await db.query("SELECT reason FROM app.b026_vendor_link_events WHERE contact_id=$1 AND reason IN ('line_first_binding','line_relink') ORDER BY created_at,id",[j.contact])).rows.map(r=>r.reason);
 const audits=async()=>(await db.query("SELECT event_type FROM audit_log WHERE row_id=$1 AND event_type IN ('vendor_line_first_binding','vendor_line_relink') ORDER BY occurred_at,id",[j.contact])).rows.map(r=>r.event_type);
 assert.deepEqual(await events(),["line_first_binding","line_relink"]);
 assert.deepEqual(await audits(),["vendor_line_first_binding","vendor_line_relink"]);
 const relinkAudit=(await db.query("SELECT actor_user_id,table_name,action::text,new_row FROM audit_log WHERE row_id=$1 AND event_type='vendor_line_relink'",[j.contact])).rows[0];
 assert.deepEqual([relinkAudit.actor_user_id,relinkAudit.table_name,relinkAudit.action,relinkAudit.new_row.identityId],[owned[0].user_id,"contacts","update",owned[0].line_identity_id]);
 // After relinking, the tokenless repeat entry works again on the exact binding, and writes no further binding event.
 await signedIn(await flow());
 assert.deepEqual(await events(),["line_first_binding","line_relink"]);
});

// VEN-01: vendor_link is a list of companies plus the company's own switch; without both, /v/link has no words and links nothing.
async function vendorLink(value: unknown, company: unknown) {
 await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='vendor_link'",[JSON.stringify(value)]);
 await db.query("UPDATE organizations SET feature_flags=(feature_flags-'vendor_link')||jsonb_strip_nulls(jsonb_build_object('vendor_link',$2::jsonb)) WHERE id=$1",[ORG_ID,JSON.stringify(company)]);
}
const everyone={enabled:true,allowed_org_ids:[ORG_ID,ORG2_ID]};
for(const [label,value,company] of [["the company's own switch is off",everyone,false],["the company's own switch was never set",everyone,null],
 ["the company is not on the list",{enabled:true,allowed_org_ids:[ORG2_ID]},true],["the list is off",{...everyone,enabled:false},true],["the list is not a list",{enabled:true},true]] as const)test(`VEN-01: /v/link while ${label}`,async()=>{
 const linked=async(ids:string[])=>(await db.query("SELECT count(*)::int n FROM app.b026_vendor_job_accounts WHERE job_id=ANY($1)",[ids])).rows[0].n as number;
 const first=await issue(),f0=await matched(first.token);await list(f0);
 const signed=await act(vlink(f0,{action:"confirm"}));await parsed(signed);const session=cookieValue(signed,"condola_session")!;
 const jobs=[await issue(admin,first.contact),await issue(admin,first.contact)],ids=jobs.map(j=>j.jobId),words=["SHARED-SECOND","SHARED-THIRD"];
 for(const [i,j] of jobs.entries())await db.query("UPDATE repair_vendor_jobs SET shared_description=$2,sharing_approved_by=$3 WHERE id=$1",[j.jobId,words[i],USERS.admin]);
 const none=(text:string)=>{for(const word of [...words,...ids,"PRIVATE INTERNAL"])assert.ok(!text.includes(word),word);};
 // The page of an earlier moment, still open in the browser.
 const open=await matched(),shown=await list(open);for(const word of words)assert.ok(shown.includes(word));
 await vendorLink(value,company);
 const before=await snapshot();
 for(const input of [{action:"remove",jobId:ids[0]},{action:"confirm"}] as Record<string,string>[]){
  const r=await act(vlink(open,input)),text=await r.clone().text();
  assert.equal(r.status,404,text);none(text);assert.ok(!cookieValue(r,"condola_session"));
 }
 // Loaded again, the page itself says so, with a way on; it is not an error page.
 const again=await review(req("/v/link",undefined,open)),html=await again.text();
 assert.equal(again.status,200);none(html);assert.ok(html.includes('id="match-review" hidden'));
 assert.ok(html.includes(`<div id="match-error"><p role="alert">${copy.error}</p>`));assert.ok(html.includes(copy.retry));
 assert.deepEqual(await snapshot(),before,"nothing linked, removed, confirmed or signed in");
 const retry=await parsed(await act(vlink(open,{action:"retry"})));
 // From that page, from no link at all and from a repair's own link: signed in without the page, and nothing is linked.
 for(const next of [{flow:/^\/v\/liff\?flow=([\w-]{43})$/.exec(retry.next)![1]},await flow(),await flow(jobs[1].token)]){
  await signedIn(next);
  const late=await review(req("/v/link",undefined,next));none(await late.text());
 }
 const own=await issue(),other=`U${"f".repeat(32)}`;
 await vendorLink(value,company);
 const opened=await signedIn(await flow(own.token),other); // a vendor's first sign-in
 for(const credential of [session,opened])assert.deepEqual((await vendorAccountHistory(credential)).jobs,[]);
 assert.equal(await linked([...ids,own.jobId]),0);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_link_events WHERE job_id=ANY($1) AND reason<>'line_first_binding'",[[...ids,own.jobId]])).rows[0].n,0);
 // In effect again: the next sign-in lists what is still waiting, and the vendor confirms it.
 await vendorLink(everyone,true);
 const back=await matched(),listed=await list(back);for(const word of words)assert.ok(listed.includes(word));
 await parsed(await act(vlink(back,{action:"confirm"})));assert.equal(await linked(ids),2);
});
