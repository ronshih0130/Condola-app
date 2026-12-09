import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {resolve} from "node:path";
import ts from "typescript";
import {buildStoredConsent} from "./consent";
import {ORG_ID,USERS} from "./ids";
import type {Session} from "./types";
import type {PermKey} from "./perms";
import type {readMgt175List,ListKind} from "./mgt175-lists";
import {TENANTS_ADMISSION_SQL} from "./b3-tenants";

const session:Session={
  userId:USERS.manager,sessionId:"10000000-0000-4000-8000-000000000001",
  orgId:ORG_ID,liveOrgId:ORG_ID,environment:"live",kind:"staff",role:"manager",
  locale:"zh-TW",calendar:"gregorian",leaseId:null,email:"fixture@example.invalid",name:"Fixture",
  consent:buildStoredConsent("reconsent"),
};
type Connection="tx"|"svc";
type Client={connection:Connection;query:(sql:string)=>Promise<{rows:unknown[]}>};

// Same compile-and-replace adapters pattern as b040-staff-ui.test.ts.
// No real connection is created; the actual reader chooses transactions and
// builds its statement. The mock only supplies metadata and empty snapshots.
function harness({invites,renew,lateManage=true,roomGate=true}:{invites:boolean;renew:boolean;lateManage?:boolean;roomGate?:boolean}){
  const trace:string[]=[];
  const run=(connection:Connection)=>async(_:string,fn:(c:Client)=>Promise<unknown>)=>{
    trace.push(connection);
    return fn({connection,query:async sql=>{
      if(sql===TENANTS_ADMISSION_SQL)return {rows:[{role:"manager",directory:true}]};
      if(sql.startsWith("WITH pins AS"))trace.push(`${connection}:snapshot`);
      else if(sql.startsWith("SELECT set_config"))trace.push(`${connection}:pins`);
      else assert.match(sql,/^SET LOCAL statement_timeout/);
      return {rows:[]};
    }});
  };
  const deps:Record<string,unknown>={
    "./brand-v3":{brandV3ReadForOrg:async()=>true},
    "./brand-v2":{brandV2Enabled:()=>true},
    "./b017-custom-role-governance":{
      guardEffectiveSession:async(s:Session)=>s,
      customAuthorityAllowsOn:async(_c:Client,_s:Session,key:PermKey)=>
        key!=="leases.edit" || !trace.includes("svc") || lateManage,
      withEffectiveAuthority:async(_c:Client,_s:Session,_key:PermKey,fn:()=>Promise<unknown>)=>fn(),
      withEffectiveReadAuthority:async(_c:Client,_s:Session,_key:PermKey,fn:()=>Promise<unknown>)=>fn(),
    },
    "./db":{tx:run("tx"),svc:run("svc")},
    "./record-archive-caller":{assertCurrentArchiveCaller:async()=>{}},
    "./room-invite":{roomInviteEnabledForOrg:async()=>invites,ROOM_INVITE_STATE_SQL:"SELECT 1"},
    "./portal-tenant-gate":{roomInviteEnabledOn:async()=>roomGate},
    "./esign/access":{esignAvailableFor:async()=>false},
    "./b135b-custodian":{custodianSettingsEnabled:async()=>false},
    "./b040-staff-ui":{staffInviteVisible:async()=>false},
    "./b071-renewal-lane":{renewalLane:async()=>renew?"v3":"off"},
    "./b124-lease-end":{leaseEndEnabledForOrg:async()=>false},
    "./b057-daily-ops-flags":{dailyOpsPanelEnabledForOrg:async()=>true,dailyOpsPayConfirmEnabledForOrg:async()=>false},
  };
  const file=resolve("src/server/mgt175-lists.ts");
  const code=ts.transpileModule(readFileSync(file,"utf8"),{compilerOptions:{
    module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true,
  }}).outputText;
  const exports:Record<string,unknown>={},require=createRequire(file);
  new Function("require","exports",code)((name:string)=>name in deps?deps[name]:require(name),exports);
  return {read:exports.readMgt175List as typeof readMgt175List,trace};
}

test("MGT-175 AC6: unrelated gated facts stay on tx; consumed gates use service",async()=>{
  for(const [kind,invites,renew,service] of [
    ["leases",true,false,false],["tenants",false,true,false],
    ["leases",false,true,true],["tenants",true,false,true],
  ] as const){
    const {read,trace}=harness({invites,renew});
    assert.equal((await read(session,kind)).state,"ready",kind);
    assert.deepEqual(trace,service?["tx","svc","svc:pins","svc:snapshot"]:["tx","tx","tx:snapshot"],kind);
  }
});

test("MGT-175 AC6: service probe falls back to tx before any service snapshot when gate/authority disappears",async()=>{
  const kind:ListKind="tenants";
  const positive=harness({invites:true,renew:false});
  assert.equal((await positive.read(session,kind)).state,"ready");
  assert.deepEqual(positive.trace,["tx","svc","svc:pins","svc:snapshot"]);
  for(const options of [{lateManage:false},{roomGate:false}]){
    const {read,trace}=harness({invites:true,renew:false,...options});
    const result=await read(session,kind);
    assert.equal(result.state,"ready");
    if(result.state!=="ready")assert.fail("fallback unavailable");
    assert.equal(result.manage,options.lateManage!==false);
    assert.deepEqual(trace,["tx","svc","tx","tx:snapshot"],JSON.stringify(options));
  }
});
