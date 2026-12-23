// MGT-177-AC9. Exercise the real transaction and UI with in-memory dependencies.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { makeT } from "../i18n";
import { errorText } from "../i18n/errors";
import { mintedLoginEmail } from "./portal-invite";
import { lineHash, LineError } from "./line/login-token";
import type { Client } from "pg";
import type { Session } from "./types";

function load(file: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const path = new URL(file, import.meta.url);
  const require = createRequire(path);
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  new Function("require", "exports", ...Object.keys(globals), code)((id: string) => id in mocks ? mocks[id] : require(id), exports, ...Object.values(globals));
  return exports;
}

const orgId = randomUUID(), contactId = randomUUID();
const session = { orgId, liveOrgId: orgId, userId: randomUUID(), sessionId: randomUUID(), role: "manager",
  kind: "staff", environment: "live", locale: "zh-TW" } as Session;
const view = { state: "enabled" as const, contactId, name: "Fixture", expected: "a".repeat(64),
  email: "old@example.com", phone: "+12025550101", isOwner: false, isVendor: false };
const intent = { ...view, requestId: randomUUID(), email: "new@example.com" };
const signing = Object.assign(new Error("Signing invitation cannot rotate while signing is open"), { code: "23514" });

function record(options: { owner?: boolean; joined?: boolean; busy?: boolean; failure?: Error; short?: boolean; replay?: boolean; deny?: string;
  wizard?: "free" | "race" | "shared"; before?: Partial<typeof view>; kind?: "owner" | "tenant"; count?: number } = {}) {
  const userId = options.wizard ? randomUUID() : null;
  const writes: string[] = [];
  const kind = options.kind ?? "tenant";
  const pending = Array.from({ length: options.count ?? 1 }, () => ({ id: randomUUID(), kind }));
  const sql: string[] = [], reasons: unknown[] = [], revoked: unknown[] = [];
  const receipt = { status: "recorded", request_id: intent.requestId, outcome: "changed", recorded_at: "2026-12-22" };
  const client = { query: async (query: string, args: unknown[] = []) => {
    sql.push(query.replace(/\s+/g," "));
    if (query.includes("SELECT current_user")) return {rows:[{role:"service_role"}]};
    if (query.includes("b017_authorize") && args[3]===options.deny) throw Object.assign(new Error("Denied"),{code:"42501"});
    if (query.includes("b015_edit_view")) return { rows: [{ view: { ...view, isOwner: !!options.owner, ...options.before } }] };
    if (query.includes("b015_edit_status")) return { rows: [{ result: options.replay ? receipt : {status:"unknown"} }] };
    if (query.includes("SELECT 1 FROM auth.users WHERE lower(email)")) return {rows:[]};
    if (query.includes("AS eligible")) return { rows: [{eligible: options.wizard!=="shared"}] };
    if (query.includes("FROM contacts")) return { rows: [{...intent,user_id:userId}] };
    if (query.includes("FROM auth.users") && query.includes("FOR UPDATE"))
      return {rows:[{id:userId,email:view.email,has_password:false,last_sign_in_at:null}]};
    if (query.includes("UPDATE auth.users") || query.includes("UPDATE profiles")) {
      assert.equal(args[0],userId);
      writes.push(String(args[1]));
      if(options.wizard==="race" && writes.length===1)
        throw Object.assign(new Error("duplicate key users_email_key"),{code:"23505"});
      return {rows:[],rowCount:1};
    }
    if (query.includes("pg_try_advisory")) return { rows: [{ locked: !options.busy }] };
    if (query.includes("latest.kind")) return {rows:options.count===0?[]:[{joined:!!options.joined,kind,open:true}]};
    if (query.includes("to_regclass('auth.one_time_tokens')")) return {rows:[{present:true}]};
    if (query.includes("AS used")) return {rows:[{used:!!options.joined}]};
    if (query.includes("FROM invitations")) return { rows: pending };
    if (query.includes("mgt172_contact_joined")) return { rows: [{ joined: !!options.joined }] };
    if (query.includes("set_config('app.change_reason'")) reasons.push(args[0]);
    if (query.includes("UPDATE invitations")) {
      if (options.failure) throw options.failure;
      assert.ok(args.includes(orgId) && args.includes(contactId));
      assert.match(query, /status\s*=\s*'pending'/);
      assert.match(query, new RegExp(`kind\\s*=\\s*'${kind}'`));
      revoked.push(args[2]);
      return { rows: [], rowCount: options.short ? 0 : 1 };
    }
    return { rows: [{ result: receipt }] };
  } };
  const directory = load("./tenant-directory-edit.ts", {
    "./db": { withClient: (run: (c: typeof client) => Promise<unknown>) => run(client) },
    // The session is already resolved. Exercise the real in-transaction B017 recheck.
    ...(options.deny?{"@/server/b017-custom-role-governance":{guardEffectiveSession:async(actor:Session)=>actor}}:{}),
  }) as typeof import("./tenant-directory-edit");
  return { save: (actor = session) => directory.editDirectoryContact(actor, intent), directory, sql, writes, receipt, reasons, revoked, pending };
}

test("MGT-177-AC9 an unused wizard login follows a correction even without an invitation", async () => {
  for (const count of [0,1]) for (const environment of ["live","sandbox"] as const) {
    const r=record({wizard:"free",count});
    assert.deepEqual(await r.save({...session,environment}),r.receipt);
    assert.match(r.sql.join(" "),/FROM invitations .*FOR UPDATE NOWAIT.*FROM auth.users .*FOR UPDATE NOWAIT.*UPDATE auth.users.*UPDATE profiles.*b015_finish_edit_request/);
    assert.match(r.sql.join(" "),/recovery_token='', confirmation_token='',/);
    assert.match(r.sql.join(" "),/UPDATE auth_password_resets SET used_at=.*DELETE FROM auth.one_time_tokens WHERE user_id=\$1.*COMMIT/);
    assert.ok(r.writes.length===2 && r.writes[0]===r.writes[1]);
    assert.ok(environment==="sandbox" ? mintedLoginEmail(r.writes[0]) : r.writes[0]===intent.email);
  }
  for(const r of [record({wizard:"shared"}),record({wizard:"free",joined:true})]) {
    assert.deepEqual(await r.save(),r.receipt);
    assert.ok(r.sql.some(q=>q.includes("AS eligible")) && !r.writes.length);
  }
});

