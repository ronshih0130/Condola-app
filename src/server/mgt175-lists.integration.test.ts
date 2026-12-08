/** MGT-175 AC6/AC7: disposable seeded DB, read-only list readers.
 * The existing fixture refuses non-disposable DBs and blocks external HTTP.
 * Do not run this suite in the local no-DB build worktree. */
import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {setup,staff} from "./b005-s2b-test-fixture";
import {query,withClient} from "./db";
import {ORG_ID,ORG2_ID,USERS} from "./ids";
import {insertTestAuthSession} from "./test-auth-session";
import {buildStoredConsent} from "./consent";
import {brandProperty} from "./b3-property";
import {leaseDetail} from "./queries";
import {moneyMonthBills} from "./b3-money-month";
import {leaseInviteCardsV3,tenantPageInviteV3} from "./invite-card";
import {readRoomInviteState} from "./room-invite";
import {hashInviteToken} from "./portal-invite";
import {readMgt175List,MGT175_LIMIT,type ListKind} from "./mgt175-lists";
import {unpaidBalanceMinor} from "../i18n/copy-limits";
import type {Session} from "./types";
import {can} from "./perms";
import {searchRows} from "../components/v3/m/lists/list";

async function actor(orgId:string,userId:string,role:Session["role"]):Promise<Session>{
  return {...staff,orgId,liveOrgId:orgId,userId,role,sessionId:await withClient(c=>insertTestAuthSession(c,userId)),consent:buildStoredConsent("reconsent")};
}
const captured=new Date("2026-12-08T04:00:00Z");
async function fixture(session:Session,withVacant=true){
  const org=session.orgId,property=randomUUID(),unit=randomUUID(),room=randomUUID(),vacant=randomUUID(),contact=randomUUID(),lease=randomUUID();
  await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone,address)
    VALUES($1,$2,'MGT175 synthetic','TW','TWD','Asia/Taipei','{"city":"Synthetic city","street":"Synthetic street"}')`,[property,org]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode,floor) VALUES($1,$2,$3,'U','by_room','3')",[unit,org,property]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')",[room,org,unit]);
  if(withVacant) await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'V','suite')",[vacant,org,unit]);
  const owner=randomUUID();
  await query("INSERT INTO contacts(id,org_id,is_owner,display_name) VALUES($1,$2,true,'MGT175 owner')",[owner,org]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary,effective_from) VALUES($1,$2,$3,true,'2026-01-01')",[org,property,owner]);
  const legalName="MGT175 legal "+contact;
  await query("INSERT INTO contacts(id,org_id,is_tenant,display_name,legal_name,email,phone_e164,locale) VALUES($1,$2,true,'MGT175 tenant',$3,$4,'+886912345678','zh-TW')",[contact,org,legalName,`${contact}@example.invalid`]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,'active','imported','2026-01-01','2027-09-30','TWD',1100000)`,[lease,org,property,unit,room]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[org,lease,contact]);
  await query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,code_hash,status,expires_at,invited_by)
    VALUES($1,'tenant',$2,$3,$4,'pending',clock_timestamp()+interval '1 day',$5)`,[org,contact,lease,hashInviteToken(randomUUID()),session.userId]);
  const invoice=(await query<{id:string}>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status)
    VALUES($1,$2,$3,$4,'TWD','2026-12-01','2026-12-01','open') RETURNING id::text`,[org,property,lease,randomUUID()])).rows[0].id;
  const amount=org===ORG_ID?1100000:1200000;
  await query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Synthetic rent',1,$3::bigint,$3::bigint)`,[org,invoice,amount]);
  return {property,unit,room,vacant,contact,lease,amount,legalName,invoice};
}
async function ready(s:Session,kind:ListKind){
  const result=await readMgt175List(s,kind,captured);
  assert.equal(result.state,"ready",kind);
  if(result.state!=="ready")assert.fail("List unavailable");
  return result;
}
const kinds:ListKind[]=["properties","leases","tenants","units"];
async function withFlagsOff(org:string,keys:string[],run:()=>Promise<void>){
  const original=(await query<{feature_flags:Record<string,unknown>}>("SELECT feature_flags FROM organizations WHERE id=$1",[org])).rows[0].feature_flags;
  try{
    for(const key of keys) await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,false) WHERE id=$1",[org,key]);
    await run();
  }finally{
    await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[org,original]);
  }
}
test("MGT-175 seeded four-list parity, org scope, roles and bounded result",async t=>{
  const cleanup=await setup();
  try{
    const a=await actor(ORG_ID,USERS.admin,"admin"),b=await actor(ORG2_ID,USERS.coastAdmin,"admin");
    for(const key of ["daily_ops_panel","room_invite_v1","tenant_directory_edit"]){
      await query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,{enabled:true,allowed_org_ids:[ORG_ID,ORG2_ID]}]);
      await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=ANY($1::uuid[])",[[ORG_ID,ORG2_ID],key]);
    }
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=ANY($1::uuid[])`,[[ORG_ID,ORG2_ID]]);
    const own=await fixture(a),other=await fixture(b);
    for(const [s,f,foreign] of [[a,own,other],[b,other,own]] as const) {
      const p=await ready(s,"properties"),l=await ready(s,"leases"),ten=await ready(s,"tenants"),u=await ready(s,"units");
      for(const [list,id,otherId] of [[p,f.property,foreign.property],[l,f.lease,foreign.lease],[ten,f.contact,foreign.contact],[u,f.room,foreign.room]] as const){
        assert.ok(list.rows.some(r=>r.id===id));assert.ok(!list.rows.some(r=>r.id===otherId));
      }
      const detail=await brandProperty(s,f.property);assert.equal(detail.state,"ready");
      if(detail.state!=="ready")assert.fail();
      const property=p.rows.find(r=>r.id===f.property)!;
      assert.equal(property.rooms,detail.rows.length);assert.equal(property.occupied,detail.rows.filter(r=>r.leaseStatus==="active").length);
      const lease=await leaseDetail(s,f.lease);assert.ok(lease);
      const listLease=l.rows.find(r=>r.id===f.lease)!;
      assert.equal(listLease.rent,lease.lease.rent);assert.equal(listLease.endDate,lease.lease.end_date);
      assert.equal(listLease.debt,String(unpaidBalanceMinor(lease.invoices)));
      assert.equal(listLease.debt,String(f.amount));assert.equal(listLease.status,"overdue");assert.equal(listLease.turn,"waiting");
      const invite=await tenantPageInviteV3(s,f.contact,f.lease);assert.equal(invite?.data.state,"pending");
      const cards=await leaseInviteCardsV3(s,f.lease);assert.equal(cards?.length,1);
      const tenant=ten.rows.find(r=>r.id===f.contact)!;assert.equal(tenant.joined,false);assert.equal(tenant.turn,"waiting");assert.equal(tenant.leaseStatus,"active");
      const month=await moneyMonthBills(s,{month:"2026-12"},{now:()=>captured});
      assert.equal(month.state,"ready");if(month.state!=="ready")assert.fail();
      const bill=month.rows.find(r=>r.leaseId===f.lease);assert.equal(bill?.status,"overdue");
      const room=u.rows.find(r=>r.id===f.room)!;assert.equal(room.room?.rent?.status,bill?.status);assert.equal(room.room?.leaseId,f.lease);assert.equal(room.room?.leaseStatus,detail.rows.find(r=>r.id===f.room)?.leaseStatus);
      const vacant=u.rows.find(r=>r.id===f.vacant)!;assert.equal(vacant.turn,"mine");assert.equal(vacant.room?.inviteAvailable,(await readRoomInviteState(s,f.vacant))?.length===0);
    }
    await t.test("flag OFF is preserved for every gated list",async()=>{
      for(const kind of kinds) await ready(a,kind);
      await withFlagsOff(ORG_ID,["brand_v3"],async()=>{
        for(const kind of kinds) assert.deepEqual(await readMgt175List(a,kind,captured),{state:"off"});
      });
      for(const kind of kinds) await ready(a,kind);
      await withFlagsOff(ORG_ID,["daily_ops_panel"],async()=>{
        for(const kind of ["properties","leases"] as const) assert.deepEqual(await readMgt175List(a,kind,captured),{state:"off"});
        for(const kind of ["units","tenants"] as const) await ready(a,kind);
      });
      for(const kind of kinds) await ready(a,kind);
    });
    await t.test("room invite and renewal OFF: org-scoped read-only list snapshots",async()=>{
      await withFlagsOff(ORG_ID,["room_invite_v1","lease_renewal"],async()=>{
        for(const [kind,id,otherId] of [["properties",own.property,other.property],["leases",own.lease,other.lease],["tenants",own.contact,other.contact],["units",own.room,other.room]] as const){
          const list=await ready(a,kind);
          assert.ok(list.rows.some(r=>r.id===id),kind);
          assert.ok(!list.rows.some(r=>r.id===otherId),kind);
        }
      });
    });
    await t.test("accountant projection and maintenance existing reader boundary",async()=>{
      const acc=await actor(ORG_ID,USERS.accountant,"accountant"),maint=await actor(ORG_ID,USERS.maintenance,"maintenance");
      const adminTenants=await ready(a,"tenants");
      assert.equal(adminTenants.phone,true);
      assert.ok(searchRows("tenants",adminTenants.rows,own.legalName,false,true).some(r=>r.id===own.contact));
      assert.ok(adminTenants.rows.find(r=>r.id===own.contact)?.phone);
      assert.ok("joined" in adminTenants.rows.find(r=>r.id===own.contact)!);
      await ready(a,"leases");
      assert.equal((await readMgt175List(acc,"leases")).state,"forbidden");
      assert.equal((await readMgt175List(maint,"leases")).state,"forbidden");
      const tenants=await ready(acc,"tenants");assert.equal(tenants.accountant,true);assert.equal(tenants.phone,false);
      const accountantTenant=tenants.rows.find(r=>r.id===own.contact);
      assert.ok(accountantTenant);
      assert.ok(searchRows("tenants",tenants.rows,accountantTenant.place!,true,false).some(r=>r.id===own.contact));
      assert.ok(!accountantTenant.search?.includes(own.legalName));
      assert.equal(searchRows("tenants",tenants.rows,own.legalName,true,false).length,0);
      assert.ok(tenants.rows.every(r=>r.turn==="rest"&&!("phone" in r)&&!("joined" in r)));
      for(const kind of ["properties","units"] as const){
        const list=await ready(acc,kind);
        assert.equal(list.accountant,true);
        assert.equal(list.phone,false);
        assert.equal(list.money,can(acc,"stmt.view"));
        assert.equal(list.manage,false);
        const selected=list.rows.find(r=>r.id===(kind==="properties"?own.property:own.room));
        assert.ok(selected);
        assert.ok(!("phone" in selected));
        if(kind==="units") assert.equal(selected.room?.rent?.amount,"1100000");
      }
      // Existing props.view boundary is unchanged; a maintenance DTO, if
      // admitted by a future approved role change, is non-clickable in the UI.
      assert.equal((await readMgt175List(maint,"tenants")).state,"forbidden");
    });
    await t.test("pending report: admin and accountant (both pay.record, as MGT-172 room rows) see 已回報・待確認",async()=>{
      const f=await fixture(a,false),acc=await actor(ORG_ID,USERS.accountant,"accountant");
      const assertProperty=async(s:Session,status:string,turn:string)=>{
        const property=(await ready(s,"properties")).rows.find(r=>r.id===f.property);
        assert.ok(property);
        assert.equal(property.status,status);
        assert.equal(property.turn,turn);
      };
      await assertProperty(a,"overdue","waiting");
      await assertProperty(acc,"overdue","waiting");
      await query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,submitted_at)
        VALUES($1,$2,$3,$4,'TWD',$5,'2026-12-08','bank_transfer','submitted','tenant_portal',$6,$7)`,[ORG_ID,f.property,f.lease,f.contact,f.amount,a.userId,captured.toISOString()]);
      await assertProperty(a,"reported","mine");
      await assertProperty(acc,"reported","mine");
      const unit=(await ready(acc,"units")).rows.find(r=>r.id===f.room);
      assert.ok(unit);
      assert.equal(unit.room?.rent?.status,"reported");
    });
    await t.test("bounded lookahead fails closed instead of publishing partial counts",async()=>{
      await ready(a,"properties");
      await query(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
        SELECT $1,'MGT175 bound '||n,'TW','TWD','Asia/Taipei' FROM generate_series(1,$2::int) n`,[ORG_ID,MGT175_LIMIT+1]);
      assert.equal((await readMgt175List(a,"properties")).state,"unavailable");
      assert.equal((await readMgt175List(b,"properties")).state,"ready");
    });
  }finally{cleanup();}
});
