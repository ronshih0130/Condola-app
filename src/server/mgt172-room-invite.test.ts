import assert from "node:assert/strict";
import { joinEmailTakenKey } from "./join-email";
import { createHash } from "node:crypto";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { Client } from "pg";
import { PDFDocument } from "pdf-lib";
import ts from "typescript";
import type { Session } from "./types";
import { portalTenantPartyAllowedOn,roomInviteEnabledOn,roomInviteFlagSql,roomInviteTargetSql,roomInviteTargetAllowedOn } from "./portal-tenant-gate";
import { createSigningReceiptOn,createSigningDispatchOutcome,createSigningResult,persistCreateSigningOn,readCreateSigningOn,joinedContactSql } from "./esign/create-signing-state";
import { MailDispatchError3 } from "./esign/mail-v3";
import { EsignDenied, EsignUnavailable } from "./esign/access";
import { pendingPortalInviteConflict } from "./portal-invite";
import { leaseCreateSigningDigest, validateLeaseCreateSigning } from "./esign/create-signing";

const org="10000000-0000-4000-8000-000000000001", id="10000000-0000-4000-8000-000000000002";
const client=(fn:(sql:string,params:unknown[])=>unknown)=>({query:async(sql:string,params:unknown[]=[])=>fn(sql,params)}) as unknown as Pick<Client,"query">;

test("MGT172 flag must be boolean, global allowlist + org override; missing or failed lookup fails closed",async()=>{
  const sql=roomInviteFlagSql("$1::uuid");
  for (const required of ["ro.id=$1::uuid","rs.key='room_invite_v1'","ro.feature_flags->'room_invite_v1'='true'::jsonb",
    "rs.value->'enabled'='true'::jsonb","jsonb_typeof(rs.value->'allowed_org_ids')='array'","rs.value->'allowed_org_ids' @> jsonb_build_array(ro.id::text)"])
    assert.ok(sql.includes(required),required);
  // The switch alone ends room invitations: no date is written into the condition.
  assert.doesNotMatch(sql,/clock_timestamp|now\(\)|current_date|\d{4}-\d{2}-\d{2}/i);
  for(const value of [undefined,null,false,"true",1,true]){
    assert.equal(await roomInviteEnabledOn(client((sql,params)=>{
      assert.match(sql,/SELECT EXISTS/);assert.deepEqual(params,[org]);
      return {rows:value===undefined?[]:[{enabled:value}]};
    }),org),value===true);
  }
  await assert.rejects(roomInviteEnabledOn(client(()=>{throw Error("offline fixture");}),org));
});

test("MGT172 no lease + no persisted invitation evidence retains legacy refusal, and lock flag OFF precedes target read",async()=>{
  assert.equal(await portalTenantPartyAllowedOn(client(()=>assert.fail("unexpected query")),org,null,id),false);
  const calls:string[]=[];
  assert.equal(await roomInviteTargetAllowedOn(client(sql=>{
    calls.push(sql);
    if(sql.includes("AS enabled"))return {rows:[{enabled:false}]};
    if(sql.includes("FOR SHARE"))return {rows:[]};
    assert.fail("business read while OFF");
  }),org,id,id,true),false);
  assert.equal(calls.length,3);
  assert.equal(await portalTenantPartyAllowedOn(client((sql,params)=>{
    assert.deepEqual(params,[org,id,id]);
    assert.match(sql,/i\.org_id=\$1 AND i\.id=\$2 AND i\.contact_id=\$3/);
    assert.match(sql,/i\.kind='tenant' AND i\.status='pending' AND i\.expires_at>clock_timestamp/);
    assert.match(sql,/r\.archived_at IS NULL/);assert.match(sql,/u\.archived_at IS NULL/);
    return {rows:[{}]};
  }),org,null,id,false,undefined,id),true);
});