test("MGT-177-AC9 a login collision rolls back only the attempt and silently mints a matching profile",async()=>{
  const r=record({wizard:"race"});
  assert.deepEqual(await r.save(),r.receipt);
  const attempt=r.sql.findIndex(q=>q.includes("UPDATE auth.users"));
  assert.ok(attempt>0 && r.sql[attempt+1].startsWith("ROLLBACK TO SAVEPOINT"));
  assert.ok(r.writes.length===3 && r.writes[0]===intent.email && mintedLoginEmail(r.writes[1]) && r.writes[1]===r.writes[2]);
});

test("MGT-177-AC9 all live lease or room invitations of this contact retire before the command commits", async () => {
  for (const owner of [false, true]) {
    const r = record({ count: 3, owner });
    assert.deepEqual(await r.save(), r.receipt);
    assert.deepEqual(r.revoked, r.pending.map(p => p.id));
    const lock = r.sql.find(q => q.includes("FROM invitations"))!;
    assert.match(lock, /status\s*=\s*'pending'.*expires_at > clock_timestamp\(\).*ORDER BY .*FOR UPDATE NOWAIT/);
    assert.doesNotMatch(lock, /lease_id|LIMIT/);
    assert.ok(r.sql.some(q => q.includes("pg_try_advisory_xact_lock")));
    assert.ok(r.reasons.includes("tenant_contact_corrected"));
    assert.equal(r.reasons.at(-1), "");
    assert.ok(r.sql.findIndex(q => q.includes("b015_edit_contact")) < r.sql.findIndex(q => q.includes("UPDATE invitations")));
    assert.match(r.sql.slice(-3).join(" "), /SET CONSTRAINTS ALL IMMEDIATE .*b015_finish_edit_request.* COMMIT$/);
  }
});

test("MGT-177-AC9 NOWAIT contention and failed withdrawal roll back without a receipt", async () => {
  for (const opts of [{busy:true},{short:true},{failure:Object.assign(new Error("other"),{code:"23514"})}]) {
    const r = record(opts);
    assert.deepEqual(await r.save(), {status:opts.busy?"busy":"unknown"});
    assert.equal(r.sql.at(-1), "ROLLBACK");
    assert.ok(!r.sql.some(q=>q.includes("finish_edit_request")));
  }
});

test("MGT-177-AC9 joined or unchanged, first fill, formatting, case, name and receipt replay retain links", async () => {
  for (const r of [record({joined:true}), record({count:0}), record({before:{email:""}}),
    record({before:{email:" NEW@example.com ",phone:"+1 (202) 555-0101"}}),
    record({before:{...intent,name:"Before"}}),record({before:intent})]) {
    assert.deepEqual(await r.save(),r.receipt);
    assert.deepEqual(r.revoked,[]);
  }
});

test("MGT-177-AC9 signing refusal identifies the blocking role and the permitted next step", async () => {
  for (const kind of ["owner","tenant"] as const) for (const role of ["admin","manager"] as const) {
    const r = record({kind,owner:true,failure:signing});
    const error = `errors.${kind}SigningOpen${role==="admin"?"":"AskAdmin"}`;
    assert.deepEqual(await r.save({...session,role}), {status:"signing_open",error});
    assert.equal(r.sql.at(-1),"ROLLBACK");
    const who = kind==="owner"?"屋主":"租客";
    const next = role==="admin"?"請先作廢該份簽署，再更正。":"請由管理員作廢該份簽署後，再更正。";
    assert.equal(errorText(makeT("zh-TW"),error),`此${who}有一份簽署正在進行，目前無法更改手機或 Email。${next}在那之前，原本的邀請仍然可以使用，請儘快處理。`);
    assert.ok(errorText(makeT("en"),error).includes(kind));
    assert.match(errorText(makeT("en"),error),/Until then, the original invitation still works/);
  }
});

