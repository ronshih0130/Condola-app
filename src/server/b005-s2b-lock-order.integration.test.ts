// MGT-160 / PLT-56 S2B-LOCK / S2B-G6. Observer-held row/table locks are the
// barriers; pg_locks + pg_blocking_pids prove each acquisition before release.
import assert from "node:assert/strict";
import test from "node:test";
import { describeInvite } from "./auth";
import { customRolesEnabledOn, resolveCustomRoleSession } from "./b017-custom-role-governance";
import { createLease, createProperty } from "./domain";
import { ORG_ID } from "./ids";
import { query, withClient } from "./db";
import { lockPortalContact } from "./portal-invite";
import { blocked, brand, emailJoin, facts, fixture, gone, issue, line, pid, setup, staff, web } from "./b005-s2b-test-fixture";
// Spec-Change: test isolation — b005-s2b fixture restores org flags/settings; b029 pins brand_v3 OFF for the legacy paper path (B029 order pollution).
let cleanup:()=>Promise<void>;
/** Stops a join with LINE in the transaction that joins. Before it, a short one asks whether the account needs a code from
 * the mail, and lets go of the contact again; making the account comes only after that. */
const LINE_JOINS={hold:"LOCK TABLE auth.users IN SHARE MODE",at:/INSERT INTO auth.users|app.provision_portal_user/};
test.before(async()=>{cleanup=await setup();});
test.after(async()=>{ await cleanup?.(); });

for(const mode of ["web","LINE"] as const) for(const first of ["accept","issue"] as const) for(const rotate of [false,true]) {
  test(`MGT-160 PLT-56 S2B-LOCK ${mode} ${first} first ${rotate?"rotate":"reuse"}`,async()=>{
    const f=await fixture(), l=mode==="LINE"?await line(f):null, join=await emailJoin(f);
    const accepting=()=>l?l.run():join();
    const seen:number[]=[];
    await withClient(async observer=>{
      await observer.query("BEGIN");
      // Contact barrier lets the first operation hold its advisory+invitation prefix.
      const joinsByLine=mode==="LINE"&&first==="accept";
      if(joinsByLine) await observer.query(LINE_JOINS.hold);
      else await observer.query("SELECT id FROM contacts WHERE id=$1 FOR NO KEY UPDATE",[f.contact]);
      const holder=await pid(observer), tasks:Promise<unknown>[]=[];
      try {
        const a=first==="accept"?accepting():issue(f,rotate); tasks.push(a);
        const firstPid=await blocked(holder,joinsByLine?LINE_JOINS.at:/FROM contacts/); seen.push(firstPid);
        const b=first==="accept"?issue(f,rotate):accepting(); tasks.push(b);
        const secondPid=await blocked(firstPid,/pg_advisory_xact_lock/); seen.push(secondPid);
        await observer.query("COMMIT");
        const ar=await a, br=await b;
        const accepted=first==="accept"?ar:br, issued=first==="issue"?ar:br;
        assert.ok(typeof issued==="object" && issued!==null && "activated" in issued);
        if(first==="accept") {
          // Spec-Change: PLT-59-AC10, whoever joins with LINE has no password, and "activated" asks for one.
          assert.equal(issued.activated,mode==="web");
          if(mode==="LINE") assert.equal(accepted,200); else assert.ok(typeof accepted==="object" && accepted!==null && "ok" in accepted && accepted.ok);
        } else {
          assert.equal(issued.activated,false);
          if(mode==="LINE") assert.equal(accepted,rotate?404:200);
          else if(rotate) assert.deepEqual(accepted,{ok:false,error:"invalid",kind:"tenant"});
          else assert.ok(typeof accepted==="object" && accepted!==null && "ok" in accepted && accepted.ok);
        }
        const current=await facts(f);
        assert.equal(current.invitation.status,first==="issue"&&rotate?"revoked":"accepted");
        if(first==="issue"&&rotate) {
          assert.equal(current.contact.user_id,null);
          if(l) {
            const flow=(await query("SELECT consumed_at,verified_hash FROM app.b033_line_flows WHERE flow_hash=encode(digest($1,'sha256'),'hex')",[l.flow])).rows[0];
            assert.equal(flow.consumed_at,null); assert.equal(flow.verified_hash,null);
          }
        }
      } finally {await observer.query("ROLLBACK"); await Promise.allSettled(tasks);}
    });
    await gone(seen);
  });
}