test("MGT172 signing banner state is conservative for every synchronous outcome and mixed co-tenants",()=>{
  const summary=(states:Parameters<typeof createSigningResult>[2][number]["state"][],joined=0)=>
    createSigningResult(id,joined,states.map(state=>({invitationId:id,state}))).state;
  assert.equal(summary(["accepted"]),"email");
  assert.equal(summary(["link"]),"link");
  assert.equal(summary([],1),"notified");
  assert.equal(summary(["accepted","rejected","link"],1),"send_failed");
  for(const value of ["queued","sending","unknown","paused"] as const) assert.equal(summary(["accepted",value]),"unavailable");
  assert.equal(summary([]),"unavailable");
});

test("MGT172 pre-dispatch refusal settles paused; only dispatch exceptions may be unknown",async()=>{
  let calls=0;
  const dispatch=async()=>{calls++;};
  assert.equal(await createSigningDispatchOutcome(async()=>false,dispatch),"paused");
  assert.equal(await createSigningDispatchOutcome(async()=>{throw new EsignDenied("fixture");},dispatch),"paused");
  assert.equal(calls,0);
  assert.equal(await createSigningDispatchOutcome(async()=>true,dispatch),"accepted");
  assert.equal(calls,1);
  for(const outcome of ["paused","rejected","unknown"] as const)
    assert.equal(await createSigningDispatchOutcome(async()=>true,async()=>{throw new MailDispatchError3(outcome);}),outcome);
  assert.equal(await createSigningDispatchOutcome(async()=>true,async()=>{throw new Error("fixture");}),"unknown");
});

test("MGT172 validates reviewed document, explicit signing pair and co-tenant ids before lease create",async()=>{
  const doc=await PDFDocument.create();doc.addPage();
  const valid={pair:"company_tenant" as const,pdf:new Uint8Array(await doc.save()),foreign:[],coTenantContactIds:[id]};
  assert.equal(await validateLeaseCreateSigning(valid),valid);
  assert.equal(leaseCreateSigningDigest(valid),leaseCreateSigningDigest({...valid,pdf:new Uint8Array(valid.pdf)}));
  assert.notEqual(leaseCreateSigningDigest(valid),leaseCreateSigningDigest({...valid,pair:"owner_tenant"}));
  assert.notEqual(leaseCreateSigningDigest(valid),leaseCreateSigningDigest({...valid,coTenantContactIds:[]}));
  for(const value of [undefined,{...valid,pdf:new Uint8Array()},{...valid,pair:"missing"},{...valid,foreign:["invalid"]},
    {...valid,coTenantContactIds:["invalid"]}]){
    await assert.rejects(validateLeaseCreateSigning(value as Parameters<typeof validateLeaseCreateSigning>[0]),/errors.required/);
  }
});

test("MGT172 receipt is flag-gated, existing request version is reused, and mismatched delivery cardinality is refused",async()=>{
  let calls=0;
  assert.equal(await readCreateSigningOn(client(()=>{
    calls++;return {rows:[{enabled:false}]};
  }),org,id,id),null);
  assert.equal(calls,1);
  const receipt={case_id:id,version_id:id,joined_count:1,input_digest:"a".repeat(64),started_at:new Date(),outcome:"email"};
  calls=0;
  assert.deepEqual(await readCreateSigningOn(client((sql,params)=>{
    calls++;
    if(sql.includes("FOR SHARE"))return {rows:[]};
    if(sql.includes("AS enabled"))return {rows:[{enabled:true}]};
    assert.match(sql,/WHERE org_id=\$1 AND lease_id=\$2 AND request_id=\$3 FOR UPDATE/);
    assert.deepEqual(params,[org,id,id]);return {rows:[receipt]};
  }),org,id,id,true),receipt);
  assert.equal(calls,4);
  for(const counts of [[0],[1,0],[1,1]]){
    const remaining=[...counts];
    let writes=0;
    const result=persistCreateSigningOn(client(sql=>{
      writes++;
      if(sql.includes("UPDATE")){
        assert.match(sql,/version_id IS NULL/);
        assert.match(sql,/started_at IS NOT NULL AND outcome IS NULL/);
      }
      else assert.match(sql,/i\.signing_version_id=\$4 AND i\.status='pending'/);
      return {rowCount:remaining.shift()};
    }),org,id,id,id,id,0,[id]);
    if(counts.length===2 && counts[1]===1)await result;
    else await assert.rejects(result);
    assert.equal(remaining.length,0);
    assert.equal(writes,counts.length);
  }
});