test("MGT-177-AC9 legacy and unified LIFF get a context-free dead panel even when the new join flag is off", async () => {
  const proof = {browser:randomUUID(),csrf:randomUUID()},handle=randomUUID();
  const channel = {id:randomUUID(),tenant_config_verified_at:new Date(),login_channel_id:randomUUID(),
    login_channel_secret_ref:randomUUID(),mode:"unified",liff_id:randomUUID()};
  const flow = {kind:"invite",persona:"tenant",org_id:orgId,contact_id:contactId,browser_hash:lineHash(proof.browser),
    csrf_hash:lineHash(proof.csrf),line_channel_id:channel.id,invitation_id:randomUUID(),invitation_hash:lineHash(randomUUID()),
    expires_at:new Date(Date.now()+60_000)};
  const queries:string[]=[];
  const client = {query:async(sql:string)=>{
    queries.push(sql);
    if(sql.includes("FROM app.b033_line_flows")) return {rows:[flow]};
    if(sql.includes("FROM line_channels")) return {rows:[channel]};
    if(sql.includes("FROM invitations")) return {rows:[{kind:"tenant",status:"revoked"}]};
    return {rows:[]};
  }} as unknown as Client;
  const config = {readLineConfig:()=>({platformEnabled:true})};
  const line = load("./line/login-link.ts",{"../db":{withClient:(fn:(c:Client)=>unknown)=>fn(client)},"./config":config}) as typeof import("./line/login-link");
  const dead = {lineJoin:true,joinDead:true};
  assert.deepEqual(await line.inviteJoinViewOn(client,handle,proof),dead);
  const entry = load("./line/entry.ts",{"./login-link":line}) as typeof import("./line/entry");
  const result = await entry.resolveLiffEntry({proof,selectors:{kind:"flow",portal:"tenant",flow:handle},
    admission:{scopes:[{org_id:orgId,persona:"tenant"}],channel} as unknown as import("./line/entry").EntryAdmission});
  assert.ok(result.kind==="portal" && result.config.joinDead && !("orgId" in result.config) && !("company" in result.config));
  const legacy = load("./line/bootstrap.ts",{"./login-link":line,"./config":config,
    "./login-routes":{...await import("./line/login-routes"),browserProof:()=>proof}}) as typeof import("./line/bootstrap");
  const html = await (await legacy.createLiffBootstrap("tenant")(new Request(`https://example.com/?flow=${handle}`))).text();
  assert.ok(html.includes('"joinDead":true') && !html.includes(orgId) && !html.includes(contactId));
  for(const fn of [()=>line.startLineLogin(handle,proof,"https://example.com"),()=>line.admitFlow(handle,proof)])
    await assert.rejects(fn,e=>e instanceof LineError && e.status===404);
  assert.ok(!queries.some(q=>/^(UPDATE|INSERT)|SELECT name FROM organizations/.test(q)));
});

const warning = "儲存後，原本的邀請會失效，需要重新邀請。";
const saved = "已儲存，原本的邀請已失效。";

test("MGT-177-AC9 only changed fields warn, undo clears it, opening a corrected preview never issues a link", () => {
  let values: unknown[] = [];
  const editor = load("../components/tenant-directory-edit.tsx",{
    react:{...React,useState:(initial:unknown)=>[values.length?values.shift():initial,()=>{}]},
  }) as typeof import("../components/tenant-directory-edit");
  for(const open of [false,true]) for (const [phone,email,count] of [
    [view.phone,view.email,0],["+1 (202) 555-0101",view.email.toUpperCase(),0],
    ["+12025550102",view.email,1],[view.phone,intent.email,1],["",intent.email,2]
  ] as const) {
    values=["editing",null,null,view.name,email,phone];
    const html=renderToStaticMarkup(<editor.TenantDirectoryEditor locale="zh-TW" scope="fixture" contactId={contactId} view={{...view,open}}/>);
    assert.equal(html.split(warning).length-1,open?count:0);
    if(open && count===1) assert.equal(html.indexOf(warning)>html.indexOf('name="phone"'),phone!==view.phone);
  }
  for(const open of [false,true]) {
    const {OwnerInviteArea}=load("../components/owner-contact.tsx",{
      react:{...React,useState:()=>[open,()=>{}]},
    }) as typeof import("../components/owner-contact");
    const html=renderToStaticMarkup(<OwnerInviteArea kind="tenant" withdrawn canInvite {...intent}><button type="button">Copy</button></OwnerInviteArea>);
    assert.ok(html.includes(saved));
    assert.match(html,/<button type="button"[^>]*>邀請租客<\/button>/);
    for(const value of [intent.email,intent.phone,"Copy"])assert.equal(html.includes(value),open);
    assert.doesNotMatch(html,/type="submit"|<form|old@example|屋主/);
  }
});

test("MGT-177-AC9 a confirmed refusal frees only that request, retry has fresh id, reload scrolls once and recovers by status", async () => {
  const key = `b015-edit:fixture:${contactId}`;
  const storage = new Map<string,string>();
  const requests: Record<string,string>[] = [];
  const state: unknown[] = ["editing",null,null,view.name,intent.email,"+1 (202) 555-0101",view.expected,false];
  let cursor = 0, reloads = 0, mount = () => {};
  const {TenantDirectoryEditor} = load("../components/tenant-directory-edit.tsx", {
    react: { ...React, useRef: () => ({current:false}), useEffect: (fn:()=>void) => {mount=fn;},
      useState: () => {
        const i = cursor++;
        return [state[i],(v:unknown) => {state[i]=v;}];
      } },
  }, {
    sessionStorage: {getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)},
    window: {location:{reload:()=>{reloads++;}}},
    fetch: async (_url:string, options:{body:string}) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      return {ok:true,json:async()=>requests.length===1 ? {status:"signing_open",error:"errors.tenantSigningOpenAskAdmin"}
        : {status:"recorded",request_id:body.requestId,outcome:"changed"}};
    },
  }) as typeof import("../components/tenant-directory-edit");
  const render = () => {
    cursor=0;
    return TenantDirectoryEditor({locale:"zh-TW",scope:"fixture",contactId,view:{...view,open:true}})!;
  };
  async function save() {
    const section=render().props.children[1];
    const form=React.Children.toArray(section.props.children).find(child=>React.isValidElement(child)&&child.type==="form");
    assert.ok(React.isValidElement<{onSubmit:(event:unknown)=>void}>(form));
    form.props.onSubmit({preventDefault(){}});
    await new Promise(resolve=>setImmediate(resolve));
  }
  await save();
  assert.equal(requests[0].phone,view.phone);
  assert.equal(storage.has(key),false);
  assert.equal(reloads,0);
  assert.match(renderToStaticMarkup(render()),/請由管理員作廢該份簽署後，再更正。/);
  await save();
  assert.equal(reloads,1);
  assert.notEqual(requests[0].requestId,requests[1].requestId);
  assert.equal(storage.get(key),requests[1].requestId);
  for(const scroll of [true,false]) {
    state[7]=false;
    render();
    mount();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(state[7],scroll);
    assert.equal(storage.get(key),requests[1].requestId);
    assert.deepEqual(requests.at(-1),{mode:"status",contactId,requestId:requests[1].requestId});
  }
});

