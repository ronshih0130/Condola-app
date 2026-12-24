// MGT-160 / PLT-56 S2B-G6; PR-090 a. Raw seeds bypass issuance eligibility.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { describeInvite, provisionAcceptedLogin } from "./auth";
import { query, withClient } from "./db";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { brand, emailJoin, facts, fixture, setup, v3, web, type Fixture } from "./b005-s2b-test-fixture";
// Spec-Change: test isolation — b005-s2b fixture restores org flags/settings; b029 pins brand_v3 OFF for the legacy paper path (B029 order pollution).
let cleanup: () => Promise<void>;
test.before(async()=>{ cleanup=await setup(); });
test.after(async()=>{ await cleanup?.(); });

// Spec-Change: PLT-81-AC1 — at a 3.0 company the first step closes an ineligible invitation, and no mail goes out. The code
// for `join` is fetched while the invitation is still good, so its refusal is about the invitation, in both versions.
const closed={kind:"refused",closed:true};
const mutations: Record<string,(f:Fixture)=>Promise<unknown>> = {
  archive:f=>query("UPDATE contacts SET archived_at=now() WHERE id=$1",[f.contact]),
  notTenant:f=>query("UPDATE contacts SET is_tenant=false WHERE id=$1",[f.contact]),
  occupant:f=>query("UPDATE lease_parties SET role='occupant' WHERE contact_id=$1",[f.contact]),
  guarantor:f=>query("UPDATE lease_parties SET role='guarantor' WHERE contact_id=$1",[f.contact]),
  deleted:f=>query("DELETE FROM lease_parties WHERE contact_id=$1",[f.contact]),
  wrongLease:async f=>{ const id=(await query("SELECT id FROM leases WHERE org_id=$1 AND id<>$2 LIMIT 1",[ORG_ID,f.lease])).rows[0].id; await query("UPDATE invitations SET lease_id=$2 WHERE id=$1",[f.id,id]); },
};
// Spec-Change: MGT-172 (tenant invitations always carry exactly one target)
async function preLeaseTarget(f: Fixture) {
  const property = randomUUID(), unit = randomUUID(), room = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'S2B synthetic','TW','TWD','Asia/Taipei')",[property,ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')",[unit,ORG_ID,property]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')",[room,ORG_ID,unit]);
  await query("DELETE FROM lease_parties WHERE contact_id=$1",[f.contact]);
  await query("UPDATE invitations SET lease_id=NULL,target_room_id=$2 WHERE id=$1",[f.id,room]);
}
async function roomFlag(on: boolean) {
  await query("UPDATE platform_settings SET value=$1 WHERE key='room_invite_v1'",[{enabled:on,allowed_org_ids:on?[ORG_ID]:[]}]);
  await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('room_invite_v1',$2::boolean) WHERE id=$1",[ORG_ID,on]);
}
for(const version of [false,true]) {
  test(`MGT-160 PLT-56 S2B-G6 ${version?"v3":"v2"} tenant nullLease: MGT-172 AC2 OFF denies, ON joins`,async()=>{
    await brand(version);
    await roomFlag(false);
    const f=await fixture(), join=await emailJoin(f); await preLeaseTarget(f);
    const before=await facts(f);
    assert.equal((await describeInvite(f.token)).state,"ready","P3 keeps ready presentation");
    assert.deepEqual(await join(),{ok:false,error:"invalid",kind:"tenant"});
    assert.deepEqual(await facts(f),before,"OFF refusal is write-free");
    if(version) {
      assert.deepEqual(await v3(f),closed);
      assert.deepEqual(await facts(f),before,"v3 OFF refusal is write-free");
    }
    try {
      await roomFlag(true);
      if(version) assert.equal((await v3(f)).kind,"session");
      else assert.equal((await web(f)).ok,true);
      const joined=await facts(f);
      assert.equal(joined.invitation.status,"accepted");
      assert.ok(joined.contact.user_id);
      assert.equal(joined.invitation.lease_id,null);
      assert.equal(joined.secrets,0);
      assert.equal((await query("SELECT count(*)::int AS n FROM lease_parties WHERE contact_id=$1",[f.contact])).rows[0].n,0);
    } finally { await roomFlag(false); }
  });
  for(const [name,mutate] of Object.entries(mutations)) test(`MGT-160 PLT-56 S2B-G6 ${version?"v3":"v2"} tenant ${name}`,async()=>{
    await brand(version);
    const f=await fixture(), join=await emailJoin(f); await mutate(f);
    const before=await facts(f);
    assert.equal((await describeInvite(f.token)).state,"ready","P3 keeps ready presentation");
    assert.deepEqual(await join(),{ok:false,error:"invalid",kind:"tenant"});
    assert.deepEqual(await facts(f),before,"G6 refusal is write-free");
    if(version) {
      assert.deepEqual(await v3(f),closed);
      assert.deepEqual(await facts(f),before,"v3 refusal creates no consent/session");
    }
  });
  for(const kind of ["owner","tenant"] as const) test(`MGT-160 PLT-56 S2B-G6 ${version?"v3":"v2"} eligible ${kind}`,async()=>{
    await brand(version); const f=await fixture(kind);
    if(version) assert.equal((await v3(f)).kind,"session");
    else assert.equal((await web(f)).ok,true);
    const after=await facts(f);
    assert.equal(after.invitation.status,"accepted"); assert.ok(after.contact.user_id); assert.equal(after.secrets,0);
  });
  for(const mutation of ["archived_at=now()","is_owner=false"]) test(`MGT-160 PLT-56 S2B-G6 ${version?"v3":"v2"} owner ${mutation}`,async()=>{
    await brand(version); const f=await fixture("owner"), join=await emailJoin(f);
    await query(`UPDATE contacts SET ${mutation} WHERE id=$1`,[f.contact]);
    const before=await facts(f);
    assert.deepEqual(await join(),{ok:false,error:"invalid",kind:"owner"});
    if(version) assert.deepEqual(await v3(f),closed);
    assert.deepEqual(await facts(f),before);
  });
}
test("MGT-160 PLT-56 S2B-G6 weak/account/auth precedence and v3 admission",async()=>{
  await brand(false); // Establish a known flag state before the refusal baseline.
  const f=await fixture(); await mutations.archive(f); const before=await facts(f);
  assert.deepEqual(await web(f,"weak"),{ok:false,error:"weak",kind:"tenant"});
  assert.deepEqual(await facts(f),before,"weak refusal is write-free");
  assert.deepEqual(await web(f,"WrongPassword903","another@local.test"),{ok:false,error:"invalid",kind:"tenant"});
  assert.deepEqual(await facts(f),before);
  // Fixture flag writes have their own existing organizations/update audit.
  // Account for exactly those rows, then keep every request snapshot strict.
  for(const on of [true,false]) {
    const auditId=(await query("SELECT coalesce(max(id),0)::text AS id FROM audit_log")).rows[0].id;
    const prior=await facts(f);
    await brand(on);
    assert.deepEqual((await query("SELECT table_name,action,row_id,changed_cols FROM audit_log WHERE id>$1 ORDER BY id",[auditId])).rows,
      [{table_name:"organizations",action:"update",row_id:ORG_ID,changed_cols:["feature_flags"]}]);
    const ready=await facts(f);
    assert.deepEqual(ready,{...prior,audits:prior.audits+1},"only the fixture flag audit changes");
    assert.deepEqual(await v3(f),closed);
    assert.deepEqual(await facts(f),ready,"v3 refusal is write-free");
  }
});
test("MGT-160 PLT-56 S2B-G6 revoked expired and locked precedence",async()=>{
  for(const state of ["revoked","expired","locked"] as const) {
    const f=await fixture(); await mutations.archive(f);
    if(state==="revoked") await query("UPDATE invitations SET status='revoked' WHERE id=$1",[f.id]);
    if(state==="expired") await query("UPDATE invitations SET expires_at=now()-interval '1 second' WHERE id=$1",[f.id]);
    if(state==="locked") await query(`INSERT INTO portal_invite_attempts(ip,failed_count,locked_until) SELECT 'token:'||code_hash,8,now()+interval '1 hour' FROM invitations WHERE id=$1`,[f.id]);
    const result=await web(f,"weak"); assert.equal(result.ok,false); if(!result.ok) assert.equal(result.error,state);
  }
});
test("MGT-160 PLT-56 S2B-G6 primary party admitted without lease-status restriction",async()=>{
  const f=await fixture();
  // Use a new lease party primary slot by temporarily demoting the fixture lease's existing primary.
  await query("UPDATE lease_parties SET role='co_tenant' WHERE lease_id=$1 AND role='primary'",[f.lease]);
  try {
    await query("UPDATE lease_parties SET role='primary' WHERE contact_id=$1",[f.contact]);
    assert.equal((await web(f)).ok,true);
  } finally {
    await query("UPDATE lease_parties SET role='co_tenant' WHERE contact_id=$1",[f.contact]);
    await query(`UPDATE lease_parties SET role='primary' WHERE lease_id=$1 AND contact_id IN (SELECT id FROM contacts WHERE org_id=$2 AND user_id=$3)`,[f.lease,ORG_ID,USERS.tenant]);
  }
});