test("MGT172 migration keeps one target, scoped FKs and default-OFF flag; private receipts deny portal clients",()=>{
  const migration=readFileSync("supabase/migrations/20261217090000_mgt172_room_invite.sql","utf8");
  assert.match(migration,/num_nonnulls\(lease_id, target_room_id, target_unit_id\) = 1/);
  for(const name of ["rooms","units"])assert.match(migration,new RegExp(`REFERENCES public\.${name}\\(org_id, id\\)`));
  assert.match(migration,/VALUES \('room_invite_v1','\{"enabled":false,"allowed_org_ids":\[\]\}'::jsonb\)/);
  for(const name of ["mgt172_create_signing","mgt172_invite_delivery"])
    assert.match(migration,new RegExp(`ALTER TABLE app\\.${name} FORCE ROW LEVEL SECURITY`));
  assert.match(migration,/REVOKE ALL ON app\.mgt172_create_signing, app\.mgt172_invite_delivery FROM PUBLIC, anon, authenticated/);
  assert.match(migration,/SET search_path = pg_catalog, pg_temp/);
  assert.match(migration,/started_at timestamptz NOT NULL/);
  assert.match(migration,/CHECK \(\(outcome IS NULL\) = \(settled_at IS NULL\)\)/);
  assert.match(migration,/CHECK \(\(case_id IS NULL\) = \(version_id IS NULL\)\)/);
});

test("MGT172 existing issue entry refuses OFF before entering a business transaction",()=>{
  const issue=readFileSync("src/server/portal-invite.ts","utf8").split("export async function issuePortalInvite")[1];
  const gate=issue.indexOf('if (!enabled) throw new FlowError("errors.required")');
  assert.ok(gate>=0 && gate<issue.indexOf("const issued = await tx"));
});

// CoS OFF parity: the existing B005 DB trace remains the runtime oracle.
// Local source gate pins the complete legacy describe function against b1ebce17.
// Spec-Change: #432 (1124b #319, B-005) re-pins this hash. #432 returns page context only for a ready
// owner/tenant invitation (unavailable states carry state and kind only); the describe SQL and statement
// sequence are unchanged (S1-R04 OFF-parity spec: SQL equal on tenant/owner/revoked/invalid).
test("MGT172 describe retains byte-identical legacy SQL and statement sequence",()=>{
  const auth=readFileSync("src/server/auth.ts","utf8");
  const start=auth.indexOf("async function describeInviteOnce(");
  const end=auth.indexOf("/** Hosted team logins",start);
  assert.ok(start>=0 && end>start);
  // Spec-Change: Hyperdrive staging — statement_timeout is SET LOCAL inside the invite transaction (transaction pooling).
  // Spec-Change: Brand 4.0 — the same SELECT also reads the organization's brand_v4 flag, for looks only.
  assert.equal(createHash("sha256").update(auth.slice(start,end)).digest("hex"),
    "c0971256f8d25209ea9f5292a2843b5f3c14d899856128e2cc348e7707f8ca93");
});

// Spec-Change: MGT-172 — the start is part of the lease commit; no follow-up
// transaction is required to make a lost response non-retryable.
test("MGT172 create receipt reserves the signing attempt in the lease transaction",async()=>{
  let writes=0;
  await createSigningReceiptOn(client((sql,params)=>{
    writes++;
    assert.match(sql,/input_digest,started_at\) VALUES\(\$1,\$2,\$3,\$4,clock_timestamp\(\)\)/);
    assert.deepEqual(params,[org,id,id,"a".repeat(64)]);
    return {rowCount:1};
  }),org,id,id,"a".repeat(64));
  assert.equal(writes,1);
});