test("MGT-177-AC9 vendor name matching cannot replace a tenant's phone", () => {
  const source = readFileSync(new URL("./vendor-repair.ts",import.meta.url),"utf8");
  const path = source.slice(source.indexOf("async function vendorContact("),source.indexOf("async function vendorById("));
  assert.match(path,/FROM contacts\s+WHERE org_id = \$1 AND is_vendor AND NOT is_tenant/);
  assert.match(path,/UPDATE contacts SET phone_e164[^\n]+AND NOT is_tenant/);
});

test("MGT-177-AC9 neither vendor lookup can match a tenant or owner by name",()=>{
  for(const file of ["vendor-repair","repairs"]) {
    const source=readFileSync(new URL(`./${file}.ts`,import.meta.url),"utf8");
    assert.match(source,/is_vendor AND NOT is_tenant AND NOT is_owner AND archived_at IS NULL AND display_name/);
    if(file==="vendor-repair")assert.match(source,/UPDATE contacts SET phone_e164[^\n]+AND NOT is_tenant AND NOT is_owner/);
  }
});

test("MGT-177-AC9 a stale QR cannot issue, rotate or expose a replacement link", async () => {
  const leaseId=randomUUID(), qrInviteId=randomUUID();
  for(const rows of [[],[{id:qrInviteId,live:false}],[{id:randomUUID(),live:true}]]) {
    const queries:string[]=[];
    const client={query:async(sql:string)=>{
      queries.push(sql);
      return {rows:sql.includes("FROM invitations") ? rows : []};
    }};
    const portal=load("./portal-invite.ts",{
      "./db":{...await import("./db"),tx:(_user:string,run:(c:typeof client)=>Promise<unknown>)=>run(client)},
    }) as typeof import("./portal-invite");
    await assert.rejects(portal.issuePortalInvite(session,{kind:"tenant",contactId,pageId:leaseId,leaseId,qrInviteId},"https://example.com"),
      {key:"errors.portalRenew"});
    assert.ok(queries.some(q=>q.includes("FROM invitations") && q.includes("FOR UPDATE")));
    assert.ok(!queries.some(q=>/portal_invite_secrets|INSERT INTO|UPDATE invitations/.test(q)));
  }
});

test("MGT-177-AC9 the corrected room tenant has no waiting lead; the notice leads to the page's one invite card", async () => {
  const data = {state:"ready" as const,id:contactId,name:"Fixture",lease:{state:"ready" as const,leases:[]},
    contact:{phone:view.phone,email:intent.email,lineLinked:false,phoneHistory:true as const},
    invite:{targetId:randomUUID(),place:"Unit",data:{state:"none" as const}}};
  {
    const controls=load("../components/tenant-directory-edit.tsx",{"./owner-contact":load("../components/owner-contact.tsx",{})});
    const overview=load("../components/v3/m/tenants/tenant-overview.tsx",{
      "../../../tenant-directory-edit":controls,
      "../../../../server/tenant-directory-edit":{directoryContactEditView:async()=>({...view,email:intent.email,withdrawn:true,inviteHref:`/m/rooms/${data.invite.targetId}`})},
      "../invite-card":{InviteCardV3:({targetId}:{targetId:string})=><button type="button">{targetId}</button>},
    }) as typeof import("../components/v3/m/tenants/tenant-overview");
    const editor=await overview.tenantEditor(session,contactId);
    const html=renderToStaticMarkup(<overview.TenantOverviewView data={data} editor={editor} id={contactId}/>);
    assert.doesNotMatch(html,/已受邀|等待加入|data-state="pending"/);
    assert.ok(html.includes(saved) && html.includes('href="#tenant-invite">邀請租客</a>'));
    assert.equal(html.split(`<button type="button">${data.invite.targetId}</button>`).length,2);
    assert.ok(html.indexOf('id="tenant-invite"')<html.indexOf('data-overview-section="contact"'));
    assert.ok(!html.includes(view.email));
  }
});

// MGT-177-AC9 frames 4–5. The directory API selects the stricter policy server-side.
test("MGT-177-AC9 3.0 rejects even a name-only save after joining, independent of pending rows; 2.0 and receipts survive", async () => {
  for (const count of [0,1]) {
    const r = record({joined:true,count});
    assert.equal((await r.directory.directoryContactEditView(session,contactId,"v3")).state,"recovery_only");
    const rename = {...intent,email:view.email,name:"Renamed"};
    r.sql.length=0;
    assert.deepEqual(await r.directory.editDirectoryContact(session,rename,"v3"),{status:"joined"});
    assert.match(r.sql.join(" "),/BEGIN .*b015_edit_view.*pg_try_advisory_xact_lock.*mgt172_contact_joined.*ROLLBACK$/);
    assert.ok(!r.sql.some(q=>q.includes("b015_edit_contact")));
    assert.deepEqual(await r.directory.editDirectoryContact(session,rename),r.receipt);
  }
  const replay = record({joined:true,replay:true});
  assert.deepEqual(await replay.directory.editDirectoryContact(session,intent,"v3"),replay.receipt);
  assert.equal(replay.revoked.length,0);
});

test("MGT-177-AC9 the same JSON edit uses the server's page version, including when no invitation exists",async()=>{
  for(const [v3,dialog] of [[true,false],[false,false],[false,true]]){
    const r=record({joined:true,count:0});
    const route=load("../app/api/tenant-directory/edit/route.ts",{
      "@/server/consent-gate":{requireCurrentConsent:async()=>null},
      "@/server/session":{getSession:async()=>session},
      "@/server/brand-v3":{brandV3ReadForOrg:async(id:string)=>{assert.equal(id,orgId);return v3;}},
      "@/server/tenant-directory-edit":r.directory,
    }) as typeof import("../app/api/tenant-directory/edit/route");
    const {requestId,expected,name,email,phone}=intent;
    const response=await route.POST(new Request("https://example.com/api/tenant-directory/edit",{
      method:"POST",headers:{host:"example.com",origin:"https://example.com","content-type":"application/json",...(dialog?{"X-Tenant-Editor":"v3"}:{})},
      body:JSON.stringify({mode:"edit",contactId,requestId,expected,name,email,phone}),
    }));
    assert.deepEqual(await response.json(),v3||dialog?{status:"joined"}:r.receipt);
  }
});

