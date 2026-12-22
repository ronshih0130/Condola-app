/** MGT-173 AC1/AC3: real property projections and existing invite/renewal readers.
 * Disposable seeded DB only. setup() rejects non-disposable URLs and blocks HTTP.
 * The only signing transport is a synthetic in-process mail capture. The site URL is the
 * staging origin string only so the invite-link builder accepts it (as in the MGT-172 suite);
 * nothing is fetched. */
import { allowTestMail, newTestMailbox } from "../../tests/mail-env";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { setup, staff } from "./b005-s2b-test-fixture";
import { query, withClient } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { insertTestAuthSession } from "./test-auth-session";
import { buildStoredConsent } from "./consent";
import { useEmailBinding } from "./mail";
import { createLease } from "./domain";
import { hashInviteToken } from "./portal-invite";
import { brandProperty } from "./b3-property";
import { readRoomInviteState } from "./room-invite";
import { readInviteFailureTurns } from "./esign/create-signing-state";
import { readRenewal, recordPartyIntent } from "./b071-renewal";
import { readPropertyOverview } from "../components/v3/m/properties/overview-data";
import type { Session } from "./types";
import { taipeiDate } from "../lib/b071-renewal-ui";

async function target(orgId:string, room=false, propertyId?:string) {
  const property=propertyId ?? randomUUID(), unit=randomUUID(), id=room?randomUUID():unit;
  if(!propertyId) await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone,address)
    VALUES($1,$2,'MGT173 synthetic','TW','TWD','Asia/Taipei','{"city":"Synthetic city","street":"Synthetic street"}')`,[property,orgId]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode,floor) VALUES($1,$2,$3,$5,$4,'3')",[unit,orgId,property,room?"by_room":"whole_unit",`U-${unit.slice(0,8)}`]);
  if(room) await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')",[id,orgId,unit]);
  return {property,unit,id,room};
}
async function historicalLease(orgId:string, space:Awaited<ReturnType<typeof target>>, days:number) {
  const row=(await query<{id:string;endDate:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,'active','imported',(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date-30,(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+$6::int,'TWD',1000000)
    RETURNING id::text,end_date::text AS "endDate"`,[orgId,space.property,space.unit,space.room?space.id:null,space.room?null:space.unit,days])).rows[0];
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,'primary' FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant",[orgId,row.id,USERS.tenant]);
  return row;
}
async function read(s:Session,id:string) {
  const result=await brandProperty(s,id);
  assert.equal(result.state,"ready");
  if(result.state!=="ready") assert.fail("property reader unavailable");
  return result;
}
async function signing(s:Session,space:Awaited<ReturnType<typeof target>>) {
  const contact=(await query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name,email,phone_e164,locale)
    VALUES($1,true,'Synthetic tenant',$2,'+886912000001','zh-TW') RETURNING id`,[s.orgId,newTestMailbox()])).rows[0].id;
  const pdf=await PDFDocument.create();pdf.addPage();
  const made=await createLease(s,{roomId:space.id,tenantContactId:contact,tenantName:"",tenantPhone:"",tenantEmail:"",lineUserId:"",
    startDate:"2027-03-01",endDate:"2028-02-29",rentMajor:9000,depositMonths:2,depositReason:"",dueDay:5,
    splitMethod:"even",periodStart:"2027-03-01",periodEnd:"2027-03-31",billTotalMajor:null,usageKwh:null,rateMajor:null,
    rateSource:"fixed_rate",overrideReason:"",subUsages:[],idempotencyKey:randomUUID(),
    signing:{pdf:new Uint8Array(await pdf.save()),pair:"company_tenant",foreign:[],coTenantContactIds:[]}});
  const invite=(await query<{id:string}>("SELECT id FROM invitations WHERE org_id=$1 AND lease_id=$2 AND contact_id=$3",[s.orgId,made.leaseId,contact])).rows[0];
  assert.ok(invite);
  return {leaseId:made.leaseId,invitationId:invite.id};
}
test("MGT-173 property facts, joined dates, scoped rejected deliveries and recorded renewal intent",async t=>{
  const cleanup=await setup();
  allowTestMail(t);
  const env={ESIGN_ENABLED:"true",ESIGN_V3_MAIL_ENABLED:"true",MAIL_PROVIDER:"cloudflare",CONDOLA_SITE_URL:"https://staging.condola.app"};
  const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  try {
    Object.assign(process.env,env);
    staff.consent=buildStoredConsent("reconsent");
    const other:Session={...staff,orgId:ORG2_ID,liveOrgId:ORG2_ID,userId:USERS.coastAdmin,
      sessionId:await withClient(c=>insertTestAuthSession(c,USERS.coastAdmin))};
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true,"esign_bell":true,"cotenant_portal_invite":true,"room_invite_v1":true,"lease_renewal":true}'::jsonb WHERE id=ANY($1::uuid[])`,[[ORG_ID,ORG2_ID]]);
    for(const key of ["room_invite_v1","lease_renewal"]) await query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,{enabled:true,allowed_org_ids:[ORG_ID,ORG2_ID]}]);
    await t.test("PROPERTY_ROOMS_SQL: room and whole-unit selected lease and property address",async()=>{
      const room=await target(ORG_ID,true), whole=await target(ORG_ID,false,room.property);
      const a=await historicalLease(ORG_ID,room,20), b=await historicalLease(ORG_ID,whole,40);
      await query("UPDATE leases SET renewal_status='reminder_sent' WHERE org_id=$1 AND id=$2",[ORG_ID,b.id]);
      const data=await read(staff,room.property);
      for(const [space,lease] of [[room,a],[whole,b]] as const){
        const projected=data.rows.find(r=>r.id===space.id);
        assert.ok(projected);
        assert.deepEqual([projected.kind,projected.leaseId,projected.endDate,projected.renewalStatus,projected.propertyAddressReady],
          [space.room?"room":"whole_unit",lease.id,lease.endDate,space.room?"none":"reminder_sent",true]);
      }
      await query("UPDATE properties SET address='{}'::jsonb WHERE org_id=$1 AND id=$2",[ORG_ID,room.property]);
      assert.ok((await read(staff,room.property)).rows.every(row=>row.propertyAddressReady===false));
    });
    await t.test("accepted invitation and unit binding expose their actual joinedAt",async()=>{
      const room=await target(ORG_ID,true), whole=await target(ORG_ID);
      const tenant=(await query<{id:string;user_id:string}>("SELECT id,user_id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant",[ORG_ID,USERS.tenant])).rows[0];
      const accepted="2026-12-01T10:00:00.000Z", bound="2026-12-02T10:00:00.000Z";
      await query(`INSERT INTO invitations(org_id,kind,contact_id,target_room_id,code_hash,status,accepted_by,accepted_at,invited_by)
        VALUES($1,'tenant',$2,$3,$4,'accepted',$5,$6,$7)`,[ORG_ID,tenant.id,room.id,hashInviteToken(randomUUID()),tenant.user_id,accepted,staff.userId]);
      await query(`INSERT INTO app.unit_bindings(org_id,unit_id,contact_id,user_id,line_identity_hash,status,bound_at)
        VALUES($1,$2,$3,$4,$5,'pending',$6)`,[ORG_ID,whole.unit,tenant.id,tenant.user_id,hashInviteToken(randomUUID()),bound]);
      for(const [space,date] of [[room,accepted],[whole,bound]] as const){
        const rows=await readRoomInviteState(staff,space.id,true);
        assert.ok(rows?.some(row=>row.state==="joined"&&row.contactId===tenant.id&&row.joinedAt===date));
        // Gemini r3-B: the same seeded invitation/binding is invisible to the other org.
        assert.ok(!(await readRoomInviteState(other,space.id,true))?.some(row=>row.contactId===tenant.id));
        assert.ok(!(await readRoomInviteState(other,space.id,true))?.length);
      }
    });
    await t.test("property-filtered failure reader lists only its own rejected delivery",async()=>{
      let rejected=true;
      useEmailBinding({send:async()=>rejected?{ok:false,rejected:true}:{ok:true,messageId:"synthetic"}});
      const a=await target(ORG_ID,true), b=await target(ORG_ID), c=await target(ORG2_ID);
      const failureA=await signing(staff,a),failureB=await signing(staff,b),failureC=await signing(other,c);
      rejected=false;
      const sent=await signing(staff,await target(ORG_ID,false,a.property));
      assert.equal((await query("SELECT state FROM app.mgt172_invite_delivery WHERE org_id=$1 AND invitation_id=$2",[ORG_ID,sent.invitationId])).rows[0]?.state,"accepted");
      for(const [actor,space,failure] of [[staff,a,failureA],[staff,b,failureB],[other,c,failureC]] as const){
        const turns=await readInviteFailureTurns(actor,space.property);
        assert.equal(turns.state,"ready");
        if(turns.state!=="ready") assert.fail("failure reader unavailable");
        assert.deepEqual(turns.rows.map(r=>[r.invitationId,r.leaseId]),[[failure.invitationId,failure.leaseId]]);
      }
      // Gemini r2-B: cross-org. Each org's actor asks for the other org's property id.
      for(const [actor,space] of [[staff,c],[other,a],[other,b]] as const){
        const turns=await readInviteFailureTurns(actor,space.property);
        assert.ok(turns.state!=="ready" || turns.rows.length===0, `cross-org failure rows leaked for ${space.property}`);
        const property=await brandProperty(actor,space.property);
        assert.notEqual(property.state,"ready");
        assert.ok(!(await readRoomInviteState(actor,space.id,true))?.length);
      }
      // Unfiltered reader stays within the actor's org.
      const all=await readInviteFailureTurns(staff);
      assert.equal(all.state,"ready");
      if(all.state==="ready") assert.ok(!all.rows.some(r=>r.invitationId===failureC.invitationId));
      // Gemini r2-B: pre-lease (lease_id IS NULL) room invitations never have delivery rows —
      // the delivery source is keyed by the create-signing lease, so no property can drop them.
      const nullable=(await query<{is_nullable:string}>(`SELECT is_nullable FROM information_schema.columns
        WHERE table_schema='app' AND table_name='mgt172_invite_delivery' AND column_name='lease_id'`)).rows[0];
      assert.equal(nullable?.is_nullable,"NO");
    });
    await t.test("actual renewal reader: candidate only before intent is recorded",async()=>{
      const space=await target(ORG_ID), lease=await historicalLease(ORG_ID,space,30);
      const data=await read(staff,space.property);
      const roomRows={manage:true,money:false,rows:[{id:space.id,label:"U",place:"U",leaseId:lease.id,leaseStatus:"active"}]};
      assert.deepEqual((await readPropertyOverview(staff,data,roomRows,false)).urgencyFacts,
        [{kind:"renewal",roomId:space.id,date:lease.endDate,href:`/m/leases/${lease.id}/renewal`}]);
      const view=await readRenewal(staff,()=>({leaseId:lease.id}));
      assert.equal(view.status,"ready");
      const recorded=await recordPartyIntent(staff,()=>({leaseId:lease.id,requestId:randomUUID(),partyKey:"tenant",
        expectedRevision:view.intentRevision,noticeRevision:view.noticeRevision,fingerprint:view.intentFingerprint,choice:"renew",
        staffChannel:"phone",statedOn:taipeiDate(new Date())}));
      assert.equal(recorded.status,"saved");
      assert.deepEqual((await readPropertyOverview(staff,await read(staff,space.property),roomRows,false)).urgencyFacts,[]);
    });
  } finally {
    useEmailBinding(null);
    for(const [key,value] of Object.entries(previous)) {if(value===undefined) delete process.env[key];else process.env[key]=value;}
    cleanup();
  }
});