test("MGT-160 PLT-56 S2B-LOCK rotation before describe is revoked",async()=>{
  const f=await fixture(); await issue(f);
  assert.equal((await describeInvite(f.token)).state,"revoked");
  assert.deepEqual(await web(f),{ok:false,error:"revoked",kind:"tenant"});
});
test("MGT-160 PLT-56 S2B-LOCK rotation after pending read is invalid",async()=>{
  const f=await fixture(), join=await emailJoin(f);
  await withClient(async observer=>{
    await observer.query("BEGIN"); await lockPortalContact(observer,f.contact);
    const tasks:Promise<unknown>[]=[];
    try {
      const accepting=join(); tasks.push(accepting);
      await blocked(await pid(observer),/pg_advisory_xact_lock/);
      // Same writer effect in observer transaction, after proven discovery. Public
      // rotate writer interleavings are separately covered in the matrix above.
      await observer.query("UPDATE invitations SET status='revoked' WHERE id=$1",[f.id]);
      await observer.query("COMMIT");
      assert.deepEqual(await accepting,{ok:false,error:"invalid",kind:"tenant"});
    } finally {await observer.query("ROLLBACK"); await Promise.allSettled(tasks);}
  });
});

const mutations = {
  archive: {kind:"tenant",sql:"UPDATE contacts SET archived_at=now() WHERE id=$1",party:false},
  demote: {kind:"tenant",sql:"UPDATE lease_parties SET role='occupant' WHERE contact_id=$1",party:true},
  delete: {kind:"tenant",sql:"DELETE FROM lease_parties WHERE contact_id=$1",party:true},
  ownerArchive: {kind:"owner",sql:"UPDATE contacts SET archived_at=now() WHERE id=$1",party:false},
  ownerRole: {kind:"owner",sql:"UPDATE contacts SET is_owner=false WHERE id=$1",party:false},
} as const;
// Only a tenant joins with LINE (line-join-accounts).
for(const v3 of [false,true]) for(const mode of ["web","LINE"] as const) for(const [name,m] of Object.entries(mutations).filter(([,m])=>mode==="web"||m.kind==="tenant")) {
  for(const first of ["mutation","accept"] as const) test(`MGT-160 PLT-56 S2B-G6 S2B-LOCK ${v3?"v3":"v2"} ${mode} ${name} ${first} first`,async()=>{
    await brand(v3);
    const f=await fixture(m.kind), l=mode==="LINE"?await line(f):null, join=await emailJoin(f);
    const accepting=()=>l?l.run():join(), seen:number[]=[];
    await withClient(async observer=>{
      await observer.query("BEGIN"); const observerPid=await pid(observer), tasks:Promise<unknown>[]=[];
      try {
        if(first==="mutation") {
          // Uncommitted mutation is invisible to the unlocked pending check. Its
          // row lock blocks the authoritative check, which must see it after commit.
          await observer.query(m.sql,[f.contact]);
          const work=accepting(); tasks.push(work);
          seen.push(await blocked(observerPid,m.party?/FROM lease_parties/:/FROM contacts/));
          await observer.query("COMMIT");
          const result=await work;
          if(mode==="LINE") assert.equal(result,404); else assert.deepEqual(result,{ok:false,error:"invalid",kind:f.kind});
          const current=await facts(f);
          assert.equal(current.contact.user_id,null); assert.equal(current.invitation.status,"pending"); assert.equal(current.secrets,1);
        } else {
          // Provisioning needs RowExclusive on auth.users only after contact/party
          // validation; SHARE table lock pauses precisely there, with no app hook.
          await observer.query("LOCK TABLE auth.users IN SHARE MODE");
          const work=accepting(); tasks.push(work);
          const acceptPid=await blocked(observerPid,/INSERT INTO auth.users|app.provision_portal_user/); seen.push(acceptPid);
          const mutation=withClient(async writer=>{
            seen.push(await pid(writer));
            return writer.query(m.sql,[f.contact]);
          }); tasks.push(mutation);
          await blocked(acceptPid,m.party?/lease_parties/:/UPDATE contacts/);
          await observer.query("COMMIT");
          const result=await work; await mutation;
          if(mode==="LINE") assert.equal(result,200); else assert.ok(typeof result==="object"&&result.ok);
          assert.equal((await facts(f)).invitation.status,"accepted");
        }
      } finally {await observer.query("ROLLBACK"); await Promise.allSettled(tasks);}
    });
    await gone(seen);
  });
}