test("MGT172 replay adapter only reads the receipt, never starts signing or settles again",async()=>{
  const code=ts.transpileModule(readFileSync("src/server/esign/create-signing.ts","utf8"),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  }).outputText;
  const adapter:Record<string,unknown>={};
  const calls:string[]=[];
  const session={orgId:org} as Session;
  const signing={pair:"company_tenant" as const,pdf:new Uint8Array([1]),foreign:[]};
  const unavailable={state:"unavailable"};
  new Function("require","exports",code)((name:string)=>{
    if(name==="node:crypto")return {createHash};
    if(name==="./create-signing-state")return {deliverCreateSigning:async(_s:Session,l:string,r:string,d:string,replay:boolean)=>{
      calls.push("read");assert.equal(l,id);assert.equal(r,id);assert.equal(d,leaseCreateSigningDigest(signing));assert.equal(replay,true);return unavailable;
    }};
    if(name==="../db")return {svc:()=>assert.fail("replay cannot settle")};
    if(name==="./send3")return {sendSigning3:()=>assert.fail("replay cannot start signing")};
    if(name==="../b017-custom-role-governance")return {guardEffectiveSession:()=>assert.fail("replay admission belongs to reader")};
    return {};
  },adapter);
  const run=adapter.runLeaseCreateSigning as typeof import("./esign/create-signing").runLeaseCreateSigning;
  assert.deepEqual(await run(session,id,id,signing,true),unavailable);
  assert.deepEqual(calls,["read"]);
});

