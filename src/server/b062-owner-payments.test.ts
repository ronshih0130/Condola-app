import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { decideOwnerPayment, validateOwnerPayment } from "./b062-owner-payments";
import { FlowError } from "./errors";
import type { Session } from "./types";

const id="11111111-1111-4111-8111-111111111111";
const version="a".repeat(64);
const owner:Session={kind:"owner",role:null,sessionId:id,userId:id,orgId:id,liveOrgId:id,environment:"live",locale:"en",calendar:"gregorian",email:"",name:"Synthetic",leaseId:null};

test("OWN-38 AC9 validates reason by trimmed Unicode code points; no caller delivery policy",async()=>{
  assert.deepEqual(validateOwnerPayment({paymentId:id,reason:"  🌻  "},"reject"),{ok:true,paymentId:id,reason:"🌻"});
  assert.deepEqual(validateOwnerPayment({paymentId:id,reason:" "},"reject"),{ok:false,reason:"required"});
  assert.equal(validateOwnerPayment({paymentId:id,reason:"🌻".repeat(500)},"reject").ok,true);
  assert.deepEqual(validateOwnerPayment({paymentId:id,reason:"🌻".repeat(501)},"reject"),{ok:false,reason:"too_long"});
  assert.deepEqual(validateOwnerPayment({paymentId:id,version:"wrong"},"confirm"),{ok:false,reason:"changed"});
  const calls:unknown[][]=[];
  assert.deepEqual(await decideOwnerPayment(owner,"reject",{paymentId:id,reason:"  Synthetic ",quiet:false,bell:false},{enabled:async()=>true,reject:async(...args)=>{calls.push(args);}}),{ok:true});
  assert.deepEqual(calls,[[owner,id,"Synthetic"]]);
});

test("OWN-38 AC4/5/8: only P-OWN-E; failures and duplicate are not successes",async()=>{
  for(const s of [{...owner,kind:"tenant" as const},{...owner,kind:"staff" as const,role:"manager" as const},{...owner,needsSandbox:true},{...owner,role:"admin" as const}])
    assert.deepEqual(await decideOwnerPayment(s,"confirm",{paymentId:id,version},{enabled:async()=>assert.fail("non-owner admission")}),{ok:false,reason:"failed"});
  for(const error of [new FlowError("errors.paymentChangedByTenant"),new FlowError("errors.forbidden"),Object.assign(new Error("denied"),{code:"42501"})])
    assert.deepEqual(await decideOwnerPayment(owner,"confirm",{paymentId:id,version},{enabled:async()=>true,confirm:async()=>{throw error;}}),{ok:false,reason:"changed"});
  assert.deepEqual(await decideOwnerPayment(owner,"confirm",{paymentId:id,version},{enabled:async()=>true,confirm:async()=>{throw new FlowError("errors.paymentState");}}),{ok:false,reason:"duplicate"});
  assert.deepEqual(await decideOwnerPayment(owner,"reject",{paymentId:id,reason:"Synthetic"},{enabled:async()=>false,reject:async()=>assert.fail("writer while OFF")}),{ok:false,reason:"failed"});
});