test("MGT-160 PLT-56 S2B-LOCK web versus LINE consumes once",async()=>{
  for(const first of ["web","LINE"] as const) {
    const f=await fixture(), l=await line(f), join=await emailJoin(f);
    await withClient(async observer=>{
      await observer.query("BEGIN");
      if(first==="LINE") await observer.query(LINE_JOINS.hold);
      else await observer.query("SELECT id FROM contacts WHERE id=$1 FOR NO KEY UPDATE",[f.contact]);
      const tasks:Promise<unknown>[]=[];
      try {
        const a=first==="web"?join():l.run(); tasks.push(a);
        const holder=await blocked(await pid(observer),first==="LINE"?LINE_JOINS.at:/FROM contacts/);
        const b=first==="web"?l.run():join(); tasks.push(b);
        await blocked(holder,/pg_advisory_xact_lock/);
        await observer.query("COMMIT");
        const ar=await a,br=await b;
        if(first==="web") { assert.ok(typeof ar==="object"&&ar.ok); assert.equal(br,409); }
        else { assert.equal(ar,200); assert.deepEqual(br,{ok:false,error:"invalid",kind:"tenant"}); }
        assert.equal((await facts(f)).invitation.status,"accepted");
      } finally {await observer.query("ROLLBACK");await Promise.allSettled(tasks);}
    });
  }
});

for(const mode of ["web","LINE","issue"] as const) test(`MGT-160 PLT-56 S2B-LOCK ${mode} bounded timeout rolls back`,async()=>{
  const f=await fixture(), l=mode==="LINE"?await line(f):null, join=await emailJoin(f);
  const before=await facts(f);
  await withClient(async observer=>{
    await observer.query("BEGIN"); await lockPortalContact(observer,f.contact);
    const tasks:Promise<unknown>[]=[];
    try {
      const work=mode==="issue"?issue(f).catch(e=>({error:e.message})):l?l.run():join(); tasks.push(work);
      const worker=await blocked(await pid(observer),/pg_advisory_xact_lock/);
      const result=await work; // Deliberately exceed existing timeout, no sleeps.
      if(mode==="issue") assert.deepEqual(result,{error:"errors.portalTimeout"});
      else if(mode==="LINE") assert.equal(result,503);
      else assert.deepEqual(result,{ok:false,error:"timeout",kind:"tenant"});
      await gone([worker]);
    } finally {await observer.query("ROLLBACK");await Promise.allSettled(tasks);}
  });
  assert.deepEqual(await facts(f),before);
});

for(const kind of ["owner","tenant"] as const) test(`MGT-160 PLT-56 S2B-LOCK other-contact NOWAIT ${kind}`,async()=>{
  const f=await fixture(kind), join=await emailJoin(f), other=await fixture(kind==="owner"?"tenant":"owner");
  const user=await withClient(async c=>{
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE service_role");
    try {const u=(await c.query("SELECT app.provision_portal_user($1,'S2b',NULL) AS id",[f.email])).rows[0].id; await c.query("COMMIT");return u;}
    catch(e) {await c.query("ROLLBACK");throw e;}
  });
  await query("UPDATE contacts SET user_id=$2 WHERE id=ANY($1::uuid[])",[[f.contact,other.contact],user]);
  const before=await facts(f);
  await withClient(async observer=>{
    await observer.query("BEGIN");
    await observer.query("SELECT id FROM contacts WHERE id=$1 FOR UPDATE",[other.contact]);
    try { assert.deepEqual(await join(),{ok:false,error:"timeout",kind}); }
    finally {await observer.query("ROLLBACK");}
  });
  assert.deepEqual(await facts(f),before,"NOWAIT must not first-set password or increment attempts");
});

test("MGT-160 PLT-56 S2B-G6 changed contact binding after pending read is not overwritten",async()=>{
  const f=await fixture("owner"), join=await emailJoin(f);
  await withClient(async observer=>{
    await observer.query("BEGIN"); await lockPortalContact(observer,f.contact);
    const work=join();
    try {
      await blocked(await pid(observer),/pg_advisory_xact_lock/);
      await observer.query("SET LOCAL ROLE service_role");
      const user=(await observer.query("SELECT app.provision_portal_user($1,'S2b',NULL) AS id",[f.email])).rows[0].id;
      await observer.query("RESET ROLE");
      await observer.query("UPDATE contacts SET user_id=$2 WHERE id=$1",[f.contact,user]);
      await observer.query("COMMIT");
      assert.deepEqual(await work,{ok:false,error:"invalid",kind:"owner"});
      assert.equal((await facts(f)).contact.user_id,user);
    } finally {await observer.query("ROLLBACK");await Promise.allSettled([work]);}
  });
});