// Spec-Change: MGT-172 — lock/replay ordering and common recovery gate.
test("MGT172 keyed replay precedes optional signing validation; locked OFF aborts before lease write",()=>{
  const domain=readFileSync("src/server/domain.ts","utf8").split("export async function createLease(")[1].split("export async function updateLease(")[0];
  // Spec-Change: PLT-77-AC9 — a lease whose tenant has no login (cancelled join, inviting closed) replays too.
  const replay=domain.indexOf("if (replay) {");
  // Spec-Change: MGT-172 CoS 12/07 — wizard-only prospective tenant flag.
  const validation=domain.indexOf("await validateLeaseCreateSigning(signing, wizardCreate && !tenantContactId)");
  const lock=domain.indexOf("carryRoomInvite = await lockRoomInviteFlagOn");
  const abort=domain.indexOf('if (!carryRoomInvite && signing) throw new FlowError("errors.required")');
  assert.ok(replay>=0&&replay<validation&&validation<lock&&lock<abort&&abort<domain.indexOf("INSERT INTO leases"));
  assert.match(domain,/if \(signing !== undefined\) \{\s*await validateLeaseCreateSigning/);
  const prospective=domain.indexOf("await validateWizardSigning(");
  assert.ok(lock<prospective && prospective<domain.indexOf("await linkTenant(") && prospective<domain.indexOf("INSERT INTO leases"));
});

test("MGT172 Today and locked retry use one unsent-delivery eligibility predicate",()=>{
  const source=readFileSync("src/server/esign/create-signing-state.ts","utf8");
  const predicate=source.split("const retryableDeliverySql = ")[1].split(";")[0];
  assert.match(source,/const STALLED_QUEUED_MINUTES = 10;/);
  assert.match(predicate,/d\.state IN \('rejected','paused'\)/);
  assert.match(predicate,/d\.state='queued' AND cardinality\(d\.attempt_ids\)=0/);
  assert.match(predicate,/d\.updated_at < clock_timestamp\(\) - interval/);
  assert.doesNotMatch(predicate,/'sending'|'unknown'/);
  const claim=source.split("async function claimDelivery(")[1].split("export async function createSigningDispatchOutcome")[0];
  assert.match(claim,/\$3::boolean AND \$\{retryableDeliverySql\}/);
  assert.match(claim,/FOR UPDATE OF d/);
  assert.match(claim,/invitation_id=\$2 AND state=\$4/);
  assert.match(claim,/claimed\.rowCount !== 1/);
  assert.match(source.split("export async function readInviteFailureTurns")[1],/WHERE d\.org_id=\$1 AND \$\{retryableDeliverySql\}/);
});

// Spec-Change: MGT-172 — a still-pending invitation for an independently
// joined contact is no longer actionable; an email mismatch remains visible.
test("MGT172 Today and retry share all live delivery eligibility conditions",()=>{
  const source=readFileSync("src/server/esign/create-signing-state.ts","utf8");
  const live=source.split("const liveDeliverySql = ")[1]?.split(";")[0] ?? "";
  const retry=source.split("const retryableDeliverySql = ")[1].split(";")[0];
  assert.match(live,/i\.status='pending' AND i\.expires_at>clock_timestamp\(\) AND ct\.archived_at IS NULL/);
  assert.match(live,/AND NOT \$\{joinedContactSql\("ct"\)\}/);
  assert.match(live,/v\.status IN \('sent','partially_signed'\) AND coalesce\(v\.state->>'halted',''\)='' AND v\.sign_by>clock_timestamp\(\)/);
  assert.match(retry,/\$\{liveDeliverySql\}/);
  assert.doesNotMatch(live,/\.email/);
  const claim=source.split("async function claimDelivery(")[1].split("export async function createSigningDispatchOutcome")[0];
  const today=source.split("export async function readInviteFailureTurns")[1];
  assert.match(claim,/FROM \$\{deliverySourceSql\}/);
  assert.match(today,/FROM \$\{deliverySourceSql\}/);
  assert.match(claim,/NOT \$3::boolean AND d\.state='queued' AND s\.request_id=\$4 AND \$\{liveDeliverySql\}/);
  assert.match(claim,/if \(!email \|\| email !== inviteStoredEmail\(row\.email\)\) return null;/);
});

// Rule A: exercise the prospective entry with a recording connection, no DB.
// The integration suite proves these reads against PostgreSQL.
test("Rule A checks known invitation conflicts and allows a hand-over before any write",async()=>{
  const code=ts.transpileModule(readFileSync("src/server/esign/send-preflight.ts","utf8"),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  }).outputText;
  const exports:Record<string,unknown>={};
  let available=true, orgAvailable=true;
  const closed=new Set<string>();
  const earlier=new Set<string>();
  new Function("require","exports",code)((name:string)=>{
    if(name==="./access")return {EsignDenied,EsignUnavailable,esignEnabled:()=>available,requireEsign:()=>{},requireManagement:()=>{},
      requireEsignOrganization:async()=>{if(!orgAvailable)throw new EsignUnavailable("E-sign unavailable");}};
    if(name==="../b017-custom-role-governance")return {assertCustomAuthorityOn:async()=>{}};
    if(name==="./self-signer3")return {requireSelfManagingSigner:async()=>{}};
    if(name==="./deadline3")return {signingDeadline3:async()=>{}};
    if(name==="./create-signing-state")return {joinedContactSql};
    if(name==="../portal-invite")return {pendingPortalInviteConflict};
    if(name==="../portal-tenant-gate")return {roomInviteTargetSql};
    if(name==="../b109b-run-split")return {asService:async(_:unknown,fn:()=>Promise<unknown>)=>fn()};
    // PLT-77-AC9: a cancelled join that left something closes inviting that contact.
    if(name==="../join-records")return {reinviteClosedOn:async(_:unknown,o:string,contact:string)=>{assert.equal(o,org);return closed.has(contact);}};
    // PLT-77-AC4: the record still has the Email of a cancelled join.
    if(name==="../join-email")return {joinEmailTakenKey,cancelledEmailOn:async(_:unknown,_org:string,contact:string)=>earlier.has(contact)};
    assert.fail("unexpected preflight dependency");
  },exports);
  const validate=exports.validateWizardSigning as typeof import("./esign/send-preflight").validateWizardSigning;
  const owner="10000000-0000-4000-8000-000000000003",room="10000000-0000-4000-8000-000000000004";
  const session={orgId:org,userId:owner} as Session;
  const input={pair:"owner_tenant" as const,foreign:[],pdf:new Uint8Array([1])};
  const target={propertyId:id,tenantContactId:id,coTenants:[],targetId:room,targetKind:"room" as const};
  for(const mode of ["bound","elsewhere","otherLease","otherRole","handover","joined","none"] as const){
    const c=client((sql,params)=>{
      assert.doesNotMatch(sql,/\b(INSERT|UPDATE|DELETE)\b/i);
      assert.ok(params.includes(org));
      if(sql.includes("org_brand_v3_effective"))return {rows:[{v3:true}]};
      if(sql.includes("FROM property_owners")||sql.includes("FROM contacts")){
        assert.ok(sql.includes(joinedContactSql("c")));
        return {rows:[{id:sql.includes("FROM property_owners")?owner:id,unjoined:mode!=="joined"}]};
      }
      assert.notEqual(mode,"joined","joined parties need no pending invite check");
      if(sql.includes("signing_version_id IS NOT NULL")){
        assert.deepEqual(params,[org,[owner]]);
        return {rowCount:mode==="bound"?1:0};
      }
      if(sql.includes("FROM invitations")){
        assert.deepEqual(params,[org,[id,owner],room,null]);
        assert.ok(sql.includes(roomInviteTargetSql("i")));
        return {rows:mode==="none"?[]:
          [{contact_id:id,kind:mode==="otherRole"?"owner":"tenant",lease_id:mode==="otherLease"?owner:null,handover:mode==="handover"}]};
      }
      assert.fail("unexpected prospective query");
    });
    const result=validate(c,session,input,target);
    if(mode==="bound")await assert.rejects(result,{reason:"Unavailable"});
    else if(["elsewhere","otherLease","otherRole"].includes(mode))await assert.rejects(result,{reason:"Invitation unavailable: errors.portalRenew"});
    else await result;
  }
  for(const contact of [id,owner]){
    closed.clear(); closed.add(contact);
    await assert.rejects(validate(client(sql=>{
      assert.doesNotMatch(sql,/\b(INSERT|UPDATE|DELETE)\b|FROM invitations i/i);
      return {rows:sql.includes("org_brand_v3_effective")?[{v3:true}]:[{id:sql.includes("FROM property_owners")?owner:id,unjoined:true}],rowCount:0};
    }),session,input,target),{reason:"Invitation unavailable: errors.joinInviteClosed"});
  }
  closed.clear();
  for(const [contact,reason] of [[id,"errors.joinEmailTakenTenant"],[owner,"errors.joinEmailTakenOwner"]]){
    earlier.clear(); earlier.add(contact);
    await assert.rejects(validate(client(sql=>{
      assert.doesNotMatch(sql,/\b(INSERT|UPDATE|DELETE)\b|FROM invitations i/i);
      return {rows:sql.includes("org_brand_v3_effective")?[{v3:true}]:[{id:sql.includes("FROM property_owners")?owner:id,unjoined:true}],rowCount:0};
    }),session,input,target),{reason:"Invitation unavailable: "+reason});
  }
  earlier.clear();
  orgAvailable=false;
  await validate(client(()=>assert.fail("org availability OFF must return before reads")),session,input,target);
  available=false;
  await validate(client(()=>assert.fail("availability OFF must return before reads")),session,input,target);
});