test("MGT-177-AC9 / MGT-160-AC10 the dialog withdraws the shared owner's invitation or rolls back for its signing",async()=>{
  for(const role of ["admin","manager"] as const) for(const failure of [undefined,signing]){
    const r=record({owner:true,kind:"owner",failure});
    const result=await r.directory.editDirectoryContact({...session,role},intent,"v3");
    assert.match(r.sql.join(" "),/mgt172_contact_joined.*b015_edit_contact.*UPDATE invitations/);
    assert.ok(r.reasons.includes("owner_contact_corrected"));
    if(failure){
      assert.deepEqual(result,{status:"signing_open",error:role==="admin"?"errors.ownerSigningOpen":"errors.ownerSigningOpenAskAdmin"});
      assert.equal(r.sql.at(-1),"ROLLBACK");
    }else{
      assert.deepEqual(result,r.receipt);
      assert.deepEqual(r.revoked,[r.pending[0].id]);
    }
  }
});

test("MGT-177-AC9 current custom-role denial hides the editor and rolls back a shared owner withdrawal",async()=>{
  const actor:Session={...session,customRole:{orgId,userId:session.userId,sessionId:session.sessionId,
    nativeRole:session.role,keys:["props.view","tenants.contact","props.edit"],photos:false,audit:false}};
  for(const deny of ["tenants.contact","props.edit"]){
    const r=record({owner:true,kind:"owner",deny});
    const data=await r.directory.directoryContactEditView(actor,contactId,"v3");
    assert.equal(data.state,deny==="tenants.contact"?"unavailable":"enabled");
    assert.deepEqual(await r.directory.editDirectoryContact(actor,intent,"v3"),{status:"unavailable"});
    assert.equal(r.sql.at(-1),"ROLLBACK");
    assert.equal(r.sql.some(q=>q.includes("b015_edit_contact")),deny==="props.edit");
  }
});

const title="編輯公司聯絡資料";
const tenantPath="../components/v3/m/tenants/";
test("MGT-177-AC9 both contact cards use directory access independently of history, without joined, OFF or denied links",async()=>{
  for(const plain of [false,true]) for(const history of [false,true]) for(const access of ["allowed","joined","disabled","denied","masked"]){
    const allowed=access==="allowed";
    const calls:string[]=[];
    const overview=load(tenantPath+"tenant-overview.tsx",{
      "../../../../server/tenant-directory-edit":{directoryContactEditView:async(_:Session,id:string,page:string)=>{
        calls.push(page);
        if(access==="denied")throw new Error("permission denied");
        return allowed?{...view,contactId:id}:{state:access==="joined"?"recovery_only":"disabled"};
      }},
    });
    const contact={phone:view.phone,email:view.email,lineLinked:false,phoneHistory:history};
    const base={state:"ready",id:contactId,name:view.name};
    const page=load(tenantPath+"tenant-one-page.tsx",{
      "./tenant-overview":overview,
      "../../../../server/b3-tenant-one":{
        tenantOverview:async()=>plain?{state:"off"}:{...base,contact:access==="masked"?undefined:contact},
        brandTenantOne:async()=>({...base,...contact,canViewContact:access!=="masked",mobileRequired:true,leases:[{id:randomUUID(),place:"Unit",status:"active"}]}),
      },
    }) as typeof import("../components/v3/m/tenants/tenant-one-page");
    const html=renderToStaticMarkup(await page.TenantOneV3Page({session,id:contactId}));
    assert.deepEqual(calls,access==="masked"?[]:["v3"]);
    const card=html.split(plain?'aria-labelledby="tenant-contact-title"':'data-overview-section="contact"')[1]?.split("</section>")[0]??"";
    assert.equal(card.includes('aria-haspopup="dialog"'),allowed);
    assert.equal(html.includes(title),allowed);
    assert.doesNotMatch(html,/data-testid="directory-editor"/);
    if(allowed){
      assert.doesNotMatch(html,/驗證碼/);
      assert.match(html,/href="\/brand\/v3\/invite-card.css"/);
      if(plain){
        const english=renderToStaticMarkup(await page.TenantOneV3Page({session:{...session,locale:"en"},id:contactId}));
        assert.match(english,/data-testid="v3-tenant-one"/);
        assert.doesNotMatch(english,/v3-tenant-overview|編輯公司聯絡資料/);
      }
    }
  }
});

