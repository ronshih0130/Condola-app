/** MGT-175 AC6/AC7: disposable seeded DB, read-only list readers.
 * The existing fixture refuses non-disposable DBs and blocks external HTTP.
 * Do not run this suite in the local no-DB build worktree. */
import { allowTestMail, newTestMailbox } from "../../tests/mail-env";
import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {PDFDocument} from "pdf-lib";
import {useEmailBinding} from "./mail";
import {createLease} from "./domain";
import {setCustodian} from "./b135b-custodian";
import {readRenewal,recordPartyIntent} from "./b071-renewal";
import {taipeiDate} from "../lib/b071-renewal-ui";
import {rowsForTab} from "../components/v3/m/lists/rules";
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
async function ready(s:Session,kind:ListKind,now=captured){
  const result=await readMgt175List(s,kind,now);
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
  // Reseeding keeps platform_settings, and setup() puts back only its own four keys.
  const switches=["daily_ops_panel","room_invite_v1","tenant_directory_edit"];
  const before=(await query<{key:string;value:string}>("SELECT key,value::text FROM platform_settings WHERE key=ANY($1::text[])",[switches])).rows;
  try{
    const a=await actor(ORG_ID,USERS.admin,"admin"),b=await actor(ORG2_ID,USERS.coastAdmin,"admin");
    for(const key of switches){
      await query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,{enabled:true,allowed_org_ids:[ORG_ID,ORG2_ID]}]);
      await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=ANY($1::uuid[])",[[ORG_ID,ORG2_ID],key]);
    }
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=ANY($1::uuid[])`,[[ORG_ID,ORG2_ID]]);
    const own=await fixture(a),other=await fixture(b);
    // The clone can inherit statistics from earlier suites. Refresh the four list readers' joins, the money month read and
    // the membership checks before the first read (same pattern as R3-LIST and j32).
    await query(`ANALYZE public.properties, public.units, public.rooms, public.leases, public.lease_parties, public.contacts,
      public.property_owners, public.invitations, public.invoices, public.invoice_lines, public.payments, public.payment_allocations,
      public.organizations, public.org_members, public.platform_settings`);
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
    await t.test("AC6 B-017: a native manager retains read lists but loses lease management",async()=>{
      const manager=await actor(ORG_ID,USERS.manager,"manager"),roleId=randomUUID();
      const priorAdmission=process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
      const original=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
      const platform=(await query("SELECT value FROM platform_settings WHERE key='custom_roles'")).rows[0];
      assert.equal((await query("SELECT 1 FROM app.b017_assignments WHERE org_id=$1 AND user_id=$2",[ORG_ID,manager.userId])).rowCount,0);
      try {
        process.env.CUSTOM_ROLES_ORG_ALLOWLIST=JSON.stringify([ORG_ID]);
        await query("INSERT INTO platform_settings(key,value) VALUES('custom_roles',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[{enabled:true,allowed_org_ids:[ORG_ID]}]);
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"custom_roles":true}'::jsonb WHERE id=$1`,[ORG_ID]);
        for(const [kind,id] of [["properties",own.property],["units",own.room],["tenants",own.contact],["leases",own.lease]] as const){
          const list=await ready(manager,kind);assert.equal(list.manage,true,kind);assert.ok(list.rows.some(r=>r.id===id),kind);
        }
        // The role/revision FK is deferred; seed the minimum durable authority atomically.
        await withClient(async c=>{
          await c.query("BEGIN");
          try {
            await c.query("INSERT INTO app.b017_roles(org_id,id,current_revision) VALUES($1,$2,1)",[ORG_ID,roleId]);
            await c.query("INSERT INTO app.b017_role_revisions(org_id,role_id,revision,grants,created_by) VALUES($1,$2,1,ARRAY['props.view'],$3)",[ORG_ID,roleId,a.userId]);
            await c.query("INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)",[ORG_ID,manager.userId,roleId]);
            await c.query("COMMIT");
          }catch(error){await c.query("ROLLBACK");throw error;}
        });
        for(const [kind,id] of [["properties",own.property],["units",own.room],["tenants",own.contact]] as const){
          const list=await ready(manager,kind);assert.equal(list.manage,false,kind);assert.ok(list.rows.some(r=>r.id===id),kind);
        }
        assert.deepEqual(await readMgt175List(manager,"leases",captured),{state:"forbidden"});
      }finally{
        await query("DELETE FROM app.b017_assignments WHERE org_id=$1 AND user_id=$2 AND role_id=$3",[ORG_ID,manager.userId,roleId]);
        // History is immutable; retire this unassigned synthetic role until the clone is discarded.
        await query("UPDATE app.b017_roles SET retired=true WHERE org_id=$1 AND id=$2",[ORG_ID,roleId]);
        await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG_ID,original]);
        if(platform)await query("UPDATE platform_settings SET value=$1 WHERE key='custom_roles'",[platform.value]);
        else await query("DELETE FROM platform_settings WHERE key='custom_roles'");
        if(priorAdmission===undefined)delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;else process.env.CUSTOM_ROLES_ORG_ALLOWLIST=priorAdmission;
      }
      assert.equal((await ready(manager,"properties")).manage,true);
      await ready(manager,"leases");
    });
    await t.test("AC4 PostgreSQL tenant turns: joined, former, and missing phone",async()=>{
      // Seeded tenant has an active lease and an existing auth.users password
      // (the source behind app.mgt172_contact_joined), rather than a mocked DTO.
      const joined=(await query<{id:string}>("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant",[ORG_ID,USERS.tenant])).rows[0].id;
      const former=randomUUID(),ended=randomUUID();
      await query("INSERT INTO contacts(id,org_id,is_tenant,display_name,phone_e164) VALUES($1,$2,true,'MGT175 former','+886912000003')",[former,ORG_ID]);
      await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$5,'ended','imported','2025-01-01','2025-12-31','TWD',1000000)`,[ended,ORG_ID,own.property,own.unit,own.room]);
      await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,ended,former]);
      const list=await ready(a,"tenants");
      const row=(id:string)=>{const found=list.rows.find(r=>r.id===id);assert.ok(found,id);return found;};
      assert.deepEqual([row(joined).turn,row(joined).status,row(joined).joined,row(joined).leaseStatus],["rest","joined",true,"active"]);
      assert.deepEqual([row(former).turn,row(former).status,row(former).leaseStatus],["rest","notJoined","ended"]);
      assert.ok(rowsForTab(list.rows,"all").some(r=>r.id===former));
      for(const tab of ["mine","waiting"] as const)assert.ok(!rowsForTab(list.rows,tab).some(r=>r.id===former));
      assert.deepEqual([row(own.contact).turn,row(own.contact).status],["waiting","notJoined"]);
      assert.ok(row(own.contact).phone);
      try{
        // Same live pending invitation: the only change is missing phone.
        await query("UPDATE contacts SET phone_e164=NULL WHERE org_id=$1 AND id=$2",[ORG_ID,own.contact]);
        const missing=(await ready(a,"tenants")).rows.find(r=>r.id===own.contact);
        assert.ok(missing);
        assert.deepEqual([missing.turn,missing.status,missing.phone],["mine","notJoined",null]);
      }finally{
        await query("UPDATE contacts SET phone_e164=$3 WHERE org_id=$1 AND id=$2",[ORG_ID,own.contact,row(own.contact).phone]);
      }
    });
    await t.test("AC3 missing tenant email turns an overdue lease into gap/mine",async()=>{
      const lease=async()=>{const row=(await ready(a,"leases")).rows.find(r=>r.id===own.lease);assert.ok(row);return row;};
      const before=await lease();assert.deepEqual([before.status,before.turn],["overdue","waiting"]);
      const original=(await query("SELECT email FROM contacts WHERE org_id=$1 AND id=$2",[ORG_ID,own.contact])).rows[0].email;
      assert.ok(original);
      try{
        await query("UPDATE contacts SET email=NULL WHERE org_id=$1 AND id=$2",[ORG_ID,own.contact]);
        const gap=await lease();assert.deepEqual([gap.status,gap.turn],["gap","mine"]);
      }finally{await query("UPDATE contacts SET email=$3 WHERE org_id=$1 AND id=$2",[ORG_ID,own.contact,original]);}
    });
    await t.test("after-start 12/24: 逾期未繳 counts a bill from the day after its due date, in the property's own time zone",async()=>{
      const f=await fixture(a,false);
      const debt=async(now:string)=>(await ready(a,"leases",new Date(now))).rows.find(r=>r.id===f.lease)?.debt;
      // Due 2026-12-01 in Taipei: the last moment of that day, then the first of the next.
      assert.equal(await debt("2026-12-01T15:59:59Z"),"0");
      assert.equal(await debt("2026-12-01T16:00:00Z"),String(f.amount));
      const later=(await query<{id:string}>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status)
        VALUES($1,$2,$3,$4,'TWD','2027-01-01','2027-01-01','open') RETURNING id::text`,[ORG_ID,f.property,f.lease,randomUUID()])).rows[0].id;
      await query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
        VALUES($1,$2,1,'rent','Synthetic rent',1,500000,500000)`,[ORG_ID,later]);
      assert.equal(await debt("2026-12-08T04:00:00Z"),String(f.amount),"a bill that isn't due yet isn't in it");
      assert.equal(await debt("2027-01-01T16:00:00Z"),String(f.amount+500000));
      await query("UPDATE properties SET timezone='America/Los_Angeles' WHERE org_id=$1 AND id=$2",[ORG_ID,f.property]);
      assert.equal(await debt("2026-12-02T07:59:59Z"),"0");
      assert.equal(await debt("2026-12-02T08:00:00Z"),String(f.amount));
    });
    await t.test("AC3 lease-end invoices: ended lease with collectible overdue bill joins the gated population",async()=>{
      const f=await fixture(a,false);
      const original=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
      const platform=(await query("SELECT value FROM platform_settings WHERE key='lease_end_invoices'")).rows[0];
      const lease=async()=>{const row=(await ready(a,"leases")).rows.find(r=>r.id===f.lease);assert.ok(row);return row;};
      try{
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"lease_end_invoices":false}'::jsonb WHERE id=$1`,[ORG_ID]);
        const active=await lease();assert.deepEqual([active.status,active.turn],["overdue","waiting"]);
        await query("UPDATE leases SET status='ended',end_date='2026-12-05' WHERE org_id=$1 AND id=$2",[ORG_ID,f.lease]);
        const ended=await lease();assert.deepEqual([ended.status,ended.turn],["ended","rest"]);
        await query("INSERT INTO platform_settings(key,value) VALUES('lease_end_invoices',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[{enabled:true,allowed_org_ids:[ORG_ID]}]);
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"lease_end_invoices":true}'::jsonb WHERE id=$1`,[ORG_ID]);
        // Spec-Change: MGT-202-AC5c — an ended lease reads 「已結束」, also with an open bill; that bill still keeps it among those that wait.
        const collectible=await lease();assert.deepEqual([collectible.status,collectible.turn],["ended","waiting"]);
        assert.equal(collectible.debt,String(f.amount));
      }finally{
        await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG_ID,original]);
        if(platform)await query("UPDATE platform_settings SET value=$1 WHERE key='lease_end_invoices'",[platform.value]);
        else await query("DELETE FROM platform_settings WHERE key='lease_end_invoices'");
      }
    });
    await t.test("AC1 rejected signing email marks the property inviteFailed/mine",async t=>{
      const f=await fixture(a);
      const original=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
      const env={ESIGN_ENABLED:"true",ESIGN_V3_MAIL_ENABLED:"true",MAIL_PROVIDER:"cloudflare",CONDOLA_SITE_URL:"https://staging.condola.app"};
      const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
      try{
        Object.assign(process.env,env);
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"esign":true,"esign_bell":true,"cotenant_portal_invite":true}'::jsonb WHERE id=$1`,[ORG_ID]);
        allowTestMail(t);
        useEmailBinding({send:async()=>({ok:false,rejected:true})});
        const before=(await ready(a,"properties")).rows.find(r=>r.id===f.property);
        assert.ok(before);assert.notEqual(before.status,"inviteFailed");
        // Same synthetic signing setup as mgt173-property-overview.integration.test.ts.
        const contact=(await query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name,email,phone_e164,locale)
          VALUES($1,true,'Synthetic signing tenant',$2,'+886912000001','zh-TW') RETURNING id`,[ORG_ID,newTestMailbox()])).rows[0].id;
        const pdf=await PDFDocument.create();pdf.addPage();
        const made=await createLease(a,{roomId:f.vacant,tenantContactId:contact,tenantName:"",tenantPhone:"",tenantEmail:"",lineUserId:"",
          startDate:"2027-03-01",endDate:"2028-02-29",rentMajor:9000,depositMonths:2,depositReason:"",dueDay:5,
          splitMethod:"even",periodStart:"2027-03-01",periodEnd:"2027-03-31",billTotalMajor:null,usageKwh:null,rateMajor:null,
          rateSource:"fixed_rate",overrideReason:"",subUsages:[],idempotencyKey:randomUUID(),
          signing:{pdf:new Uint8Array(await pdf.save()),pair:"company_tenant",foreign:[],coTenantContactIds:[]}});
        const delivery=(await query(`SELECT d.state FROM app.mgt172_invite_delivery d JOIN invitations i ON i.id=d.invitation_id AND i.org_id=d.org_id
          WHERE i.org_id=$1 AND i.lease_id=$2 AND i.contact_id=$3`,[ORG_ID,made.leaseId,contact])).rows[0];
        assert.equal(delivery?.state,"rejected");
        const after=(await ready(a,"properties")).rows.find(r=>r.id===f.property);
        assert.ok(after);assert.deepEqual([after.status,after.turn],["inviteFailed","mine"]);
        // Gemini r3: tenantFactsSql's own delivery branch. The rejected send is the
        // tenant's 待你處理 reason; the same invitation accepted waits on the tenant.
        const tenantTurn=async()=>(await ready(a,"tenants")).rows.find(r=>r.id===contact)?.turn;
        assert.equal(await tenantTurn(),"mine");
        await query(`UPDATE app.mgt172_invite_delivery d SET state='accepted' FROM invitations i
          WHERE i.id=d.invitation_id AND i.org_id=d.org_id AND i.org_id=$1 AND i.lease_id=$2 AND i.contact_id=$3`,[ORG_ID,made.leaseId,contact]);
        assert.equal(await tenantTurn(),"waiting");
        await query(`UPDATE app.mgt172_invite_delivery d SET state='rejected' FROM invitations i
          WHERE i.id=d.invitation_id AND i.org_id=d.org_id AND i.org_id=$1 AND i.lease_id=$2 AND i.contact_id=$3`,[ORG_ID,made.leaseId,contact]);
        assert.equal(await tenantTurn(),"mine");
      }finally{
        useEmailBinding(null);
        await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG_ID,original]);
        for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
      }
    });
    await t.test("AC1 financial projection: missing custodian until existing setting is supplied",async()=>{
      const f=await fixture(a,false);
      const original=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
      const property=async()=>{const row=(await ready(a,"properties")).rows.find(r=>r.id===f.property);assert.ok(row);return row;};
      try{
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"b135b_custodian_settings":false}'::jsonb WHERE id=$1`,[ORG_ID]);
        const baseline=await property();
        assert.deepEqual([baseline.status,baseline.turn],["overdue","waiting"]);
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"b135b_custodian_settings":true}'::jsonb WHERE id=$1`,[ORG_ID]);
        const missing=await property();
        assert.deepEqual([missing.status,missing.turn],["missing","mine"]);
        assert.equal((await setCustodian(a,async()=>({requestId:randomUUID(),kind:"property",target:f.property,custodian:"company"}))).status,"ok");
        const resolved=await property();
        assert.deepEqual([resolved.status,resolved.turn],["overdue","waiting"]);
      }finally{
        await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG_ID,original]);
      }
    });
    await t.test("AC1/AC3 renewal projection: due for intent until tenant intent is recorded",async()=>{
      const f=await fixture(a,false),now=new Date();
      const original=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
      const platform=(await query("SELECT value FROM platform_settings WHERE key='lease_renewal'")).rows[0];
      // B071 compares against database clock time, not the fixed billing snapshot.
      await query(`UPDATE leases SET start_date=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date-30,
        end_date=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+30 WHERE org_id=$1 AND id=$2`,[ORG_ID,f.lease]);
      const assertRenewal=async(expected:boolean)=>{
        for(const [kind,id] of [["properties",f.property],["leases",f.lease]] as const){
          const row=(await ready(a,kind,now)).rows.find(r=>r.id===id);assert.ok(row,kind);
          assert.equal(row.status==="renewal",expected,kind);
          if(expected)assert.equal(row.turn,"mine",kind);
        }
      };
      try{
        await query("INSERT INTO platform_settings(key,value) VALUES('lease_renewal',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[{enabled:true,allowed_org_ids:[ORG_ID]}]);
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"lease_renewal":true}'::jsonb WHERE id=$1`,[ORG_ID]);
        const view=await readRenewal(a,()=>({leaseId:f.lease}));
        assert.equal(view.status,"ready");assert.equal(view.mutable,true);
        await assertRenewal(true);
        // Existing MGT173 helper: record tenant intent via the real B071 gateway.
        const recorded=await recordPartyIntent(a,()=>({leaseId:f.lease,requestId:randomUUID(),partyKey:"tenant",
          expectedRevision:view.intentRevision,noticeRevision:view.noticeRevision,fingerprint:view.intentFingerprint,choice:"renew",
          staffChannel:"phone",statedOn:taipeiDate(now)}));
        assert.equal(recorded.status,"saved");
        await assertRenewal(false);
      }finally{
        await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG_ID,original]);
        if(platform)await query("UPDATE platform_settings SET value=$1 WHERE key='lease_renewal'",[platform.value]);
        else await query("DELETE FROM platform_settings WHERE key='lease_renewal'");
      }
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
    await t.test("AC7 bounded lookahead: every list fails closed without partial counts",async bounds=>{
      const n=MGT175_LIMIT+1,tag="MGT175 bound "+randomUUID();
      async function bound(kind:ListKind,id:string,seed:()=>Promise<unknown>,remove:()=>Promise<unknown>){
        await bounds.test(`${kind}: ${n} additional rows`,async()=>{
          assert.ok((await ready(a,kind)).rows.some(r=>r.id===id),kind);
          try{
            await seed();
            // A thousand rows in one go; refresh the statistics as autovacuum does, or the plan can pass the 8 s limit.
            await query("ANALYZE properties,units,rooms,leases,lease_parties,contacts");
            assert.deepEqual(await readMgt175List(a,kind,captured),{state:"unavailable"},kind);
            await ready(b,kind);
          }finally{await remove();}
          assert.ok((await ready(a,kind)).rows.some(r=>r.id===id),kind);
        });
      }
      await bound("properties",own.property,async()=>assert.equal((await query(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
        SELECT $1,$2::text||n,'TW','TWD','Asia/Taipei' FROM generate_series(1,$3::int) n`,[ORG_ID,tag,n])).rowCount,n),
        ()=>query("DELETE FROM properties WHERE org_id=$1 AND name LIKE $2",[ORG_ID,tag+"%"]));
      await bound("leases",own.lease,async()=>{
        const inserted=await query(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor,notes)
          SELECT $1,$2,$3,$4,'draft','2027-01-01','2027-12-31','TWD',1000000,$5 FROM generate_series(1,$6::int)`,[ORG_ID,own.property,own.unit,own.room,tag,n]);
        assert.equal(inserted.rowCount,n);
        const parties=await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,id,$3,'primary' FROM leases WHERE org_id=$1 AND notes=$2",[ORG_ID,tag,own.contact]);
        assert.equal(parties.rowCount,n);
      },
        async()=>{
          await query("DELETE FROM lease_parties WHERE org_id=$1 AND lease_id IN (SELECT id FROM leases WHERE org_id=$1 AND notes=$2)",[ORG_ID,tag]);
          await query("DELETE FROM leases WHERE org_id=$1 AND notes=$2",[ORG_ID,tag]);
        });
      await bound("tenants",own.contact,async()=>assert.equal((await query(`INSERT INTO contacts(org_id,is_tenant,display_name)
        SELECT $1,true,$2::text||n FROM generate_series(1,$3::int) n`,[ORG_ID,tag,n])).rowCount,n),
        ()=>query("DELETE FROM contacts WHERE org_id=$1 AND display_name LIKE $2",[ORG_ID,tag+"%"]));
      await bound("units",own.room,async()=>assert.equal((await query(`INSERT INTO units(org_id,property_id,label,rental_mode,floor)
        SELECT $1,$2,$3::text||n,'whole_unit','3' FROM generate_series(1,$4::int) n`,[ORG_ID,own.property,tag,n])).rowCount,n),
        ()=>query("DELETE FROM units WHERE org_id=$1 AND property_id=$2 AND label LIKE $3",[ORG_ID,own.property,tag+"%"]));
    });
  }finally{
    await query("DELETE FROM platform_settings WHERE key=ANY($1::text[]) AND NOT key=ANY($2::text[])",[switches,before.map(row=>row.key)]);
    for(const {key,value} of before) await query("UPDATE platform_settings SET value=$2::jsonb WHERE key=$1",[key,value]);
    await cleanup();
  }
});