test("MGT-160 pending invite scope predicate preserves issuer role, lease, room and rotation semantics",()=>{
  const lease={kind:"tenant",lease_id:id};
  const room={kind:"tenant",lease_id:null,target_room_id:id};
  const unit={kind:"tenant",lease_id:null,target_unit_id:id};
  const owner={kind:"owner",lease_id:null};
  assert.equal(pendingPortalInviteConflict(lease,{kind:"tenant",leaseId:id}),false);
  assert.equal(pendingPortalInviteConflict(lease,{kind:"tenant"}),true);
  assert.equal(pendingPortalInviteConflict(lease,{kind:"tenant",leaseId:org}),true);
  assert.equal(pendingPortalInviteConflict(lease,{kind:"tenant",leaseId:org,rotate:true}),false);
  assert.equal(pendingPortalInviteConflict(owner,{kind:"owner"}),false);
  assert.equal(pendingPortalInviteConflict(owner,{kind:"tenant",leaseId:id}),true);
  for(const pending of [room,unit]){
    assert.equal(pendingPortalInviteConflict(pending,{kind:"tenant",targetId:id}),false);
    assert.equal(pendingPortalInviteConflict(pending,{kind:"tenant",targetId:org,rotate:true}),true);
    assert.equal(pendingPortalInviteConflict(pending,{kind:"tenant",leaseId:id,rotate:true}),true);
    assert.equal(pendingPortalInviteConflict(pending,{kind:"owner",rotate:true}),true);
  }
});