function dialogFixture(responses:string[], overrides:Partial<typeof view>&{open?:boolean;withdrawn?:boolean}={}){
  const storage=new Map<string,string>(), requests:Record<string,string>[]=[], events:string[]=[];
  const key=`b015-edit:fixture:${contactId}`;
  const state:unknown[]=[],refs:{current:unknown}[]=[],effects:(()=>void)[]=[];
  let cursor=0,ref=0;
  const controls=load("../components/tenant-directory-edit.tsx",{
    react:{...React,useRef:(initial:unknown)=>refs[ref++]??={current:initial},
      useEffect:(fn:()=>void)=>{effects.push(fn);},
      useState:(initial:unknown)=>{
        const i=cursor++;
        if(!(i in state))state[i]=initial;
        return [state[i],(v:unknown)=>{state[i]=v;}];
      }},
  },{
    window:{location:{reload:()=>events.push("reload")}},
    sessionStorage:{getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)},
    fetch:async(_url:string,options:{body:string;headers:Record<string,string>})=>{
      const body=JSON.parse(options.body);
      requests.push(body);
      const outcome=responses.shift();
      if(body.mode==="edit")assert.equal(options.headers["X-Tenant-Editor"],"v3");
      return {ok:true,json:async()=>outcome==="signing_open"?{status:outcome,error:"errors.tenantSigningOpenAskAdmin"}
        :outcome==="joined"||outcome==="unknown"||outcome==="busy"||outcome==="unavailable"?{status:outcome}:{status:"recorded",outcome,request_id:body.requestId}};
    },
  }) as typeof import("../components/tenant-directory-edit");
  const dialog={open:false,showModal(){this.open=true;events.push("open");},close(){this.open=false;events.push("close");}};
  const trigger={focus:()=>events.push("focus")};
  function render(){
    cursor=ref=effects.length=0;
    const element=controls.TenantContactDialog({locale:"zh-TW",contactId,scope:"fixture",view:{...view,open:true,...overrides}});
    const nodes:React.ReactElement<Record<string,unknown>>[]=[];
    function visit(node:React.ReactNode){
      React.Children.forEach(node,child=>{
        if(React.isValidElement<{children?:React.ReactNode}>(child)){
          nodes.push(child);
          visit(child.props.children);
        }
      });
    }
    visit(element);
    const find=(match:(n:typeof nodes[number])=>boolean)=>nodes.find(match)?.props;
    const modal=find(n=>n.type==="dialog"),link=find(n=>n.props["aria-haspopup"]==="dialog");
    const alert=find(n=>n.props.role==="alert" && n.props.tabIndex===-1);
    if(alert?.ref)(alert.ref as {current:unknown}).current={focus:()=>events.push("recovery")};
    if(modal)(modal.ref as {current:unknown}).current=dialog;
    if(link)(link.ref as {current:unknown}).current=trigger;
    const button=(label:string)=>find(n=>n.type==="button"&&n.props.children===label);
    return {
      html:()=>renderToStaticMarkup(element),
      mount:()=>effects[0](),
      update:()=>effects.slice(1).forEach(fn=>fn()),
      click:(label:string)=>(button(label)!.onClick as ()=>void)(),
      cancel:()=>(modal!.onCancel as (event:unknown)=>void)({preventDefault(){}}),
      change:(name:string,value:string)=>(find(n=>n.props.name===name)!.onChange as (e:unknown)=>void)({target:{value}}),
      save:async()=>{
        (find(n=>n.type==="form")!.onSubmit as (e:unknown)=>void)({preventDefault(){}});
        await new Promise(resolve=>setImmediate(resolve));
      },
    };
  }
  function open(){
    render().mount();
    render().click(title);
    render().update();
  }
  return {open,render,requests,storage,key,events};
}

test("MGT-177-AC9 native modal, named fields, shared record, per-field warning, cancel and Escape return focus",()=>{
  const css=readFileSync("public/brand/v3/invite-card.css","utf8");
  assert.match(css,/\.v3-invite-dialog \{[^}]*overflow:auto;[^}]*width:min\(480px,calc\(100% - 32px\)\)/);
  assert.match(css,/\.v3-invite-dialog-actions \{[^}]*flex-wrap:wrap/);
  for(const open of [true,false])for(const shared of ["isOwner","isVendor",null]){
    const f=dialogFixture([],{open,...(shared?{[shared]:true}:{})});
    f.open();
    const html=f.render().html();
    assert.match(html,/<dialog[^>]*class="v3-invite-dialog"[^>]*aria-labelledby="([^"]+)"[^>]*>.*<h2 id="\1">編輯公司聯絡資料<\/h2>/);
    for(const [name,label] of [["name","姓名"],["phone","手機"],["email","Email"]]){
      const id=html.match(new RegExp(`<input[^>]*id="([^"]+)"[^>]*name="${name}"`))?.[1];
      assert.ok(id&&html.includes(`for="${id}">${label}</label>`));
    }
    assert.match(html,/name="name".*name="phone".*name="email".*class="btn pri".*>儲存<\/button>.*>取消<\/button>/);
    assert.equal(html.includes("屋主或服務商資料也使用這筆公司聯絡資料，修改會一併顯示。"),!!shared);
    f.render().change("phone","+1 (202) 555-0101");
    f.render().change("email",view.email.toUpperCase());
    assert.ok(!f.render().html().includes(warning));
    f.render().change("phone","+12025550102");
    assert.equal(f.render().html().split('name="email"')[0].includes(warning),open);
    f.render().change("email",intent.email);
    assert.equal(f.render().html().split(warning).length-1,open?2:0);
    f.render().change("phone",view.phone);
    assert.equal(f.render().html().split('name="email"')[1].includes(warning),open);
    if(open)f.render().cancel();else f.render().click("取消");
    f.render().update();
    assert.deepEqual(f.events,["open","close","focus"]);
    assert.equal(f.requests.length,0);
  }
});

test("MGT-177-AC9 typed values survive confirmed refusals, errors point to the field or form, retry gets a fresh request",async()=>{
  const f=dialogFixture(["signing_open","rejected_email_exists","rejected_invalid","changed"]);
  f.open();
  f.render().change("email",intent.email);
  for(const message of [/原本的邀請仍然可以使用，請儘快處理。/,/name="email".*這個聯絡 Email 已由另一筆租客資料使用。/,/資料格式不符/]){
    await f.render().save();
    const html=f.render().html();
    assert.ok(html.includes(intent.email));
    assert.match(html,message);
    assert.equal(f.storage.has(f.key),false);
    assert.deepEqual(f.events,["open"]);
  }
  f.render().change("phone","123");
  await f.render().save();
  assert.match(f.render().html(),/name="phone".*電話請用國際格式.*name="email"/);
  assert.equal(f.storage.has(f.key),false);
  f.render().change("phone","0912-345-678");
  await f.render().save();
  assert.equal(new Set(f.requests.map(r=>r.requestId)).size,4);
  assert.equal(f.requests.at(-1)?.phone,"+886912345678");
  assert.deepEqual(f.events,["open","reload"]);
  assert.equal(f.storage.get(f.key+":scroll"),f.requests.at(-1)?.requestId);
  for(const [outcome,message] of [["joined","狀態已變更，請重新整理。"],["rejected_conflict","資料已有新版本。請重新載入再編輯。"]]){
    const stale=dialogFixture([outcome]);
    stale.open();
    await stale.render().save();
    assert.ok(stale.render().html().includes(message));
    assert.ok(!stale.storage.has(stale.key));
  }
});