test("MGT-160 PLT-56 S2B-G6 cross-org scope blocked by composite FKs",async()=>{
  const f=await fixture();
  await assert.rejects(query("UPDATE lease_parties SET org_id=$2 WHERE contact_id=$1",[f.contact,ORG2_ID]),{code:"23503"});
  await assert.rejects(query("UPDATE invitations SET org_id=$2 WHERE id=$1",[f.id,ORG2_ID]),{code:"23503"});
});

test("MGT-160 PLT-56 S2B-G6 ineligible login precedes actual wrong password",async()=>{
  const f=await fixture();
  const user=await withClient(async c=>{
    await c.query("BEGIN");
    try {const user=await provisionAcceptedLogin(c,{email:f.email,name:"S2b",phone:null,password:"CorrectLocalPass903"});await c.query("COMMIT");return user;}
    catch(e) {await c.query("ROLLBACK");throw e;}
  });
  await query("UPDATE contacts SET user_id=$2,archived_at=now() WHERE id=$1",[f.contact,user]);
  const before=await facts(f);
  assert.deepEqual(await web(f,"WrongLocalPass903"),{ok:false,error:"invalid",kind:"tenant"});
  assert.deepEqual(await facts(f),before);
});

test("#324 co-tenant opt-in OFF: web accept leaves the synthetic invite and contact unchanged", async () => {
  await brand(true);
  const f = await fixture(), join = await emailJoin(f);
  await query(`UPDATE organizations SET feature_flags=feature_flags-'cotenant_portal_invite' WHERE id=$1`, [ORG_ID]);
  try {
    const before = await facts(f);
    assert.deepEqual(await join(), { ok:false,error:"invalid",kind:"tenant" });
    assert.deepEqual(await facts(f), before);
  } finally {
    await query(`UPDATE organizations SET feature_flags=feature_flags || '{"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  }
});
