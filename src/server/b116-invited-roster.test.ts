import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { Client } from "pg";
import type { Session } from "./types";
import type { tx } from "./db";
import { TENANTS_ADMISSION_SQL } from "./b3-tenants";
import { B116_PARTY_PREDICATE, INVITED_LIST_SQL, INVITED_SUMMARY_SQL, readInvitedRoster } from "./b116-invited-roster";
const id = (n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const session:Session={kind:"staff",role:"manager",userId:id(1),sessionId:id(2),orgId:id(3),liveOrgId:id(3),environment:"live",locale:"en",calendar:"gregorian",leaseId:null,name:"Synthetic",email:""};
const on={v3:async()=>true,itemGate:async()=>true};
const never:typeof tx=async()=>{assert.fail("unexpected transaction");};
const saved=process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
test.before(()=>{process.env.CUSTOM_ROLES_ORG_ALLOWLIST="";});
test.after(()=>{if(saved===undefined)delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;else process.env.CUSTOM_ROLES_ORG_ALLOWLIST=saved;});
const mock=(handle:(sql:string,args:unknown[])=>unknown[],opts:{role?:string;valid?:boolean;native?:boolean}={}):typeof tx=>async(user,fn,scope,options)=>{
  assert.equal(user,session.userId);assert.deepEqual(scope,{orgId:session.orgId,environment:"live"});assert.deepEqual(options,{isolation:"repeatable read",readOnly:true});
  let step=0;
  return fn({query:async(sql:string,args:unknown[]=[])=>{
    step++;
    if(step===1){assert.equal(sql,"SET LOCAL statement_timeout = '2s'");return{rows:[]};}
    if(step===2){assert.equal(sql,TENANTS_ADMISSION_SQL);assert.deepEqual(args,[session.orgId,session.sessionId,session.userId,session.environment,session.liveOrgId]);return{rows:opts.valid===false?[]:[{role:opts.role??"manager"}]};}
    if(step===3){assert.match(sql,/app\.has_role.*admin,manager/);assert.deepEqual(args,[session.orgId]);return{rows:[{allowed:opts.native!==false}]};}
    return {rows:handle(sql,args)};
  }} as unknown as Client);
};
const row=(n:number)=>({id:id(n),leaseId:id(900),name:`Person ${n}`,place:"Synthetic unit",invitedAt:new Date("2026-12-01T00:00:00Z"),email:"private fixture",phone:"private fixture",token:"private fixture"});
const summary={total:103,waitingOlderThan3d:3,filteredCount:101,malformed:false};

test("B116 absent/false gate is OFF; role and session denial precede business read; lookup failure != empty",async()=>{
  assert.deepEqual(await readInvitedRoster(session,{}, {v3:async()=>assert.fail(),transaction:never}),{state:"off"});
  assert.deepEqual(await readInvitedRoster(session,{}, {...on,v3:async()=>false,itemGate:async()=>assert.fail(),transaction:never}),{state:"off"});
  assert.deepEqual(await readInvitedRoster(session,{}, {...on,itemGate:async()=>false,transaction:never}),{state:"off"});
  assert.deepEqual(await readInvitedRoster(session,{}, {...on,itemGate:async()=>{throw Error("lookup");},transaction:never}),{state:"unavailable"});
  for(const s of [{...session,role:"accountant" as const},{...session,role:"maintenance" as const},{...session,kind:"tenant" as const},{...session,kind:"owner" as const},{...session,needsSandbox:true}])
    assert.deepEqual(await readInvitedRoster(s,{}, {...on,transaction:never}),{state:"forbidden"});
  for(const opts of [{valid:false},{role:"accountant"},{role:"admin"},{native:false}])
    assert.deepEqual(await readInvitedRoster(session,{}, {...on,transaction:mock(()=>assert.fail("business query before admission"),opts)}),{state:"forbidden"});
});

test("B116 one invitation population for total, wait-count and keyset page; strict DTO with no unrelated private facts",async()=>{
  const first=await readInvitedRoster(session,{q:"Person"},{...on,transaction:mock((sql,args)=>{
    if(sql===INVITED_SUMMARY_SQL){assert.deepEqual(args,[session.orgId,"%Person%"]);return [summary];}
    assert.equal(sql,INVITED_LIST_SQL);assert.deepEqual(args,[session.orgId,"%Person%",null,null,51]);return Array.from({length:51},(_,n)=>row(n+10));
  })});
  if(first.state!=="ready")assert.fail("expected ready");assert.equal(first.total,103);assert.equal(first.waitingOlderThan3d,3);assert.equal(first.filteredCount,101);assert.equal(first.rows.length,50);assert.ok(first.nextCursor);
  assert.deepEqual(first.rows[0],{id:id(10),leaseId:id(900),name:"Person 10",place:"Synthetic unit",invitedAt:"2026-12-01T00:00:00.000Z"});
  assert.doesNotMatch(JSON.stringify(first),/private fixture/);
  const second=await readInvitedRoster(session,{q:"Person",cursor:first.nextCursor},{...on,transaction:mock((sql,args)=>{
    if(sql===INVITED_SUMMARY_SQL)return [summary];assert.deepEqual(args,[session.orgId,"%Person%","Person 59",id(59),51]);return Array.from({length:51},(_,n)=>row(n+60));
  })});
  if(second.state!=="ready")assert.fail();assert.ok(second.nextCursor);assert.equal(second.rows.length,50);
  const last=await readInvitedRoster(session,{q:"Person",cursor:second.nextCursor},{...on,transaction:mock((sql,args)=>{
    if(sql===INVITED_SUMMARY_SQL)return [summary];assert.deepEqual(args,[session.orgId,"%Person%","Person 109",id(109),51]);return [row(110)];
  })});
  if(last.state!=="ready")assert.fail();assert.equal(last.nextCursor,null);assert.equal(last.rows.length,1);
  assert.deepEqual(await readInvitedRoster(session,{q:"Other",cursor:first.nextCursor},{...on,transaction:never}),{state:"unavailable"});
  const otherOrg=Buffer.from(JSON.stringify({v:1,org:id(99),q:"Person",name:"X",id:id(60)})).toString("base64url");
  assert.deepEqual(await readInvitedRoster(session,{q:"Person",cursor:otherOrg},{...on,transaction:never}),{state:"unavailable"});
});

test("B116 legitimate zero distinct from malformed/failed data; literal search only",async()=>{
  const zero=await readInvitedRoster(session,{q:"%_\\"},{...on,transaction:mock((sql,args)=>{
    assert.equal(args[1],"%\\%\\_\\\\%");if(sql===INVITED_SUMMARY_SQL)return [{total:0,waitingOlderThan3d:0,filteredCount:0,malformed:false}];return [];
  })});
  assert.deepEqual(zero,{state:"ready",total:0,waitingOlderThan3d:0,filteredCount:0,q:"%_\\",rows:[],nextCursor:null});
  for(const invalid of [{...summary,malformed:true},{...summary,waitingOlderThan3d:104},{...summary,filteredCount:104}])
    assert.deepEqual(await readInvitedRoster(session,{}, {...on,transaction:mock((sql)=>{assert.equal(sql,INVITED_SUMMARY_SQL);return [invalid];})}),{state:"unavailable"});
  assert.deepEqual(await readInvitedRoster(session,{}, {...on,transaction:mock(()=>{throw Error("synthetic read failure");})}),{state:"unavailable"});
  assert.deepEqual(await readInvitedRoster(session,{}, {...on,transaction:mock(sql=>sql===INVITED_SUMMARY_SQL?[summary]:[])}),{state:"unavailable"});
});

test("B116 population SQL matches reviewed #433 non-lock predicate and one current pending invitation, no LINE/contact credentials",()=>{
  const source=readFileSync("src/server/portal-tenant-gate.ts","utf8");
  const party=source.slice(source.lastIndexOf("const result = await c.query("));
  const exact=party.match(/`(SELECT 1 FROM lease_parties lp JOIN organizations o ON o.id=lp.org_id[\s\S]*?)`/);assert.ok(exact?.[1]);
  const fromGate=exact[1].replace("$1","i.org_id").replace("$2","i.lease_id").replace("$3","i.contact_id").replace(/\s+/g," ");
  assert.equal(B116_PARTY_PREDICATE.replace(/\s+/g," "),`EXISTS (${fromGate})`,"keep #433 non-lock party predicate exact");
  const population=INVITED_SUMMARY_SQL.slice(0,INVITED_SUMMARY_SQL.indexOf("\n SELECT (SELECT count"));assert.ok(INVITED_LIST_SQL.startsWith(population));
  for(const p of ["i.status='pending'","i.kind IN ('tenant','owner')","i.expires_at>now()","i.accepted_at IS NULL","i.accepted_by IS NULL","lp.org_id=i.org_id","lp.lease_id=i.lease_id","lp.contact_id=i.contact_id","c.archived_at IS NULL","l.status IN ('draft','pending_signature','active')"])
    assert.ok(population.includes(p),p);
  assert.match(INVITED_SUMMARY_SQL,/"invitedAt" < now\(\) - interval '72 hours'/);assert.doesNotMatch(population,/line_account_links|phone_e164|code_hash|i\.email|c\.legal_name/);
});