test("MGT-177-AC9 unknown stays recoverable by status or close, ordinary receipts show the existing saved message",async()=>{
  for(const [label,mode] of [["結束待確認請求","close"],["查詢原請求","status"]]){
    const f=dialogFixture(["unknown","changed"]);
    f.open();
    await f.render().save();
    f.render().update();
    const requestId=f.requests[0].requestId;
    assert.equal(f.storage.get(f.key),requestId);
    f.render().click(label);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.requests[1],{mode,contactId,requestId});
    assert.ok(f.events.includes("reload"));
  }
  const f=dialogFixture(["changed"],{open:false});
  f.storage.set(f.key,randomUUID());
  f.render().mount();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(f.render().html(),/公司聯絡資料已更新。/);
  assert.ok(!f.render().html().includes(saved));
});

test("MGT-177-AC9 plain page uses only the current corrected tenant invite; the action rechecks permission, correction and target",async()=>{
  const room=randomUUID(),lease=randomUUID();
  const data={state:"ready",id:contactId,canViewContact:true,name:view.name,leases:[] as {id:string;place:string;status:string}[]};
  const corrected={...view,withdrawn:true,email:intent.email,inviteHref:`/m/rooms/${room}`};
  let writes=0;
  const readers={"../../../../server/invite-card":{tenantPageInviteV3:async(_:Session,id:string,leaseId?:string)=>{
    assert.equal(id,contactId);
    return {data:{state:"none"},...(leaseId?{leaseId}:{targetId:room})};
  }}};
  const projection=load(tenantPath+"overview-data.ts",readers);
  const directory={directoryContactEditView:async()=>corrected};
  const base={tenantOverview:async()=>({state:"off"}),brandTenantOne:async()=>data};
  const actions=load("./auth-actions.ts",{
    "next/headers":{headers:async()=>new Headers({"x-pathname":`/m/tenants/${contactId}`,host:"example.com"})},
    "./consent-gate":{requireCurrentConsent:async()=>{}},
    "./session":{getSession:async()=>session},
    "./b3-tenant-one":base,"./tenant-directory-edit":directory,
    "../components/v3/m/tenants/overview-data":projection,
    "./portal-invite":{issuePortalInvite:async()=>{writes++;return {activated:true,contactId};}},
  }) as typeof import("./auth-actions");
  const area=load("../components/owner-contact.tsx",{react:{...React,useState:()=>[true,()=>{}]}});
  const overview=load(tenantPath+"tenant-overview.tsx",{
    "../../../tenant-directory-edit":load("../components/tenant-directory-edit.tsx",{"./owner-contact":area}),
    "../../../../server/tenant-directory-edit":directory,"./overview-data":projection,"../utilities/property-electricity":{propertyElectricity:async()=>undefined},
    "../invite-card":{InviteCardV3:({targetId,leaseId}:{targetId:string;leaseId:string})=><button type="button">{targetId??leaseId}</button>},
  });
  const page=load(tenantPath+"tenant-one-page.tsx",{
    "./tenant-overview":overview,"../../../../server/b3-tenant-one":base,
    "../../../../server/onboarding-progress":{readSetupStep:async()=>({permissions:[]})},
  }) as typeof import("../components/v3/m/tenants/tenant-one-page");
  for(const target of [{targetId:room},{leaseId:lease}]){
    data.leases=target.leaseId?[{id:lease,place:"Unit",status:"active"}]:[];
    corrected.inviteHref=target.leaseId?`/m/leases/${lease}`:`/m/rooms/${room}`;
    const html=renderToStaticMarkup(await page.TenantOneV3Page({session,id:contactId}));
    assert.ok(html.includes(saved) && html.includes("邀請租客") && html.includes(intent.email));
    assert.ok(html.includes(`<button type="button">${target.targetId??target.leaseId}</button>`));
    const input={kind:"tenant",contactId,pageId:contactId,...target};
    const issue=actions.actionIssuePortalInvite;
    assert.equal((await issue(input)).ok,true);
    for(const patch of [{targetId:randomUUID()},{leaseId:randomUUID()},{rotate:true},{qrInviteId:randomUUID()}])
      assert.equal((await issue({...input,...patch})).ok,false);
    corrected.withdrawn=false;
    assert.equal((await issue(input)).ok,false);
    corrected.withdrawn=true;
    data.canViewContact=false;
    assert.equal((await issue(input)).ok,false);
    data.canViewContact=true;
  }
  assert.equal(writes,2);
});