for(const first of ["callback","accept"] as const) test(`MGT-160 PLT-56 S2B-LOCK LINE ${first} versus OAuth callback`,async()=>{
  const f=await fixture(), l=await line(f), started=await l.start();
  await withClient(async observer=>{
    await observer.query("BEGIN"); await observer.query("SELECT id FROM invitations WHERE id=$1 FOR SHARE",[f.id]);
    const tasks:Promise<unknown>[]=[];
    try {
      const a=first==="callback"?l.callback(started):l.run(true); tasks.push(a);
      const firstPid=await blocked(await pid(observer),/FROM invitations/);
      const b=first==="callback"?l.run(true):l.callback(started); tasks.push(b);
      await blocked(firstPid,/FROM invitations/);
      await observer.query("COMMIT");
      assert.equal(await a,first==="callback"?200:401);
      assert.equal(await b,200);
      assert.equal((await facts(f)).invitation.status,first==="callback"?"accepted":"pending");
    } finally {await observer.query("ROLLBACK");await Promise.allSettled(tasks);}
  });
});

for(const first of ["start","accept"] as const) test(`MGT-160 PLT-56 S2B-LOCK LINE ${first} versus OAuth start`,async()=>{
  const f=await fixture(), l=await line(f);
  await withClient(async observer=>{
    await observer.query("BEGIN");
    if(first==="start") await observer.query("SELECT id FROM app.b033_line_flows WHERE flow_hash=encode(digest($1,'sha256'),'hex') FOR SHARE",[l.flow]);
    else await observer.query("SELECT id FROM contacts WHERE id=$1 FOR NO KEY UPDATE",[f.contact]);
    const tasks:Promise<unknown>[]=[];
    const starting=()=>l.start().then(()=>200).catch(e=>{if(typeof e.status==="number") return e.status;throw e;});
    try {
      const a=first==="start"?starting():l.run();tasks.push(a);
      const firstPid=await blocked(await pid(observer),first==="start"?/b033_line_flows/:/FROM contacts/);
      const b=first==="start"?l.run():starting();tasks.push(b);
      await blocked(firstPid,/b033_line_flows/);
      await observer.query("COMMIT");
      assert.equal(await a,200);assert.equal(await b,first==="start"?400:409);
    } finally {await observer.query("ROLLBACK");await Promise.allSettled(tasks);}
  });
});

for(const first of ["attach","accept"] as const) test(`MGT-160 PLT-56 S2B-LOCK ${first} versus attachPortalUser via createLease`,async()=>{
  const f=await fixture(), join=await emailJoin(f);
  const property=await createProperty(staff,{name:`S2b lock fixture ${first} ${f.contact}`,city:"台北市",district:"大安區",street:"測試路1號",currency:"TWD",ownerMode:"new",ownerName:"S2b owner",ownerEmail:"",ownerPhone:"",canViewTenantPhone:false,unitLabel:"1F",floor:"1",rentalMode:"by_room",rooms:[{label:"A",roomType:"suite",baseRentMajor:10000}]});
  // Duplicate-name replay deliberately returns no rooms; each race needs a new room.
  assert.ok(property.roomIds[0], "createLease fixture requires roomId");
  const attach=()=>createLease(staff,{roomId:property.roomIds[0],tenantContactId:f.contact,tenantName:"",tenantPhone:"",tenantEmail:"",lineUserId:"",startDate:"2030-01-01",endDate:"2030-12-31",rentMajor:10000,depositMonths:2,depositReason:"",dueDay:5,splitMethod:"even",periodStart:"2030-01-01",periodEnd:"2030-02-01",billTotalMajor:null,usageKwh:null,rateMajor:null,rateSource:"bill_average",overrideReason:"",subUsages:[]});
  await withClient(async observer=>{
    await observer.query("BEGIN");await observer.query("LOCK TABLE auth.users IN SHARE MODE");
    const tasks:Promise<unknown>[]=[];
    try {
      const a=first==="attach"?attach():join();tasks.push(a);
      const holder=await blocked(await pid(observer),/app.provision_portal_user/);
      const b=first==="attach"?join():attach();tasks.push(b);
      await blocked(holder,/FROM contacts/);
      await observer.query("COMMIT");
      const ar=await a,br=await b;
      const accepted=first==="attach"?br:ar, created=first==="attach"?ar:br;
      assert.ok("leaseId" in created);
      if(first==="attach") assert.deepEqual(accepted,{ok:false,error:"invalid",kind:"tenant"});
      else assert.ok("ok" in accepted && accepted.ok);
      const state=await facts(f);
      assert.equal(state.contact.user_id,created.tenantUserId);
      assert.equal(state.invitation.status,first==="attach"?"pending":"accepted");
    } finally {await observer.query("ROLLBACK");await Promise.allSettled(tasks);}
  });
});