test("OWN-38 AC9 source boundaries: owner mutation cannot enter legacy rejection or delivery producer",()=>{
  const domain=readFileSync("src/server/domain.ts","utf8");
  const reject=domain.slice(domain.indexOf("export async function rejectOwnerPayment"),domain.indexOf("// Property and owner spreadsheets"));
  assert.match(reject,/await mutateQuietPaymentRejection\(/);
  assert.match(reject,/await emitQuietPaymentRejection\(/);
  assert.match(reject,/await finalizePaymentCenter\(/);
  assert.doesNotMatch(reject,/\brejectPayment\(|\bproducePaymentResultEvent\(|\bemitPaymentResult\(/);
  const sql=readFileSync("supabase/migrations/20261230090000_b062_owner_payments.sql","utf8");
  assert.doesNotMatch(sql,/CREATE (?:OR REPLACE )?FUNCTION app\.b010_emit_payment_event\(/);
  assert.match(sql,/GRANT EXECUTE ON FUNCTION app\.b010_emit_quiet_rejection\(uuid,uuid\) TO authenticated;/);
  assert.match(sql,/payment_result_in_app_only/);
  assert.match(sql,/ALTER TABLE app\.b062_rejection_actors ENABLE ROW LEVEL SECURITY/);
  const old=readFileSync("supabase/migrations/20261119120000_b010_review1_fix_forward.sql","utf8");
  assert.match(old,/ctx\.role <> 'owner' OR p_kind='payment_confirmed'/);
  const center=readFileSync("src/server/payment-center-events.ts","utf8");
  assert.match(center,/session\.kind === "owner" && \(action === "confirm" \|\| action === "reject"\)/);
  assert.equal((center.match(/ownerDecision\(session,(?:input\.)?action\)/g)??[]).length,3);
  assert.match(domain,/if \(ownerPreview === undefined\) await producePaymentResultEvent\(c,session,payment\.id\)/);
  assert.match(sql,/ctx\.b062_quiet_confirm_payment=NEW\.id/);
});


test("OWN-38 AC9 M1: an admitted submitted report with no management row is rejected with a null pin",async t=>{
  // Simulated query results only. The integration cases exercise actual bills
  // and SQL admission; this executes the real decision and mutation without a DB.
  const writes:unknown[][]=[];
  let emitted=false;
  t.mock.method(Client.prototype,"connect",async()=>{});
  t.mock.method(Client.prototype,"end",async()=>{});
  t.mock.method(Client.prototype,"query",(async(sql:string,params:unknown[]=[])=>{
    const result=(rows:object[]=[],rowCount=rows.length)=>({rows,rowCount});
    if(sql.includes("app.b062_ready("))return result([{enabled:true}]);
    if(sql.includes("feature_flags -> 'brand_"))return result([{flag:false}]);
    if(sql.includes("app.b062_lock_decision("))return result([{lease_id:id}]);
    if(sql.includes("current_user='authenticated'"))return result([{authenticated:true,owner:false,service:false,jwt:owner.userId}]);
    if(sql.includes("to_regprocedure") || sql.includes("notification_center_v2") || sql.includes("pg_class c JOIN pg_roles"))return result([{ok:true,present:true}]);
    if(sql.includes("app.b010_authorize_owner_payment_confirm("))return result([{lease_id:id}]);
    if(sql.includes("app.b028_center_context(") || sql.includes("app.b010_lock_owner_payment_context("))return result([{enabled:true}]);
    if(sql.includes("SELECT l.id FROM public.leases"))return result([{id}]);
    if(sql.includes("SELECT p.lease_id::text,p.status::text") || sql.includes("SELECT status::text,lease_id::text"))return result([{lease_id:id,status:"submitted"}]);
    if(sql.includes("app.b017_resolve_key("))return result([{outcome:"new"}]);
    if(sql.includes("app.b062_pending_reports("))return result([{report:{id},invoices:[]}]);
    if(sql.includes("WHERE a.report_id = $4::uuid"))return result(); // no open management row
    if(sql.startsWith("UPDATE payments SET status='rejected'")){writes.push(params);return result([],1);}
    if(sql.includes("app.b010_emit_quiet_rejection(")){emitted=true;return result([{id}]);}
    if(sql.includes("SELECT p.payer_contact_id::text AS payer"))return result([{payer:null,principal:null,eligible:false}]);
    if(sql.includes("SELECT b.created_at::text AS at") || sql.includes("INSERT INTO app.b017_occurrences"))return result([{id,at:"2026-12-09T00:00:00Z"}]);
    if(sql.includes("INSERT INTO app.b028_center_events"))return result([{id}]);
    if(/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|RESET|SET|LOCK|SELECT set_config|SELECT id FROM public.organizations)/.test(sql))return result();
    throw Error("Unexpected query in rejection test");
  }) as Client["query"]);
  assert.deepEqual(await decideOwnerPayment(owner,"reject",{paymentId:id,reason:"Synthetic"}),{ok:true});
  assert.deepEqual(writes,[[id,"Synthetic",owner.orgId,null]]);
  assert.equal(emitted,true);
});