test("MGT-158-AC19 the owner's link can be copied or shown as a QR on the lease page that hosts the signing",async()=>{
  const lease=randomUUID(),owner=randomUUID();
  let path=`/m/leases/${lease}`;
  const writes:Record<string,unknown>[]=[];
  const actions=load("./auth-actions.ts",{
    "next/headers":{headers:async()=>new Headers({"x-pathname":path,host:"example.com"})},
    "./consent-gate":{requireCurrentConsent:async()=>{}},
    "./session":{getSession:async()=>session},
    "./portal-invite":{issuePortalInvite:async(_:Session,input:Record<string,unknown>)=>{writes.push(input);return {activated:true,contactId:owner};}},
  }) as typeof import("./auth-actions");
  const issue=actions.actionIssuePortalInvite,input={kind:"owner",contactId:owner,pageId:owner};
  assert.equal((await issue({...input,hostLeaseId:lease})).ok,true,"the signer row on the lease page");
  assert.equal(writes[0].signingLeaseId,lease,"a cancelled lease is still refused later on");
  for(const refused of [input,{...input,hostLeaseId:randomUUID()},{...input,pageId:lease,hostLeaseId:lease},{...input,kind:"tenant",hostLeaseId:lease}])
    assert.equal((await issue(refused)).ok,false,"no lease, another lease, another person or another kind");
  path=`/m/owners/${owner}`;
  assert.equal((await issue(input)).ok,true,"the owner's own page works as before");
  assert.equal(writes.length,2);
});

test("MGT-177-AC9 the recovered withdrawal focuses and scrolls the page notice once, until reissued",()=>{
  const events:string[]=[];
  let effect=()=>{};
  const area=load("../components/owner-contact.tsx",{
    react:{...React,useState:()=>[false,()=>{}],useEffect:(fn:()=>void)=>{effect=fn;},useRef:()=>({current:{
      focus:()=>events.push("focus"),scrollIntoView:()=>events.push("scroll"),
    }})},
  }) as typeof import("../components/owner-contact");
  for(const [withdrawn,scroll] of [[true,true],[true,false],[false,false]]){
    const element=<area.OwnerInviteArea kind="tenant" {...view} withdrawn={withdrawn} scroll={scroll} canInvite>Preview</area.OwnerInviteArea>;
    const html=renderToStaticMarkup(element);
    assert.equal(html.includes(saved),withdrawn);
    assert.equal(html.includes("邀請租客"),withdrawn);
    effect();
  }
  assert.deepEqual(events,["focus","scroll"]);
});

test("MGT-177-AC9 focus goes to recovery after an uncertain save, denied edits have a definite refusal",async()=>{
  for(const status of ["busy","unknown","unavailable"]){
    const f=dialogFixture([status],{isOwner:true});
    f.open();
    await f.render().save();
    f.render().update();
    if(status==="unavailable"){
      assert.ok(!f.storage.has(f.key));
      assert.ok(f.render().html().includes(errorText(makeT("zh-TW"),"errors.forbidden")));
    } else assert.deepEqual(f.events,["open","close","recovery"]);
  }
});

test("MGT-177-AC9 a stale inline save tells staff to reload",()=>{
  const values:unknown[]=["editing",null,{status:"joined"}];
  const editor=load("../components/tenant-directory-edit.tsx",{
    react:{...React,useState:(initial:unknown)=>[values.length?values.shift():initial,()=>{}]},
  }) as typeof import("../components/tenant-directory-edit");
  assert.match(renderToStaticMarkup(<editor.TenantDirectoryEditor locale="zh-TW" scope="fixture" contactId={contactId} view={view}/>),/狀態已變更，請重新整理。/);
});

test("MGT-177-AC9 reissue keeps one invite card at the same React position, even without an editor",async()=>{
  for(const enabled of [true,false]){
    let withdrawn=true;
    const directory={directoryContactEditView:async()=>enabled?{...view,withdrawn,open:!withdrawn}
      :withdrawn?{...view,state:"notice",withdrawn}:{state:"disabled"}};
    const Card=()=> <span>Copy</span>;
    const area=load("../components/owner-contact.tsx",{"./locale":{useLocale:()=>"zh-TW",useT:()=>makeT("zh-TW")},
      react:{...React,useState:()=>[true,()=>{}],useRef:()=>({current:null}),useEffect:()=>{}}});
    const controls=load("../components/tenant-directory-edit.tsx",{"./owner-contact":area,
      react:{...React,useState:(v:unknown)=>[v,()=>{}],useRef:()=>({current:null}),useEffect:()=>{}}});
    const page=load(tenantPath+"tenant-overview.tsx",{"../../../tenant-directory-edit":controls,
      "../../../../server/tenant-directory-edit":directory,"../invite-card":{InviteCardV3:Card},
    }) as typeof import("../components/v3/m/tenants/tenant-overview");
    const targetId=randomUUID();
    async function render(){
      const editor=await page.tenantEditor(session,contactId);
      const tree=page.TenantOverviewView({id:contactId,editor,data:{state:"ready",id:contactId,name:view.name,
        contact:{phone:view.phone,email:view.email,lineLinked:false},
        invite:{targetId,place:"Unit",data:withdrawn?{state:"none"}:
          {state:"pending",inviteId:randomUUID(),sentAt:"today",to:"",channel:null,resend:null}}}});
      const html=renderToStaticMarkup(tree);
      assert.equal(html.includes(saved),withdrawn);
      assert.equal(html.includes(title),enabled);
      assert.equal(html.split("<span>Copy</span>").length,2);
      const paths:string[]=[];
      function visit(node:React.ReactNode,path:string){
        React.Children.forEach(node,(n,i)=>{
          if(!React.isValidElement<{children?:React.ReactNode}>(n))return;
          const key=path+"/"+(n.key??i)+":"+(typeof n.type==="function"?n.type.name:String(n.type));
          if(n.type===Card)paths.push(key);
          else if(typeof n.type==="function"){
            if(["Grid","OverviewCard","TenantContactDialog","OwnerInviteArea"].includes(n.type.name))
              visit((n.type as React.FC)(n.props) as React.ReactNode,key);
          } else visit(n.props.children,key);
        });
      }
      visit(tree,"");
      assert.equal(paths.length,1);
      return paths[0];
    }
    const preview=await render();
    withdrawn=false;
    assert.equal(await render(),preview);
  }
});