test("MGT-160 PLT-56 S2B-LOCK issue rechecks revoked staff authority after business wait",async()=>{
  const f=await fixture("owner"), previous=process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST=JSON.stringify([ORG_ID]);
  await query("INSERT INTO platform_settings(key,value) VALUES('custom_roles',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify({enabled:true,allowed_org_ids:[ORG_ID]})]);
  await query("UPDATE organizations SET feature_flags=feature_flags || '{\"custom_roles\":true}'::jsonb WHERE id=$1",[ORG_ID]);
  const before=await facts(f);
  try {
    assert.equal(await withClient(c=>customRolesEnabledOn(c,ORG_ID)),true,"B017 durable admission must be ON");
    assert.ok((await resolveCustomRoleSession(staff)).customRole,"staff must resolve through B017");
    await withClient(async observer=>{
      await observer.query("BEGIN");await observer.query("SELECT id FROM contacts WHERE id=$1 FOR NO KEY UPDATE",[f.contact]);
      const work=issue(f,false).then(()=>"unexpected success",e=>e.message as string);
      try {
        await blocked(await pid(observer),/FROM contacts/);
        assert.equal((await query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL",[staff.sessionId])).rowCount,1,"revoke the active staff session");
        await observer.query("COMMIT");
        assert.equal(await work,"errors.forbidden");
      } finally {await observer.query("ROLLBACK");await Promise.allSettled([work]);}
    });
    assert.deepEqual(await facts(f),before,"reuse refusal must preserve business data");
  } finally {
    await query("UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1",[staff.sessionId]);
    await query("UPDATE platform_settings SET value=$1 WHERE key='custom_roles'",[JSON.stringify({enabled:false,allowed_org_ids:[]})]);
    await query("UPDATE organizations SET feature_flags=feature_flags || '{\"custom_roles\":false}'::jsonb WHERE id=$1",[ORG_ID]);
    if(previous===undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;else process.env.CUSTOM_ROLES_ORG_ALLOWLIST=previous;
  }
});

for(const mode of ["web","LINE"] as const) for(const field of ["contact","hash"] as const) test(`MGT-160 PLT-56 S2B-LOCK ${mode} locked ${field} scope revalidation`,async()=>{
  const kind=mode==="LINE"?"tenant":"owner",f=await fixture(kind),l=mode==="LINE"?await line(f):null,join=await emailJoin(f);
  await withClient(async observer=>{
    await observer.query("BEGIN");await lockPortalContact(observer,f.contact);
    const work=l?l.run():join();
    try {
      await blocked(await pid(observer),/pg_advisory_xact_lock/);
      if(field==="contact") {
        const other=(await observer.query("INSERT INTO contacts(org_id,is_owner,is_tenant,display_name) VALUES($1,$2,NOT $2,'S2b changed scope') RETURNING id",[ORG_ID,kind==="owner"])).rows[0].id;
        await observer.query("UPDATE invitations SET contact_id=$2 WHERE id=$1",[f.id,other]);
      } else await observer.query("UPDATE invitations SET code_hash=encode(digest('changed-'||id::text,'sha256'),'hex') WHERE id=$1",[f.id]);
      await observer.query("COMMIT");
      const result=await work;
      if(mode==="LINE") assert.equal(result,404);else assert.deepEqual(result,{ok:false,error:"invalid",kind});
      const state=await facts(f);assert.equal(state.contact.user_id,null);assert.equal(state.invitation.status,"pending");assert.equal(state.secrets,1);
    } finally {await observer.query("ROLLBACK");await Promise.allSettled([work]);}
  });
});
