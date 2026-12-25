/** MGT-172 AC1-AC5, AC7-AC10, AC12. Disposable DB only; provider is a local capture.
 * Claude runs this suite and the DB mutation proofs. No live transport is used. */
import { allowTestMail, newTestMailbox } from "../../tests/mail-env";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { Client } from "pg";
import { setup, staff, line, web, emailJoin, facts } from "./b005-s2b-test-fixture";
import { query, tx, withClient, svc } from "./db";
import { ORG_ID,ORG2_ID,USERS } from "./ids";
import { issuePortalInvite,hashInviteToken,readPortalTokenForSigning } from "./portal-invite";
import { leaseInviteCardsV3, tenantPageInviteV3 } from "./invite-card";
import { tenantOverview } from "./b3-tenant-one";
import { readRoomInviteState } from "./room-invite";
import { createLease,type LeaseInput } from "./domain";
import { createLeaseFromForm } from "./lease-form";
import { buildStoredConsent } from "./consent";
import { useEmailBinding as setEmailBinding } from "./mail";
import { readCreateSigningBannerState,readCreateSigningDelivery,readInviteFailureTurns,retryCreateSigningMail } from "./esign/create-signing-state";
import { todayMineRows, todayRowHref } from "../lib/b3-today";
import { signingFailure } from "./esign/failure-v3";
import { EsignDenied } from "./esign/access";
import { sendSigning3 } from "./esign/send3";
import { esignFlowV3 } from "./esign/v3";
import { prepareInvitationMail } from "./b129-invitation-mail";
import { describeInviteIdentity } from "./invite-identity";
import { archiveCommand, archiveScope, archiveView } from "./record-archive";
import type { Session } from "./types";

const origin = "https://staging.condola.app";
const noMail = { ok:true, messageId:"local-only" };
let attempts=0, reject=false;
const recipients:string[]=[], subjects:unknown[]=[];
const captured = () => setEmailBinding({send:async({to,subject}:{to:string;subject?:unknown})=>{
  attempts++;
  recipients.push(to);
  subjects.push(subject);
  return reject ? {ok:false,rejected:true} : noMail;
}});
const flag = async (on:boolean) => {
  await query("UPDATE platform_settings SET value=$1 WHERE key='room_invite_v1'",[{enabled:on,allowed_org_ids:on?[ORG_ID]:[]}]);
  await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('room_invite_v1',$2::boolean) WHERE id=$1",[ORG_ID,on]);
};
async function target(room=false,org=ORG_ID) {
  const property=randomUUID(),unit=randomUUID(),id=room?randomUUID():unit;
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'MGT172 synthetic','TW','TWD','Asia/Taipei')",[property,org]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U',$4)",[unit,org,property,room?"by_room":"whole_unit"]);
  if (room) await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')",[id,org,unit]);
  return {id,unit,property};
}
async function contact(email=true) {
  return (await query<{id:string;email:string|null}>(`INSERT INTO contacts(org_id,is_tenant,display_name,email,phone_e164,locale)
    VALUES($1,true,'MGT172',$2,'+886912000001','zh-TW') RETURNING id,email::text`,[ORG_ID,email?newTestMailbox():null])).rows[0];
}
async function issue(targetId:string,contactId:string) {
  const issued=await issuePortalInvite(staff,{kind:"tenant",contactId,pageId:targetId,targetId},origin);
  assert.equal(issued.activated,false);
  if(issued.activated) throw new Error("Expected pending fixture");
  const row=(await query<{id:string}>(`SELECT id FROM invitations WHERE org_id=$1 AND contact_id=$2 AND status='pending'`,[ORG_ID,contactId])).rows[0];
  assert.ok(row);
  return { ...issued,id:row.id };
}
async function input(targetId:string,contactId:string,coTenantContactIds:string[]=[],pair:"company_tenant"|"owner_tenant"="company_tenant"):Promise<LeaseInput> {
  const doc=await PDFDocument.create();doc.addPage();
  return {roomId:targetId,tenantContactId:contactId,tenantName:"",tenantPhone:"",tenantEmail:"",lineUserId:"",
    startDate:"2027-03-01",endDate:"2028-02-29",rentMajor:9000,depositMonths:2,depositReason:"",dueDay:5,
    splitMethod:"even",periodStart:"2027-03-01",periodEnd:"2027-03-31",billTotalMajor:null,usageKwh:null,rateMajor:null,
    rateSource:"fixed_rate",overrideReason:"",subUsages:[],idempotencyKey:randomUUID(),
    signing:{pdf:new Uint8Array(await doc.save()),pair,foreign:[],coTenantContactIds}};
}
/** The posted fields are the actual wizard fields, plus the held signing section. */
async function wizardForm(roomId:string,tenantContactId:string) {
  const form = new FormData();
  for (const [key,value] of Object.entries({roomId,tenantMode:tenantContactId,startDate:"2027-03-01",months:"12",
    rent:"9000",depositMonths:"2",dueDay:"5",splitMethod:"even",idempotencyKey:randomUUID(),pair:"company_tenant"}))
    form.set(key,value);
  const doc=await PDFDocument.create(); doc.addPage();
  form.set("pdf",new File([Buffer.from(await doc.save())],"fixture.pdf",{type:"application/pdf"}));
  return form;
}
const state = (r:Awaited<ReturnType<typeof createLease>>) => "signing" in r ? r.signing : undefined;
async function versions(leaseId:string) {
  return Number((await query(`SELECT count(*) AS n FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id
    WHERE c.org_id=$1 AND c.lease_id=$2`,[ORG_ID,leaseId])).rows[0].n);
}
async function invitation(contactId:string) {
  return (await query<{id:string;lease_id:string|null;target_room_id:string|null;target_unit_id:string|null;signing_version_id:string|null;status:string}>(`
    SELECT id,lease_id,target_room_id,target_unit_id,signing_version_id,status FROM invitations
      WHERE org_id=$1 AND contact_id=$2 ORDER BY created_at DESC LIMIT 1`,[ORG_ID,contactId])).rows[0];
}
// Spec-Change: MGT-172 — compare durable business rows, never expose invitation
// data or provider payloads in assertions. The fixture database is disposable.
async function replaySnapshot(leaseId:string, contactIds:string[]) {
  return (await query<{snapshot:string}>(`SELECT md5(jsonb_build_object(
    'lease',(SELECT to_jsonb(l) FROM leases l WHERE l.org_id=$1 AND l.id=$2),
    'invitations',(SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM invitations i WHERE i.org_id=$1 AND i.contact_id=ANY($3::uuid[])),
    'secret_count',(SELECT count(*) FROM portal_invite_secrets s JOIN invitations i ON i.id=s.invitation_id WHERE i.org_id=$1 AND i.contact_id=ANY($3::uuid[])),
    'cases',(SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM esign_cases c WHERE c.org_id=$1 AND c.lease_id=$2),
    'versions',(SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.org_id=$1 AND c.lease_id=$2),
    'receipt',(SELECT to_jsonb(r) FROM app.mgt172_create_signing r WHERE r.org_id=$1 AND r.lease_id=$2),
    'delivery',(SELECT jsonb_agg(to_jsonb(d) ORDER BY d.invitation_id) FROM app.mgt172_invite_delivery d WHERE d.org_id=$1 AND d.lease_id=$2),
    'notices',(SELECT jsonb_agg(to_jsonb(n) ORDER BY n.id) FROM notifications n WHERE n.org_id=$1 AND n.lease_id=$2),
    'audit',(SELECT count(*) FROM audit_log WHERE org_id=$1)
  )::text) AS snapshot`,[ORG_ID,leaseId,contactIds])).rows[0].snapshot;
}
// Spec-Change: MGT-172 CoS 12/07 Rule A — a knowable refusal is pre-write.
async function ruleACounts() {
  return (await query(`SELECT
    (SELECT count(*) FROM leases WHERE org_id=$1) AS leases,
    (SELECT count(*) FROM lease_parties WHERE org_id=$1) AS parties,
    (SELECT count(*) FROM contacts WHERE org_id=$1) AS contacts,
    (SELECT count(*) FROM invitations WHERE org_id=$1) AS invitations,
    (SELECT count(*) FROM esign_cases WHERE org_id=$1) AS cases,
    (SELECT count(*) FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.org_id=$1) AS versions,
    (SELECT count(*) FROM app.mgt172_create_signing WHERE org_id=$1) AS receipts,
    (SELECT count(*) FROM app.mgt172_invite_delivery WHERE org_id=$1) AS deliveries,
    (SELECT count(*) FROM app.b028_notification_events WHERE org_id=$1) AS events,
    (SELECT count(*) FROM app.b028_delivery_attempts WHERE org_id=$1) AS outbox,
    (SELECT count(*) FROM notifications WHERE org_id=$1) AS notices,
    (SELECT count(*) FROM deliveries WHERE org_id=$1) AS notice_deliveries`,[ORG_ID])).rows[0];
}
async function assertRuleARefusal(data:LeaseInput, reason:string) {
  const before=await ruleACounts(), mailBefore=attempts;
  await assert.rejects(()=>createLease(staff,data),error=>error instanceof EsignDenied && error.reason===reason);
  assert.deepEqual(await ruleACounts(),before);
  assert.equal(attempts,mailBefore);
}
async function assertReadOnlyReplay(data:LeaseInput,leaseId:string,contactIds:string[]) {
  const before=await replaySnapshot(leaseId,contactIds), mailBefore=attempts;
  const replay=await createLease(staff,data);
  assert.equal(replay.reused,true);
  assert.equal(replay.leaseId,leaseId);
  assert.deepEqual(state(replay),{state:"unavailable"});
  assert.equal(await replaySnapshot(leaseId,contactIds),before,"replay changed durable rows");
  assert.equal(attempts,mailBefore);
}
async function membership(contactId:string) {
  return (await query(`SELECT c.user_id IS NOT NULL AS joined,
    (SELECT count(*)::int FROM lease_parties lp WHERE lp.org_id=c.org_id AND lp.contact_id=c.id) AS leases
    FROM contacts c WHERE c.org_id=$1 AND c.id=$2`,[ORG_ID,contactId])).rows[0];
}
async function addQrApplicant(unitId:string,contactId:string,email:string) {
  const linked=(await query<{user_id:string}>(`SELECT user_id FROM contacts WHERE org_id=$1 AND id=$2`,[ORG_ID,contactId])).rows[0];
  assert.ok(linked.user_id);
  await query(`INSERT INTO app.b005_unit_qr_applicants(org_id,unit_id,contact_id,user_id,submitted_name,submitted_phone,submitted_email)
    VALUES($1,$2,$3,$4,'MGT172','+886912000001',$5)`,[ORG_ID,unitId,contactId,linked.user_id,email]);
}
const key = (e:unknown,k:string) => e instanceof Error && "key" in e && e.key===k;
const sqlstate = (code:string) => (e:unknown)=>!!e && typeof e==="object" && "code" in e && e.code===code;

// Spec-Change: test isolation — b005-s2b fixture restores org flags/settings; b029 pins brand_v3 OFF for the legacy paper path (B029 order pollution).
test("MGT-172 room invite, accept, create-signing and delivery receipts",async t=>{
  const cleanup=await setup();
  allowTestMail(t);
  const prior={...process.env};
  const oldFlag=(await query("SELECT value FROM platform_settings WHERE key='room_invite_v1'")).rows[0].value;
  const oldArchiveFlag=(await query("SELECT value FROM platform_settings WHERE key='record_archive'")).rows[0];
  const oldOrgFlags=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
  try {
    staff.consent=buildStoredConsent("reconsent");
    process.env.ESIGN_ENABLED="true";process.env.ESIGN_V3_MAIL_ENABLED="true";
    process.env.MAIL_PROVIDER="cloudflare";process.env.CONDOLA_SITE_URL=origin;
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true,"esign_bell":true,"cotenant_portal_invite":true}'::jsonb WHERE id=$1`,[ORG_ID]);
    captured();
    await flag(false);
    await t.test("AC2 OFF: exact legacy no-lease error, legacy lease create no signing or outbound",async()=>{
      const space=await target(),c=await contact();
      await assert.rejects(()=>issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:space.id},origin),e=>key(e,"errors.required"));
      await assert.rejects(()=>issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:space.id,targetId:space.id},origin),e=>key(e,"errors.required"));
      assert.equal(await readRoomInviteState(staff,space.id),null);
      assert.equal(await invitation(c.id),undefined);
      const before=attempts;
      const created=await createLease(staff,await input(space.id,c.id));
      assert.equal("signing" in created,false);
      assert.equal(await versions(created.leaseId),0);
      assert.equal(attempts,before);
    });
    await flag(true);
    // CoS 12/07 Rule 6: new lease AC24 validation is before any durable create.
    await t.test("MGT-172 AC24 prospective refusals leave no lease/contact/invitation/version/delivery", async () => {
      const counts = async () => (await query(`SELECT
        (SELECT count(*) FROM leases WHERE org_id=$1) AS leases,
        (SELECT count(*) FROM contacts WHERE org_id=$1) AS contacts,
        (SELECT count(*) FROM invitations WHERE org_id=$1) AS invitations,
        (SELECT count(*) FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.org_id=$1) AS versions,
        (SELECT count(*) FROM app.mgt172_create_signing WHERE org_id=$1) AS receipts,
        (SELECT count(*) FROM app.mgt172_invite_delivery WHERE org_id=$1) AS deliveries,
        (SELECT count(*) FROM app.b028_notification_events WHERE org_id=$1) AS events,
        (SELECT count(*) FROM app.b028_delivery_attempts WHERE org_id=$1) AS outbox,
        (SELECT count(*) FROM notifications WHERE org_id=$1) AS notices`,[ORG_ID])).rows[0];
      for (const [field, value, reason] of [
        ["pair","owner_tenant","owner"], ["companySignerId",randomUUID(),"company"],
        ["signBy","2099-01-01","deadline"], ["foreign","unknown","generic"],
        ["foreign",randomUUID(),"generic"], ["coTenantContactIds",randomUUID(),"tenant"],
      ] as const) {
        const space=await target(), form=await wizardForm(space.id,"new");
        form.set("tenantName","Synthetic tenant");
        form.set("tenantPhone","+886912000001");
        form.set(field,value);
        const before=await counts(), mailBefore=attempts;
        await assert.rejects(()=>createLeaseFromForm(staff,form), error=>signingFailure(error).reason===reason);
        assert.deepEqual(await counts(),before);
        assert.equal(attempts,mailBefore);
      }
      // A wizard-only key is not valid for an existing tenant or a different create entry.
      const space=await target(), existing=await contact(), form=await wizardForm(space.id,existing.id);
      form.set("foreign","wizard:tenant");
      const before=await counts(), mailBefore=attempts;
      await assert.rejects(()=>createLeaseFromForm(staff,form), error=>key(error,"errors.required"));
      const ordinary=await input(space.id,"");
      await assert.rejects(()=>createLease(staff,{...ordinary,tenantName:"Synthetic tenant",tenantPhone:"+886912000001",signing:{...ordinary.signing!,foreign:["wizard:tenant"]}}), error=>key(error,"errors.required"));
      assert.deepEqual(await counts(),before);
      assert.equal(attempts,mailBefore);
    });
    await t.test("MGT-172 lease-page does not accept wizard-only signer key",async()=>{
      const space=await target(), tenant=await contact(), data=await input(space.id,tenant.id);
      const lease=await createLease(staff,{...data,signing:undefined});
      const before=await replaySnapshot(lease.leaseId,[tenant.id]), mailBefore=attempts;
      await assert.rejects(()=>sendSigning3(staff,{...data.signing!,leaseId:lease.leaseId,foreign:["wizard:tenant"]},origin));
      assert.equal(await replaySnapshot(lease.leaseId,[tenant.id]),before);
      assert.equal(attempts,mailBefore);
      const ordinary={...data.signing!,leaseId:lease.leaseId,foreign:[]};
      const sent=await sendSigning3(staff,ordinary,origin);
      assert.equal(sent.leaseId,lease.leaseId);
      assert.equal(await versions(lease.leaseId),1);
      const after=attempts;
      await assert.rejects(()=>sendSigning3(staff,ordinary,origin),error=>signingFailure(error).reason==="open");
      assert.equal(await versions(lease.leaseId),1);
      assert.equal(attempts,after);
    });
    await t.test("MGT-172 new tenant foreign checkbox maps to its actual contact; replay sends once",async()=>{
      const space=await target(), form=await wizardForm(space.id,"new");
      form.set("tenantName","Synthetic tenant");
      form.set("tenantPhone","+886912000001");
      form.set("tenantEmail",newTestMailbox());
      form.set("foreign","wizard:tenant");
      const before=attempts;
      const made=await createLeaseFromForm(staff,form);
      const contactRow=(await query("SELECT contact_id FROM lease_parties WHERE org_id=$1 AND lease_id=$2 AND role='primary'",[ORG_ID,made.leaseId])).rows[0];
      const view=await esignFlowV3.view(staff,made.leaseId);
      assert.equal(view.mode,"online");
      if(view.mode!=="online") throw new Error("Expected signing");
      assert.equal(view.signers.filter(s=>s.contactId===contactRow.contact_id && s.foreign).length,1);
      const pending=(await query(`SELECT count(*)::int AS n FROM esign_versions v,
        jsonb_array_elements(v.state->'pendingSigners') p WHERE v.id=$1 AND p->>'contactId'=$2
          AND p->>'documentCheckRequired'='true'`,[state(made)?.versionId,contactRow.contact_id])).rows[0].n;
      assert.equal(pending,1);
      assert.equal(attempts,before+1);
      const replay=await createLeaseFromForm(staff,form);
      assert.equal(replay.leaseId,made.leaseId);
      assert.equal(await versions(made.leaseId),1);
      assert.equal(attempts,before+1);
    });

    // TEN-60-AC11, signing walk 2026-12-22. Both senders: the create form's own mail and the lease page's send.
    await t.test("TEN-60-AC11 the signing mail subject names the property, and the room only for a room lease",async()=>{
      const company=(await query<{name:string}>("SELECT name FROM organizations WHERE id=$1",[ORG_ID])).rows[0].name;
      for(const room of [false,true]) for(const from of ["create","lease page"] as const) {
        const space=await target(room), tenant=await contact(), data=await input(space.id,tenant.id), before=subjects.length;
        const made=await createLease(staff,from==="create"?data:{...data,signing:undefined});
        if(from==="lease page") await sendSigning3(staff,{...data.signing!,leaseId:made.leaseId,foreign:[]},origin);
        assert.deepEqual(subjects.slice(before),[`租多啦｜${company}邀請你簽署租約（MGT172 synthetic${room?" R":""}）`],`${from}, ${room?"room":"whole unit"}`);
      }
    });
    await t.test("AC2 room invite reports enqueue only when durable B028 email attempt exists; no synchronous mail",async()=>{
      const keys=["notification_events_v2","notification_delivery_v2"];
      const savedFlags=(await query("SELECT key,value FROM platform_settings WHERE key=ANY($1::text[])",[keys])).rows;
      const savedOrg=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
      const toggles=async(enabled:boolean)=>{
        for(const key of keys){
          await query("UPDATE platform_settings SET value=$2 WHERE key=$1",[key,{enabled,allowed_org_ids:enabled?[ORG_ID]:[]}]);
          await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1",[ORG_ID,key,enabled]);
        }
      };
      try {
        const before=attempts;
        await toggles(false);
        const no=await contact(),noSpace=await target();
        assert.equal((await issue(noSpace.id,no.id)).emailQueued,false);
        await toggles(true);
        const yes=await contact(),yesSpace=await target(),issued=await issue(yesSpace.id,yes.id);
        assert.equal(issued.emailQueued,true);
        const queued=await query(`SELECT d.status FROM app.b028_delivery_attempts d JOIN app.b028_notification_events e
          ON e.org_id=d.org_id AND e.id=d.source_id WHERE e.org_id=$1 AND e.source_table='invitations'
          AND e.source_id=$2 AND d.channel='email' AND d.source_kind='b028_event'`,[ORG_ID,issued.id]);
        assert.deepEqual(queued.rows,[{status:"queued"}]);
        assert.equal(attempts,before);
      } finally {
        for(const saved of savedFlags) await query("UPDATE platform_settings SET value=$2 WHERE key=$1",[saved.key,saved.value]);
        await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG_ID,savedOrg]);
      }
    });
    // Spec-Change: MGT-172 — round 9: a flag withdrawal cannot commit half a
    // signing create; replay precedes signing validation; no-signing is legacy.
    await t.test("round 9: flag withdrawal before locked admission rolls back signing create; OFF retry is legacy",async t=>{
      const space=await target(true),c=await contact(),co=await contact();
      await issue(space.id,c.id);
      const data=await input(space.id,c.id,[co.id]), before=attempts;
      const originalInvite=await invitation(c.id);
      const originalQuery=Client.prototype.query;
      let flipped=false;
      const mock=t.mock.method(Client.prototype,"query",(async function(this:Client,sql:string,params?:unknown[]){
        const result=await (originalQuery as (this:Client,s:string,p?:unknown[])=>Promise<{rows:{enabled?:boolean}[]}>).call(this,sql,params);
        if(!flipped && sql.includes("rs.key='room_invite_v1'") && sql.endsWith("AS enabled") && result.rows[0]?.enabled===true) {
          flipped=true;
          await flag(false);
        }
        return result;
      }) as Client["query"]);
      try {
        await assert.rejects(()=>createLease(staff,data),e=>key(e,"errors.required"));
        assert.equal(flipped,true);
        assert.equal((await query("SELECT count(*)::int AS n FROM leases WHERE org_id=$1 AND idempotency_key=$2",[ORG_ID,data.idempotencyKey])).rows[0].n,0);
        assert.equal((await query("SELECT count(*)::int AS n FROM app.mgt172_create_signing WHERE org_id=$1 AND request_id=$2",[ORG_ID,data.idempotencyKey])).rows[0].n,0);
        assert.deepEqual(await invitation(c.id),originalInvite);
        assert.equal(attempts,before);
        mock.mock.restore();
        const made=await createLease(staff,data);
        assert.equal(made.reused,false);
        assert.equal(state(made),undefined);
        assert.equal(await versions(made.leaseId),0);
        assert.equal((await query("SELECT count(*)::int AS n FROM lease_parties WHERE org_id=$1 AND lease_id=$2",[ORG_ID,made.leaseId])).rows[0].n,1);
        assert.equal((await query("SELECT count(*)::int AS n FROM app.mgt172_create_signing WHERE org_id=$1 AND request_id=$2",[ORG_ID,data.idempotencyKey])).rows[0].n,0);
        assert.deepEqual(await invitation(c.id),originalInvite);
        assert.equal(attempts,before);
      } finally { t.mock.restoreAll(); await flag(true); }
    });
    await t.test("round 9: pre-flag keyed replay returns original before signing validation",async()=>{
      const space=await target(),c=await contact(),data={...await input(space.id,c.id),signing:undefined};
      const before=attempts;
      await flag(false);
      let made:Awaited<ReturnType<typeof createLease>>;
      try { made=await createLease(staff,data); } finally { await flag(true); }
      const snapshot=await replaySnapshot(made.leaseId,[c.id]);
      const replay=await createLease(staff,data);
      assert.equal(replay.reused,true);assert.equal(replay.leaseId,made.leaseId);assert.equal(state(replay),undefined);
      const invalid=await createLease(staff,{...data,signing:{pair:"company_tenant",foreign:[],pdf:new Uint8Array()}});
      assert.equal(invalid.reused,true);assert.equal(invalid.leaseId,made.leaseId);
      assert.equal(await replaySnapshot(made.leaseId,[c.id]),snapshot);
      assert.equal(attempts,before);
    });
    await t.test("round 9: ON without signing creates legacy notice and hands over matching pending invite",async()=>{
      const space=await target(true),c=await contact(),issued=await issue(space.id,c.id),before=attempts;
      const made=await createLease(staff,{...await input(space.id,c.id),signing:undefined});
      assert.equal(made.reused,false);assert.equal(state(made),undefined);assert.equal(await versions(made.leaseId),0);
      assert.equal((await query("SELECT count(*)::int AS n FROM app.mgt172_create_signing WHERE org_id=$1 AND lease_id=$2",[ORG_ID,made.leaseId])).rows[0].n,0);
      const handed=await invitation(c.id);
      assert.equal(handed.id,issued.id);assert.equal(handed.lease_id,made.leaseId);
      assert.equal(handed.target_room_id,null);assert.equal(handed.signing_version_id,null);
      assert.ok((await leaseInviteCardsV3(staff,made.leaseId))?.some(c=>c.data.state==="pending"&&c.data.inviteId===issued.id));
      assert.equal((await query("SELECT count(*)::int AS n FROM notifications WHERE org_id=$1 AND lease_id=$2 AND event_type='lease_to_sign'",[ORG_ID,made.leaseId])).rows[0].n,1);
      assert.equal(attempts,before);
    });
    await t.test("MGT-174 pre-lease card uses same room invitation before and after handover",async()=>{
      const space=await target(true),c=await contact(),issued=await issue(space.id,c.id);
      const before=await tenantPageInviteV3(staff,c.id);
      assert.equal(before?.targetId,space.id);
      assert.ok(before?.data.state==="pending");
      assert.equal(before.data.inviteId,issued.id);
      assert.equal(before.data.resend,null,"resend remains unavailable without the resend flag");
      const copied=await issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:space.id,targetId:space.id,tenantPage:true},origin);
      assert.equal(copied.activated,false);
      assert.equal((await invitation(c.id)).id,issued.id,"tenant-page copy reuses the room invitation");
      const made=await createLease(staff,{...await input(space.id,c.id),signing:undefined});
      const after=await tenantPageInviteV3(staff,c.id,made.leaseId);
      assert.deepEqual(after?.data,(await leaseInviteCardsV3(staff,made.leaseId))?.find(card=>card.contactId===c.id)?.data);
      assert.ok(after?.data.state==="pending" && after.data.inviteId===issued.id);
      assert.equal((await query("SELECT count(*)::int AS n FROM invitations WHERE org_id=$1 AND contact_id=$2",[ORG_ID,c.id])).rows[0].n,1);
      assert.equal(await tenantPageInviteV3({...staff,role:"accountant"},c.id,made.leaseId),null);
    });
    await t.test("MGT-174 expired/replaced room invitation retains room association and uses AC3",async()=>{
      const space=await target(true),c=await contact(),issued=await issue(space.id,c.id);
      await query("UPDATE invitations SET status='revoked' WHERE org_id=$1 AND id=$2",[ORG_ID,issued.id]);
      const card=await tenantPageInviteV3(staff,c.id);
      assert.equal(card?.targetId,space.id);
      assert.deepEqual(card?.data,{state:"none",lapsed:true});
    });
    await t.test("MGT-174 A1/B2 former lease history is not a new room association",async()=>{
      const space=await target(true),c=await contact(),old=await issue(space.id,c.id);
      await query("UPDATE invitations SET status='revoked',created_at=now()-interval '10 days' WHERE org_id=$1 AND id=$2",[ORG_ID,old.id]);
      const l=(await query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,'ended','imported',current_date-90,current_date-3,'TWD',900000) RETURNING id`,[ORG_ID,space.property,space.unit,space.id])).rows[0].id;
      await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,l,c.id]);
      assert.equal(await tenantPageInviteV3(staff,c.id),null);
      const former=await tenantOverview(staff,c.id,{enabled:async()=>true,page174:true});
      assert.equal(former.state,"ready");
      if(former.state!=="ready" || former.lease?.state!=="ready") assert.fail();
      assert.equal(former.lease.leases[0].status,"ended");
      assert.equal(former.invite,undefined);assert.equal(former.urgency,undefined);
      const next=await issue(space.id,c.id);
      assert.equal((await tenantPageInviteV3(staff,c.id))?.targetId,space.id);
      assert.ok((await tenantPageInviteV3(staff,c.id))?.data.state==="pending");
      await query("UPDATE invitations SET status='revoked' WHERE id=$1",[next.id]);
      // A new invitation before the most recent move-out is history, even if
      // it is newer than the contractual end date.
      await query("UPDATE invitations SET created_at=now()-interval '2 days' WHERE id=$1",[next.id]);
      await query("UPDATE leases SET moved_out_on=current_date-1 WHERE id=$1",[l]);
      assert.equal(await tenantPageInviteV3(staff,c.id),null);
    });
    await t.test("MGT-174 A1: QR and binding history cannot revive a former tenant",async()=>{
      const space=await target(),other=await target(),c=await contact(),i=await issue(other.id,c.id);
      assert.equal((await web({token:i.token,id:i.id,contact:c.id,lease:"",email:c.email!,kind:"tenant"})).ok,true);
      await addQrApplicant(space.unit,c.id,c.email!);
      await query("UPDATE app.b005_unit_qr_applicants SET created_at=now()-interval '10 days' WHERE org_id=$1 AND contact_id=$2",[ORG_ID,c.id]);
      const user=(await query("SELECT user_id FROM contacts WHERE org_id=$1 AND id=$2",[ORG_ID,c.id])).rows[0].user_id;
      const l=(await query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,terminated_on,currency,rent_amount_minor)
        VALUES($1,$2,$3,$3,'terminated','imported',current_date-90,current_date+30,current_date-2,'TWD',900000) RETURNING id`,[ORG_ID,space.property,space.unit])).rows[0].id;
      await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,l,c.id]);
      await query("UPDATE invitations SET created_at=now()-interval '10 days' WHERE id=$1",[i.id]);
      await query(`INSERT INTO app.unit_bindings(org_id,unit_id,contact_id,user_id,line_identity_hash,status,bound_at)
        VALUES($1,$2,$3,$4,$5,'pending',now()-interval '10 days')`,[ORG_ID,space.unit,c.id,user,hashInviteToken(randomUUID())]);
      assert.equal(await tenantPageInviteV3(staff,c.id),null);
      await query("UPDATE app.unit_bindings SET bound_at=now() WHERE org_id=$1 AND contact_id=$2",[ORG_ID,c.id]);
      assert.equal((await tenantPageInviteV3(staff,c.id))?.targetId,space.id);
      await query("UPDATE app.unit_bindings SET status='lease_linked',lease_id=$3 WHERE org_id=$1 AND contact_id=$2",[ORG_ID,c.id,l]);
      assert.equal(await tenantPageInviteV3(staff,c.id),null);
    });
    await t.test("MGT-174 B2: vacant room SQL archive, occupancy and role boundaries",async()=>{
      for(const entity of ["rooms","units","properties","contacts"] as const) {
        const space=await target(true),c=await contact();
        await issue(space.id,c.id);
        const id={rooms:space.id,units:space.unit,properties:space.property,contacts:c.id}[entity];
        await query(`UPDATE ${entity} SET archived_at=now() WHERE org_id=$1 AND id=$2`,[ORG_ID,id]);
        assert.equal(await tenantPageInviteV3(staff,c.id),null,entity);
      }
      const space=await target(true),c=await contact(),occupied=await contact();
      await issue(space.id,c.id);
      const l=(await query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,'active','imported',current_date-1,current_date+90,'TWD',900000) RETURNING id`,[ORG_ID,space.property,space.unit,space.id])).rows[0].id;
      await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,l,occupied.id]);
      assert.equal(await tenantPageInviteV3(staff,c.id),null);
      const vacant=await target(),unlinked=await contact();await issue(vacant.id,unlinked.id);
      for(const role of ["accountant","maintenance"] as const) assert.equal(await tenantPageInviteV3({...staff,role},unlinked.id),null);
      assert.equal(await tenantPageInviteV3({...staff,kind:"owner",role:null},unlinked.id),null);
      for(const role of ["accountant","maintenance"] as const) {
        const denied={...staff,role,userId:USERS[role],sessionId:await withClient(c=>import("./test-auth-session").then(m=>m.insertTestAuthSession(c,USERS[role])))};
        await assert.rejects(()=>issuePortalInvite(denied,{kind:"tenant",contactId:unlinked.id,pageId:vacant.id,targetId:vacant.id,tenantPage:true},origin),e=>key(e,"errors.forbidden"));
      }
      await assert.rejects(()=>issuePortalInvite({...staff,kind:"owner",role:null},{kind:"tenant",contactId:unlinked.id,pageId:vacant.id,targetId:vacant.id,tenantPage:true},origin),e=>key(e,"errors.forbidden"));

      await flag(false);
      try {assert.equal(await tenantPageInviteV3(staff,unlinked.id),null);}
      finally {await flag(true);}
      const foreign=(await query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Other org') RETURNING id`,[ORG2_ID])).rows[0].id;
      assert.equal(await tenantPageInviteV3(staff,foreign),null);
    });
    await t.test("MGT-174 B2: whole-unit and historical ordering, expired pending and elsewhere",async()=>{
      const a=await target(),b=await target(true),c=await contact(),first=await issue(a.id,c.id);
      const card=await tenantPageInviteV3(staff,c.id);
      assert.equal(card?.targetId,a.id);assert.ok(card?.data.state==="pending");assert.equal(card.data.resend,null);
      await query("UPDATE invitations SET status='revoked',created_at=now()-interval '3 days' WHERE id=$1",[first.id]);
      assert.deepEqual((await tenantPageInviteV3(staff,c.id))?.data,{state:"none",lapsed:true});
      const second=await issue(b.id,c.id);
      await query("UPDATE invitations SET status='expired',created_at=now()-interval '2 days' WHERE id=$1",[second.id]);
      assert.equal((await tenantPageInviteV3(staff,c.id))?.targetId,b.id);
      assert.deepEqual((await tenantPageInviteV3(staff,c.id))?.data,{state:"none",lapsed:true});
      const third=await issue(a.id,c.id);
      await query("UPDATE invitations SET created_at=now()-interval '4 days' WHERE id=$1",[third.id]);
      const elsewhere=await tenantPageInviteV3(staff,c.id);
      assert.equal(elsewhere?.targetId,b.id);assert.equal(elsewhere?.data.state,"elsewhere");
      await query("UPDATE invitations SET expires_at=now()-interval '1 day' WHERE id=$1",[third.id]);
      assert.deepEqual((await tenantPageInviteV3(staff,c.id))?.data,{state:"none",lapsed:true});
      const before=await ruleACounts(),mailBefore=attempts;
      const copied=await issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:b.id,targetId:b.id,tenantPage:true},origin);
      assert.equal(copied.activated,false);assert.equal(attempts,mailBefore);
      const after=await ruleACounts();assert.equal(after.events,before.events);assert.equal(after.outbox,before.outbox);
    });
    await t.test("MGT-174 A3: same-target rotation and unrelated room history",async()=>{
      const a=await target(true),b=await target(true),c=await contact(),first=await issue(a.id,c.id);
      const rotate=(targetId:string)=>issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:targetId,targetId,tenantPage:true,rotate:true},origin);
      const unrelated=await contact();const unrelatedInvite=await issue(b.id,unrelated.id);
      await assert.rejects(()=>rotate(b.id),e=>key(e,"errors.portalMismatch"));
      const before=await ruleACounts(), mailBefore=attempts;
      assert.equal((await rotate(a.id)).activated,false);
      const next=await invitation(c.id);
      assert.notEqual(next.id,first.id);assert.equal(next.target_room_id,a.id);
      assert.equal((await query("SELECT status FROM invitations WHERE id=$1",[first.id])).rows[0].status,"revoked");
      assert.equal((await query("SELECT status FROM invitations WHERE id=$1",[unrelatedInvite.id])).rows[0].status,"pending");
      assert.equal(attempts,mailBefore);
      assert.equal((await ruleACounts()).events,before.events);
      await query("UPDATE invitations SET status='revoked' WHERE id=ANY($1::uuid[])",[[next.id,unrelatedInvite.id]]);
      const other=await issue(b.id,c.id);
      await assert.rejects(()=>rotate(a.id),e=>key(e,"errors.portalRenew"));
      assert.equal((await invitation(c.id)).id,other.id);
      assert.equal((await invitation(c.id)).status,"pending");
    });
    await t.test("MGT-174 A3: lease rotation preserves conflicting pending owner/other lease/room",async()=>{
      for(const kind of ["owner","lease","room"] as const) {
        const c=await contact(),space=await target(true),other=await target(true);
        const made=await createLease(staff,{...await input(space.id,c.id),signing:undefined});
        await query("UPDATE invitations SET status='revoked' WHERE org_id=$1 AND contact_id=$2 AND status='pending'",[ORG_ID,c.id]);
        const current=await issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:made.leaseId,leaseId:made.leaseId,tenantPage:true},origin);
        assert.equal(current.activated,false);
        const same=await invitation(c.id);
        assert.equal((await issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:made.leaseId,leaseId:made.leaseId,tenantPage:true,rotate:true},origin)).activated,false);
        assert.equal((await query("SELECT status FROM invitations WHERE id=$1",[same.id])).rows[0].status,"revoked");
        await query("UPDATE invitations SET status='revoked' WHERE org_id=$1 AND contact_id=$2 AND status='pending'",[ORG_ID,c.id]);
        if(kind==="room") await issue(other.id,c.id);
        else if(kind==="owner") {
          await query("UPDATE contacts SET is_owner=true WHERE id=$1",[c.id]);
          await issuePortalInvite(staff,{kind:"owner",contactId:c.id,pageId:c.id},origin);
        } else {
          const otherContact=await contact();
          const otherLease=await createLease(staff,{...await input(other.id,otherContact.id),signing:undefined});
          await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')",[ORG_ID,otherLease.leaseId,c.id]);
          await issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:otherLease.leaseId,leaseId:otherLease.leaseId},origin);
        }
        const conflict=await invitation(c.id);
        assert.equal(conflict.status,"pending");
        await assert.rejects(()=>issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:made.leaseId,leaseId:made.leaseId,tenantPage:true,rotate:true},origin),e=>key(e,"errors.portalRenew"));
        assert.deepEqual(await invitation(c.id),conflict);
      }
    });
    await t.test("AC1/2/3 constraints, scoped RLS, exact target, pending projection",async()=>{
      const space=await target(true),c=await contact(),other=await target(false,ORG2_ID);
      const issued=await issue(space.id,c.id);
      const row=await invitation(c.id);
      assert.equal(row.target_room_id,space.id);
      assert.equal(row.lease_id,null);
      const again=await issue(space.id,c.id);
      assert.equal(again.id,issued.id);
      assert.equal(hashInviteToken(again.token)===hashInviteToken(issued.token),true);
      const state=await readRoomInviteState(staff,space.id);
      assert.equal(state?.length,1);
      assert.equal(state?.[0].state,"pending");
      assert.ok(state?.[0].state==="pending" && state[0].maskedEmail.includes("***@"));
      assert.equal((await describeInviteIdentity(issued.token,"tenant"))?.places.length,1);
      const mail=await svc(null,async c=>{
        await c.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);
        return prepareInvitationMail(c,{orgId:ORG_ID,sourceKind:"invitation",sourceId:issued.id,origin,envV2:true,now:new Date()});
      });
      assert.ok(mail.state==="ready" && mail.message.text.includes("MGT172 synthetic"));

      const coast=await tx(USERS.coastAdmin,async client=>({
        selected:(await client.query("SELECT id FROM invitations WHERE id=$1",[issued.id])).rowCount,
        writable:(await client.query("UPDATE invitations SET status='accepted' WHERE id=$1",[issued.id])).rowCount,
      }),{orgId:ORG2_ID,environment:"live"});
      assert.deepEqual(coast,{selected:0,writable:0});
      const otherStaff:Session={...staff,orgId:ORG2_ID,liveOrgId:ORG2_ID,userId:USERS.coastAdmin,
        sessionId:await withClient(c=>import("./test-auth-session").then(m=>m.insertTestAuthSession(c,USERS.coastAdmin)))};
      await query("UPDATE platform_settings SET value=$1 WHERE key='room_invite_v1'",[{enabled:true,allowed_org_ids:[ORG_ID,ORG2_ID]}]);
      const oldOtherFlags=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG2_ID])).rows[0].feature_flags;
      await query(`UPDATE organizations SET feature_flags=feature_flags||'{"room_invite_v1":true}'::jsonb WHERE id=$1`,[ORG2_ID]);
      try {assert.deepEqual(await readRoomInviteState(otherStaff,space.id),[]);
        assert.equal(await tenantPageInviteV3(otherStaff,c.id),null);}
      finally{await flag(true);await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG2_ID,oldOtherFlags]);}
      for (const kind of ["tenant","owner"] as const) assert.equal(await readRoomInviteState({...staff,kind,role:null},space.id),null);
      await withClient(async client=>{
        await client.query("BEGIN");try{
          await client.query("SET LOCAL ROLE anon");
          const selected=await client.query("SELECT id FROM invitations WHERE id=$1",[issued.id]).catch(e=>{assert.equal(e.code,"42501");return {rowCount:0};});
          assert.equal(selected.rowCount,0);
        }finally{await client.query("ROLLBACK");}
      });
      const fresh=await contact();
      const lease=(await query("SELECT id FROM leases WHERE org_id=$1 LIMIT 1",[ORG_ID])).rows[0].id;
      const insert=(l:string|null,r:string|null,u:string|null)=>query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,target_room_id,target_unit_id,code_hash)
        VALUES($1,'tenant',$2,$3,$4,$5,$6)`,[ORG_ID,fresh.id,l,r,u,hashInviteToken(randomUUID())]);
      await assert.rejects(()=>insert(null,null,null),sqlstate("23514"));
      await assert.rejects(()=>insert(lease,space.id,null),sqlstate("23514"));
      await assert.rejects(()=>insert(null,null,other.id),sqlstate("23503"));
      await assert.rejects(()=>query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,code_hash)
        VALUES($1,'tenant',$2,$3,$4)`,[ORG_ID,c.id,lease,hashInviteToken(randomUUID())]),sqlstate("23505"));
    });
    await t.test("AC1 occupied or archived target refuses; AC2 creates new contact with link",async()=>{
      const space=await target(),c=await contact();
      const occupied=await createLease(staff,await input(space.id,c.id));
      assert.ok(occupied.leaseId);
      const another=await contact();
      await assert.rejects(()=>issue(space.id,another.id),e=>key(e,"errors.portalMismatch"));
      const archived=await target();
      await query("UPDATE units SET archived_at=now() WHERE id=$1",[archived.id]);
      await assert.rejects(()=>issue(archived.id,another.id),e=>key(e,"errors.notFound"));
      const vacant=await target(true);
      const created=await issuePortalInvite(staff,{kind:"tenant",contactId:"",pageId:vacant.id,targetId:vacant.id,
        roomContact:{name:"Synthetic fixture",phone:"0912000001",email:""}},origin);
      assert.equal(created.activated,false);
      if(!created.activated){assert.equal(created.email,"");assert.ok(created.url.includes("/accept/"));}
    });
    // MGT-172 UI round AC2/AC5: exactly the panel writer's new-contact shape,
    // followed by the wizard handover. No link or token in the assertions.
    await t.test("UI panel-shaped room invite creates a contact and is handed over without a second invitation",async()=>{
      const space=await target(true);
      const issued=await issuePortalInvite(staff,{kind:"tenant",contactId:"",pageId:space.id,targetId:space.id,
        roomContact:{name:"Synthetic panel fixture",phone:"+886912000002",email:""}},origin);
      assert.equal(issued.activated,false);
      const before=await readRoomInviteState(staff,space.id);
      const pending=before?.find(row=>row.state==="pending"&&row.contactId===issued.contactId);
      assert.ok(pending?.state==="pending");
      const made=await createLease(staff,{...await input(space.id,issued.contactId),signing:undefined});
      const handed=await invitation(issued.contactId);
      assert.equal(handed.id,pending.inviteId);
      assert.equal(handed.lease_id,made.leaseId);
      assert.equal(handed.target_room_id,null);
      assert.equal((await query("SELECT count(*)::int AS n FROM invitations WHERE org_id=$1 AND contact_id=$2",[ORG_ID,issued.contactId])).rows[0].n,1);
      assert.ok((await leaseInviteCardsV3(staff,made.leaseId))?.some(card=>card.data.state==="pending"&&card.data.inviteId===pending.inviteId));
    });
    await t.test("AC2 web + LINE accepts room and whole_unit targets, remembers target, creates no lease membership",async()=>{
      for(const room of [true,false]) for(const via of ["web","line"] as const){
        const space=await target(room),c=await contact(),issued=await issue(space.id,c.id);
        const fixture={token:issued.token,id:issued.id,contact:c.id,lease:"",email:c.email!,kind:"tenant" as const};
        if(via==="web") assert.equal((await web(fixture)).ok,true);
        else assert.equal(await (await line(fixture)).run(),200);
        assert.deepEqual(await membership(c.id),{joined:true,leases:0});
        const remembered=await invitation(c.id);
        assert.equal(remembered.status,"accepted");assert.equal(remembered.target_room_id,room?space.id:null);assert.equal(remembered.target_unit_id,room?null:space.unit);assert.equal(remembered.lease_id,null);
        assert.ok((await readRoomInviteState(staff,space.id))?.some(r=>r.state==="joined"&&r.contactId===c.id));
        assert.deepEqual((await tenantPageInviteV3(staff,c.id))?.data,{state:"joined"});
        const joinedAudit=(await query(`SELECT new_row->>'email' AS masked FROM audit_log
          WHERE org_id=$1 AND table_name='invitations' AND row_id=$2 AND new_row->>'status'='accepted'`,[ORG_ID,issued.id])).rows;
        assert.ok(joinedAudit.length>0 && joinedAudit.every(r=>typeof r.masked==="string"&&r.masked.includes("*")&&r.masked!==c.email));

      }
    });
    await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',$1)
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[{enabled:true,allowed_org_ids:[ORG_ID]}]);
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"record_archive":true}'::jsonb WHERE id=$1`,[ORG_ID]);
    for (const kind of ["room","whole_unit"] as const) {
      await t.test(`AC2/5 archived ${kind}: web and LINE refuse without writes; fresh lease refuses`,async()=>{
        const space=await target(kind==="room"),c=await contact(),issued=await issue(space.id,c.id);
        const fixture={token:issued.token,id:issued.id,contact:c.id,lease:"",email:c.email!,kind:"tenant" as const};
        const join=await line(fixture), byEmail=await emailJoin(fixture);
        const ref={kind:kind==="room"?"room" as const:"unit" as const,id:space.id};
        const view=await archiveView(staff,ref);
        assert.equal(view.state,"ready");
        if(view.state!=="ready") assert.fail("Archive view unavailable");
        assert.equal((await archiveCommand(staff,{ref,desired:"archived",expectedVersion:view.observed.version,
          renderedScope:archiveScope(staff),reason:"MGT-172 archive regression",requestId:randomUUID()})).state,"changed");
        const snapshot=async()=>({
          portal:await facts(fixture),
          membership:await membership(c.id),
          lines:(await query(`SELECT
            (SELECT count(*)::int FROM app.b033_line_identities) AS identities,
            (SELECT count(*)::int FROM line_account_links) AS links,
            (SELECT count(*)::int FROM app.b033_line_flows) AS flows,
            (SELECT md5(coalesce(string_agg(row_to_json(f)::text,'' ORDER BY id),'')) FROM app.b033_line_flows f
              WHERE invitation_id=$1) AS flow_state,
            (SELECT md5(coalesce(string_agg(row_to_json(l)::text,'' ORDER BY key_hash),'')) FROM app.b033_line_limits l) AS limits`,[issued.id])).rows[0],
          leases:(await query("SELECT count(*)::int AS n FROM leases WHERE org_id=$1 AND unit_id=$2",[ORG_ID,space.unit])).rows[0].n,
          deliveries:attempts,
        });
        const before=await snapshot();
        // Assert the discriminant first so a failed acceptance cannot print a session.
        const result=await byEmail();
        assert.equal(result.ok,false);
        if(!result.ok) {
          assert.equal(result.error,"invalid");
          assert.equal(result.kind,"tenant");
        }
        assert.deepEqual(await snapshot(),before,"web refusal preserves the pending invitation and membership");
        assert.equal(await join.run(),404);
        assert.deepEqual(await snapshot(),before,"LINE refusal preserves the pending invitation and flow");
        const data=await input(space.id,c.id);
        // Fresh lease ancestry admission rejects archived targets before hand-over is reached.
        await assert.rejects(()=>createLease(staff,data),e=>key(e,"errors.notFound"));
        assert.deepEqual(await snapshot(),before,"no lease or invitation hand-over on the archived target");
      });
    }
    await t.test("AC4 old unit QR membership projects on the unit without using its secret",async()=>{
      const space=await target();
      const existing=(await query<{id:string;user_id:string}>(`SELECT id,user_id FROM contacts
        WHERE org_id=$1 AND user_id IS NOT NULL AND is_tenant AND archived_at IS NULL LIMIT 1`,[ORG_ID])).rows[0];
      assert.ok(existing);
      await query(`INSERT INTO app.unit_bindings(org_id,unit_id,contact_id,user_id,line_identity_hash,status)
        VALUES($1,$2,$3,$4,$5,'pending')`,[ORG_ID,space.unit,existing.id,existing.user_id,hashInviteToken(randomUUID())]);
      assert.ok((await readRoomInviteState(staff,space.id))?.some(r=>r.state==="joined"&&r.contactId===existing.id));
    });
    for (const room of [true,false]) await t.test(`AC5/7 ${room?"room":"whole_unit"} handover same row/link, one first signing email, replay no new version/mail`,async()=>{
      const space=await target(room),c=await contact(),issued=await issue(space.id,c.id),data=await input(space.id,c.id);
      const before=attempts;
      const created=await createLease(staff,data);
      assert.equal(state(created)?.state,"email");
      const after=await invitation(c.id);
      assert.equal(after.id,issued.id);assert.equal(after.lease_id,created.leaseId);
      assert.equal(after.target_room_id,null);assert.equal(after.target_unit_id,null);
      assert.equal(after.signing_version_id,state(created)?.versionId);
      assert.ok((await query("SELECT EXISTS(SELECT 1 FROM portal_invite_secrets WHERE invitation_id=$1 AND token=$2) AS same",[issued.id,issued.token])).rows[0].same);
      assert.equal((await query("SELECT count(*)::int AS n FROM invitations WHERE org_id=$1 AND contact_id=$2",[ORG_ID,c.id])).rows[0].n,1);
      assert.equal(attempts,before+1);
      assert.equal((await query("SELECT app.b005_resend_used($1,$2) AS used",[ORG_ID,issued.id])).rows[0].used,false);
      const settled=(await query("SELECT outcome,settled_at IS NOT NULL AS settled FROM app.mgt172_create_signing WHERE org_id=$1 AND lease_id=$2",[ORG_ID,created.leaseId])).rows[0];
      assert.deepEqual(settled,{outcome:"email",settled:true});
      const snapshot=await replaySnapshot(created.leaseId,[c.id]);
      const replay=await createLease(staff,data);
      assert.equal(replay.leaseId,created.leaseId);assert.equal(state(replay)?.versionId,state(created)?.versionId);
      assert.deepEqual(state(replay),state(created));
      assert.equal(await replaySnapshot(created.leaseId,[c.id]),snapshot);
      assert.equal(await versions(created.leaseId),1);assert.equal(attempts,before+1);
    });
    // Spec-Change: CoS 12/07 Rule A — static elsewhere conflicts now refuse
    // before create, but the ordinary no-signing create and elsewhere card remain.
    for (const coTenant of [false,true]) await t.test(`Rule A: ${coTenant?"co-tenant":"tenant"} pending on another lease leaves no writes`,async()=>{
      const a=await target(),b=await target(),c=await contact(),other=await contact();
      const first=await createLease(staff,await input(a.id,c.id));
      const pending=await invitation(c.id);
      assert.equal(pending.lease_id,first.leaseId);
      assert.equal(pending.status,"pending");
      const before=await replaySnapshot(first.leaseId,[c.id,other.id]);
      await assertRuleARefusal(await input(b.id,coTenant?other.id:c.id,coTenant?[c.id]:[]),"Invitation unavailable: errors.portalRenew");
      assert.equal(await replaySnapshot(first.leaseId,[c.id,other.id]),before);
    });
    await t.test("AC5 / MGT-160-AC9 pending room A invitation stays elsewhere when a lease is created for room B, including explicit rotation",async()=>{
      const a=await target(true),b=randomUUID(),c=await contact();
      await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R2','suite')",[b,ORG_ID,a.unit]);
      const issued=await issue(a.id,c.id),pending=await invitation(c.id);
      // Spec-Change: MGT-172 — a room's own pending invitation remains visible even
      // when its contact has a non-ended lease on a sibling room.
      const invitedAt=(await query<{created_at:Date}>("SELECT created_at FROM invitations WHERE org_id=$1 AND id=$2",[ORG_ID,issued.id])).rows[0].created_at;
      const roomPending=[{state:"pending",inviteId:issued.id,contactId:c.id,name:"MGT172",
        invitedAt:invitedAt.toISOString(),maskedEmail:`${c.email![0]}***@example.invalid`}];
      assert.deepEqual(await readRoomInviteState(staff,a.id),roomPending);
      await assert.rejects(()=>issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:b,targetId:b,rotate:true},origin),
        e=>key(e,"errors.portalRenew"));
      assert.deepEqual(await invitation(c.id),pending);
      assert.equal(pending.target_room_id,a.id);
      assert.equal(pending.lease_id,null);
      const data=await input(b,c.id);
      await assertRuleARefusal(data,"Invitation unavailable: errors.portalRenew");
      await assertRuleARefusal(await input(b,(await contact()).id,[c.id]),"Invitation unavailable: errors.portalRenew");
      const made=await createLease(staff,{...data,signing:undefined});
      assert.ok(made.leaseId);
      assert.equal((await query("SELECT target_room_id FROM leases WHERE org_id=$1 AND id=$2",[ORG_ID,made.leaseId])).rows[0].target_room_id,b);
      assert.deepEqual(await invitation(c.id),pending);
      assert.equal((await query("SELECT count(*)::int AS n FROM invitations WHERE org_id=$1 AND contact_id=$2",[ORG_ID,c.id])).rows[0].n,1);
      // Main's MGT-160-AC9 rule is a read-only elsewhere card and refusal to issue/send for the other lease.
      assert.deepEqual((await leaseInviteCardsV3(staff,made.leaseId))?.find(card=>card.contactId===c.id)?.data,
        {state:"elsewhere",role:"tenant",place:"MGT172 synthetic U R",href:`/m/rooms/${a.id}`});
      assert.deepEqual(await readRoomInviteState(staff,a.id),roomPending);
      await assert.rejects(()=>issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:made.leaseId,leaseId:made.leaseId,rotate:true},origin),
        e=>key(e,"errors.portalRenew"));
      assert.equal(state(made),undefined);
      assert.equal(await versions(made.leaseId),0);
      assert.deepEqual(await invitation(c.id),pending);
      assert.equal((await query("SELECT EXISTS(SELECT 1 FROM portal_invite_secrets WHERE invitation_id=$1 AND token=$2) AS same",[issued.id,issued.token])).rows[0].same,true);
      // No signing receipt was ever reserved for the static refusal. The
      // terminal post-commit/replay invariant is covered by the race cases below.
      assert.equal((await query("SELECT 1 FROM app.mgt172_create_signing WHERE org_id=$1 AND lease_id=$2",[ORG_ID,made.leaseId])).rowCount,0);
    });
    // Preserve round 7's terminal-elsewhere replay coverage, now as a true
    // post-commit race rather than a conflict already present during preflight.
    await t.test("Rule A: room invitation issued after lease commit keeps frame 4; revoke does not restart signing",async t=>{
      const a=await target(true),b=randomUUID(),c=await contact();
      await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R2','suite')",[b,ORG_ID,a.unit]);
      const data=await input(b,c.id),before=attempts;
      const originalQuery=Client.prototype.query;
      const leaseConnections=new Set<Client>();
      let issued=false;
      const spy=t.mock.method(Client.prototype,"query",(async function(this:Client,sql:string,params?:unknown[]){
        const result=await (originalQuery as (this:Client,s:string,p?:unknown[])=>Promise<unknown>).call(this,sql,params);
        if(sql.includes("INSERT INTO app.mgt172_create_signing") && params?.[2]===data.idempotencyKey) leaseConnections.add(this);
        if(sql==="COMMIT" && leaseConnections.has(this) && !issued){
          issued=true;
          // Same existing invite entry, on the now-vacant sibling. Suppress
          // its generic notice so this fixture tests only the signing outcome.
          const roomInvite=await issuePortalInvite(staff,{kind:"tenant",contactId:c.id,pageId:a.id,targetId:a.id,signing:true},origin);
          assert.equal(roomInvite.activated,false);
        }
        return result;
      }) as Client["query"]);
      let made:Awaited<ReturnType<typeof createLease>>;
      try {made=await createLease(staff,data);} finally {spy.mock.restore();}
      assert.equal(issued,true);
      assert.deepEqual(state(made),{state:"unavailable"});
      assert.equal(await versions(made.leaseId),0);
      assert.equal(attempts,before);
      const pending=await invitation(c.id);
      assert.equal(pending.target_room_id,a.id);
      assert.equal(pending.lease_id,null);
      await query("UPDATE invitations SET status='revoked' WHERE org_id=$1 AND id=$2",[ORG_ID,pending.id]);
      await assertReadOnlyReplay(data,made.leaseId,[c.id]);
    });
    await t.test("AC7 wizard-shaped create signs, issues once, settles and replays without another email",async()=>{
      const c=await contact(),space=await target(true),form=await wizardForm(space.id,c.id),before=attempts;
      const options=await esignFlowV3.sendFormForCreate(staff,{roomId:space.id,tenantContactId:c.id});
      assert.deepEqual(options.tenants,[{contactId:c.id,name:"MGT172",joined:false}]);
      assert.ok(options.companySigners.some(s=>s.id===staff.userId));
      const made=await createLeaseFromForm(staff,form);
      assert.equal(made.reused,false); assert.equal(state(made)?.state,"email");
      assert.equal(await versions(made.leaseId),1);
      const i=await invitation(c.id);
      assert.equal(i.lease_id,made.leaseId); assert.equal(i.signing_version_id,state(made)?.versionId);
      assert.equal(i.status,"pending");
      assert.equal(attempts,before+1); assert.equal(await readCreateSigningDelivery(staff,i.id),"accepted");
      const receipt=(await query(`SELECT request_id,outcome,settled_at,version_id FROM app.mgt172_create_signing
        WHERE org_id=$1 AND lease_id=$2`,[ORG_ID,made.leaseId])).rows;
      assert.equal(receipt.length,1); assert.equal(receipt[0].request_id,form.get("idempotencyKey"));
      assert.equal(receipt[0].outcome,"email"); assert.ok(receipt[0].settled_at);
      assert.equal(receipt[0].version_id,i.signing_version_id);
      assert.equal((await query("SELECT count(*)::int AS n FROM app.mgt172_invite_delivery WHERE org_id=$1 AND invitation_id=$2",[ORG_ID,i.id])).rows[0].n,1);
      const replay=await createLeaseFromForm(staff,form);
      assert.equal(replay.reused,true); assert.equal(replay.leaseId,made.leaseId);
      assert.equal(await versions(made.leaseId),1); assert.equal(attempts,before+1);
      assert.deepEqual(await invitation(c.id),i);
    });
    await t.test("AC9 wizard-shaped create for joined tenant notifies in app without email",async()=>{
      const c=await contact(),space=await target(),issued=await issue(space.id,c.id);
      assert.equal((await web({token:issued.token,id:issued.id,contact:c.id,lease:"",email:c.email!,kind:"tenant"})).ok,true);
      const options=await esignFlowV3.sendFormForCreate(staff,{roomId:space.id,tenantContactId:c.id});
      assert.deepEqual(options.tenants,[{contactId:c.id,name:"MGT172",joined:true}]);
      const before=attempts,made=await createLeaseFromForm(staff,await wizardForm(space.id,c.id));
      assert.equal(state(made)?.state,"notified"); assert.equal(attempts,before);
      assert.equal(await versions(made.leaseId),1);
      assert.equal((await query(`SELECT count(*)::int AS n FROM app.b001s3_esign_notices
        WHERE org_id=$1 AND version_id=$2 AND kind='esign_sign_requested'`,[ORG_ID,state(made)?.versionId])).rows[0].n,1);
    });
    await t.test("AC8 no email gets a pending link; AC5/7 co-tenant room handover keeps id/token and each receives one email",async()=>{
      const no=await contact(false),space=await target();
      const before=attempts;
      const created=await createLease(staff,await input(space.id,no.id));
      assert.equal(state(created)?.state,"link");
      assert.equal(await readCreateSigningDelivery(staff,(await invitation(no.id)).id),"link");
      assert.ok((await leaseInviteCardsV3(staff,created.leaseId))?.some(c=>c.data.state==="pending"&&c.data.delivery==="link"));
      assert.equal(attempts,before);
      const a=await contact(),b=await contact(),next=await target(true);
      const coInvite=await issue(next.id,b.id);
      const co=await createLease(staff,await input(next.id,a.id,[b.id]));
      assert.equal(state(co)?.state,"email");assert.equal(attempts,before+2);
      assert.equal((await invitation(a.id)).lease_id,co.leaseId);
      const handed=await invitation(b.id);
      assert.equal(handed.lease_id,co.leaseId);assert.equal(handed.id,coInvite.id);
      assert.equal(handed.target_room_id,null);
      assert.equal((await query("SELECT EXISTS(SELECT 1 FROM portal_invite_secrets WHERE invitation_id=$1 AND token=$2) AS same",[coInvite.id,coInvite.token])).rows[0].same,true);
    });
    for (const invalid of ["expired","revoked"] as const) await t.test(`AC5 ${invalid} room invitation is never handed over`,async()=>{
      const space=await target(true),c=await contact(),issued=await issue(space.id,c.id);
      if(invalid==="expired") await query("UPDATE invitations SET expires_at=now()-interval '1 day' WHERE org_id=$1 AND id=$2",[ORG_ID,issued.id]);
      else await query("UPDATE invitations SET status='revoked' WHERE org_id=$1 AND id=$2",[ORG_ID,issued.id]);
      const made=await createLease(staff,await input(space.id,c.id));
      assert.ok(made.leaseId);
      const original=(await query("SELECT lease_id,target_room_id,target_unit_id,signing_version_id FROM invitations WHERE org_id=$1 AND id=$2",[ORG_ID,issued.id])).rows[0];
      assert.deepEqual(original,{lease_id:null,target_room_id:space.id,target_unit_id:null,signing_version_id:null});
    });
    await t.test("AC4 pending B005 QR applicant projects as joined independently of unit bindings",async()=>{
      const space=await target(),c=await contact(),other=await target(),i=await issue(other.id,c.id);
      assert.equal((await web({token:i.token,id:i.id,contact:c.id,lease:"",email:c.email!,kind:"tenant"})).ok,true);
      await addQrApplicant(space.unit,c.id,c.email!);
      assert.deepEqual(await readRoomInviteState(staff,space.id),[{state:"joined",contactId:c.id,name:"MGT172"}]);
    });
    await t.test("AC4 handed-over room contact with old QR membership disappears on pending and active lease",async()=>{
      const space=await target(true),c=await contact(),i=await issue(space.id,c.id);
      assert.ok((await readRoomInviteState(staff,space.id))?.some(r=>r.contactId===c.id));
      const made=await createLease(staff,await input(space.id,c.id));
      assert.equal((await invitation(c.id)).id,i.id);
      assert.equal((await invitation(c.id)).lease_id,made.leaseId);
      // Keep a unit QR candidate even after the room target is cleared, so the
      // active-lease exclusion (not just the absence of a room target) is tested.
      await addQrApplicant(space.unit,c.id,c.email!);
      assert.equal((await query("SELECT 1 FROM app.mgt172_unit_qr_joined($1,$2) WHERE contact_id=$3",[ORG_ID,space.unit,c.id])).rowCount,1);
      assert.deepEqual(await readRoomInviteState(staff,space.id),[]);
      // Disposable fixture: the projection must also exclude the contact once
      // the lease is active, while its old QR membership is still present.
      assert.equal((await query("UPDATE leases SET status='active' WHERE org_id=$1 AND id=$2 RETURNING id",[ORG_ID,made.leaseId])).rowCount,1);
      assert.deepEqual(await readRoomInviteState(staff,space.id),[]);
    });
    await t.test("AC4 unit-wide QR joiner on a non-ended lease is absent from sibling room",async()=>{
      const space=await target(true),sibling=randomUUID(),c=await contact(),i=await issue(space.id,c.id);
      await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'Sibling','suite')",[sibling,ORG_ID,space.unit]);
      assert.equal((await web({token:i.token,id:i.id,contact:c.id,lease:"",email:c.email!,kind:"tenant"})).ok,true);
      await addQrApplicant(space.unit,c.id,c.email!);
      assert.deepEqual(await readRoomInviteState(staff,sibling),[{state:"joined",contactId:c.id,name:"MGT172"}]);
      const made=await createLease(staff,await input(space.id,c.id));
      assert.equal((await query("SELECT 1 FROM app.mgt172_unit_qr_joined($1,$2) WHERE contact_id=$3",[ORG_ID,space.unit,c.id])).rowCount,1);
      assert.equal((await query("SELECT 1 FROM leases WHERE org_id=$1 AND id=$2 AND status NOT IN ('ended','terminated','cancelled')",[ORG_ID,made.leaseId])).rowCount,1);
      assert.deepEqual(await readRoomInviteState(staff,sibling),[]);
    });
    await t.test("AC7 cotenant_portal_invite OFF refuses lease create without writes",async()=>{
      const space=await target(true),a=await contact(),b=await contact(),i=await issue(space.id,b.id);
      const data=await input(space.id,a.id,[b.id]);
      const snapshot=async()=>({
        counts:(await query(`SELECT
          (SELECT count(*)::int FROM leases) AS leases,
          (SELECT count(*)::int FROM lease_parties) AS parties,
          (SELECT count(*)::int FROM invitations) AS invites,
          (SELECT count(*)::int FROM app.mgt172_create_signing) AS receipts,
          (SELECT count(*)::int FROM app.mgt172_invite_delivery) AS deliveries,
          (SELECT count(*)::int FROM esign_versions) AS versions,
          (SELECT count(*)::int FROM auth.users) AS users,
          (SELECT count(*)::int FROM audit_log) AS audits`)).rows[0],
        a:await membership(a.id),b:await membership(b.id),invite:await invitation(b.id),attempts,
        same:(await query("SELECT EXISTS(SELECT 1 FROM portal_invite_secrets WHERE invitation_id=$1 AND token=$2) AS same",[i.id,i.token])).rows[0].same,
      });
      await query("UPDATE organizations SET feature_flags=feature_flags||'{\"cotenant_portal_invite\":false}'::jsonb WHERE id=$1",[ORG_ID]);
      try {
        const before=await snapshot();
        await assert.rejects(()=>createLease(staff,data),e=>key(e,"errors.portalMismatch"));
        assert.deepEqual(await snapshot(),before);
      } finally {
        await query("UPDATE organizations SET feature_flags=feature_flags||'{\"cotenant_portal_invite\":true}'::jsonb WHERE id=$1",[ORG_ID]);
      }
    });
    await t.test("AC9 LINE-only joined tenant card survives esign OFF and room flag OFF",async()=>{
      const space=await target(true),c=await contact();
      const old=(await query("SELECT value FROM platform_settings WHERE key='plt59_line_join'")).rows[0].value;
      const oldOrg=(await query("SELECT feature_flags FROM organizations WHERE id=$1",[ORG_ID])).rows[0].feature_flags;
      try {
        await query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'",[{enabled:true,allowed_org_ids:[ORG_ID],expires_at:"2099-12-31T00:00:00Z"}]);
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"plt59_line_join":true,"esign":false}'::jsonb WHERE id=$1`,[ORG_ID]);
        const i=await issue(space.id,c.id),join=await line({token:i.token,id:i.id,contact:c.id,lease:"",email:c.email!,kind:"tenant"});
        assert.equal(await join.callback(await join.start()),200);
        // Spec-Change: PLT-59 PR 3 (#487) — a LINE-only join without credentials requires portal consent; refused and rolled back without it.
        assert.equal(await join.run(true,null),403);
        assert.equal(await join.run(true,"true"),200);
        const made=await createLease(staff,await input(space.id,c.id));
        const facts=(await query(`SELECT (u.encrypted_password IS NULL OR btrim(u.encrypted_password)='') AS passwordless,
          app.mgt172_contact_joined(c.org_id,c.id) AS joined FROM contacts c JOIN auth.users u ON u.id=c.user_id
          WHERE c.org_id=$1 AND c.id=$2`,[ORG_ID,c.id])).rows[0];
        assert.deepEqual(facts,{passwordless:true,joined:true});
        assert.deepEqual(await leaseInviteCardsV3(staff,made.leaseId),[]);
        await query(`UPDATE organizations SET feature_flags=feature_flags||'{"esign":true}'::jsonb WHERE id=$1`,[ORG_ID]);
        process.env.ESIGN_ENABLED="false";
        assert.deepEqual(await leaseInviteCardsV3(staff,made.leaseId),[]);
        await flag(false);
        // Spec-Change: PLT-74-AC7 — with room invitations off, the page used to offer an invitation to a tenant who joined with LINE alone.
        assert.deepEqual(await leaseInviteCardsV3(staff,made.leaseId),[]);
      } finally {
        process.env.ESIGN_ENABLED="true";
        await query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'",[old]);
        await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG_ID,oldOrg]);
        await flag(true);
      }
    });
    await t.test("AC10 owner_tenant owner rejection is visible in result and Today; retry preserves lease/version and resend",async()=>{
      const space=await target(),c=await contact(),i=await issue(space.id,c.id);
      assert.equal((await web({token:i.token,id:i.id,contact:c.id,lease:"",email:c.email!,kind:"tenant"})).ok,true);
      const owner=(await query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,display_name,email,locale)
        VALUES($1,true,'Synthetic owner',$2,'zh-TW') RETURNING id`,[ORG_ID,newTestMailbox()])).rows[0];
      await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id) VALUES($1,$2,$3)",[ORG_ID,space.property,owner.id]);
      const before=attempts;
      reject=true;
      try {
        const made=await createLease(staff,await input(space.id,c.id,[],"owner_tenant"));
        const ownInvite=await invitation(owner.id);
        const result=state(made);
        assert.equal(result?.state,"send_failed");
        assert.deepEqual(result?.invitations,[{invitationId:ownInvite.id,state:"rejected"}]);
        assert.equal(ownInvite.signing_version_id,result?.versionId);
        const resendRows=async()=>(await query("SELECT count(*)::int AS n FROM app.b005_resend_requests WHERE org_id=$1 AND source_id=$2",[ORG_ID,ownInvite.id])).rows[0].n;
        assert.equal(await resendRows(),0);
        assert.equal(await versions(made.leaseId),1);
        assert.equal(attempts,before+1);
        const turns=await readInviteFailureTurns(staff);
        assert.ok(turns.state==="ready"&&turns.rows.some(r=>r.invitationId===ownInvite.id&&r.leaseId===made.leaseId&&r.name==="Synthetic owner"&&r.kind==="invite_send_failed"));
        reject=false;
        assert.equal(await retryCreateSigningMail(staff,{invitationId:ownInvite.id,requestId:randomUUID()}),"accepted");
        assert.equal(attempts,before+2);
        assert.equal(await versions(made.leaseId),1);
        assert.equal((await query("SELECT 1 FROM leases WHERE org_id=$1 AND id=$2",[ORG_ID,made.leaseId])).rowCount,1);
        assert.deepEqual(await invitation(owner.id),ownInvite);
        assert.equal((await query("SELECT app.b005_resend_used($1,$2) AS used",[ORG_ID,ownInvite.id])).rows[0].used,false);
        assert.equal(await resendRows(),0);
        const after=await readInviteFailureTurns(staff);
        assert.ok(after.state==="ready"&&!after.rows.some(r=>r.invitationId===ownInvite.id));
      } finally {reject=false;}
    });
    // Spec-Change: MGT-172 — round 6 option 1, keep main's single-version owner invitation.
    await t.test("MGT-172 shared unjoined owner: preserve the existing signing refusal and later ordinary send",async t=>{
      const a=await target(),b=await target(),tenant1=await contact(),tenant2=await contact();
      const owner=(await query<{id:string;email:string}>(`INSERT INTO contacts(org_id,is_owner,display_name,email,locale)
        VALUES($1,true,'Synthetic owner',$2,'zh-TW') RETURNING id,email::text`,[ORG_ID,newTestMailbox()])).rows[0];
      const originalOwner=(await query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,display_name,email,locale)
        VALUES($1,true,'Synthetic original owner',$2,'zh-TW') RETURNING id`,[ORG_ID,newTestMailbox()])).rows[0];
      await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id) VALUES($1,$2,$3),($1,$4,$5)",
        [ORG_ID,a.property,owner.id,b.property,originalOwner.id]);
      const firstBefore=recipients.length;
      const first=await createLease(staff,await input(a.id,tenant1.id,[],"owner_tenant"));
      const ownerInvite=await invitation(owner.id);
      assert.equal(state(first)?.state,"email");
      assert.ok(ownerInvite && ownerInvite.status==="pending");
      assert.equal(ownerInvite.signing_version_id,state(first)?.versionId);
      assert.deepEqual(recipients.slice(firstBefore).sort(),[owner.email,tenant1.email!].sort());
      assert.equal(await versions(first.leaseId),1);
      assert.equal((await query("SELECT 1 FROM app.mgt172_invite_delivery WHERE org_id=$1 AND lease_id=$2 AND state='accepted'",[ORG_ID,first.leaseId])).rowCount,2);
      const firstSnapshot=async()=>(await query<{snapshot:string}>(`SELECT jsonb_build_object(
        'lease',(SELECT to_jsonb(l) FROM leases l WHERE l.org_id=$1 AND l.id=$2),
        'cases',(SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM esign_cases c WHERE c.org_id=$1 AND c.lease_id=$2),
        'versions',(SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.org_id=$1 AND c.lease_id=$2),
        'invitations',(SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM invitations i WHERE i.org_id=$1 AND (i.lease_id=$2 OR i.contact_id=$3)),
        'delivery',(SELECT jsonb_agg(to_jsonb(d) ORDER BY d.invitation_id) FROM app.mgt172_invite_delivery d WHERE d.org_id=$1 AND d.lease_id=$2),
        'receipt',(SELECT to_jsonb(r) FROM app.mgt172_create_signing r WHERE r.org_id=$1 AND r.lease_id=$2)
        )::text AS snapshot`,[ORG_ID,first.leaseId,owner.id])).rows[0].snapshot;
      const firstRows=await firstSnapshot();
      const data=await input(b.id,tenant2.id,[],"owner_tenant");
      assert.ok(data.signing && data.idempotencyKey);
      const signing=data.signing;
      const requestId=data.idempotencyKey;
      let second:Awaited<ReturnType<typeof createLease>>|undefined;
      const secondLeaseRows=async()=>(await query<{id:string}>(`SELECT id FROM leases
        WHERE org_id=$1 AND (idempotency_key=$2 OR target_unit_id=$3) ORDER BY id`,[ORG_ID,requestId,b.id])).rows;
      const deliveries=async(leaseId:string)=>(await query("SELECT 1 FROM app.mgt172_invite_delivery WHERE org_id=$1 AND lease_id=$2",[ORG_ID,leaseId])).rowCount;
      const receipt=async(leaseId:string)=>(await query<{case_id:string|null;version_id:string|null;request_id:string;joined_count:number;input_digest:string;outcome:string|null;started_at:Date;settled_at:Date|null}>(`
        SELECT case_id,version_id,request_id,joined_count,input_digest,outcome,started_at,settled_at FROM app.mgt172_create_signing WHERE org_id=$1 AND lease_id=$2`,[ORG_ID,leaseId])).rows;
      const assertRefused=async(leaseId:string)=>{
        assert.equal(await versions(leaseId),0);
        assert.equal((await query("SELECT 1 FROM esign_cases WHERE org_id=$1 AND lease_id=$2",[ORG_ID,leaseId])).rowCount,0);
        assert.equal(await deliveries(leaseId),0);
        const rows=await receipt(leaseId);
        assert.equal(rows.length,1);
        assert.equal(rows[0].request_id,requestId);
        assert.equal(rows[0].case_id,null);
        assert.equal(rows[0].version_id,null);
        assert.equal(rows[0].outcome,"unavailable");
        assert.ok(rows[0].started_at && rows[0].settled_at);
        // The post-commit owner conflict must refuse before phase 1 makes a fresh tenant invitation.
        assert.equal(await invitation(tenant2.id),undefined);
        assert.equal(await readCreateSigningBannerState(staff,leaseId),"unavailable");
        assert.equal((await esignFlowV3.view(staff,leaseId)).mode,"none");
        assert.equal((await esignFlowV3.sendForm(staff,leaseId)).onlineSendBlocked,false);
        const counts=(await query(`WITH invites AS (
          SELECT id FROM invitations WHERE org_id=$1 AND lease_id=$2
        ), events AS (
          SELECT id FROM app.b028_notification_events WHERE org_id=$1 AND source_table='invitations'
            AND source_id IN (SELECT id FROM invites)
        )
        SELECT
          (SELECT count(*)::int FROM events) AS events,
          (SELECT count(*)::int FROM app.b028_delivery_attempts WHERE org_id=$1
            AND (source_id IN (SELECT id FROM invites) OR source_id IN (SELECT id FROM events))) AS attempts,
          (SELECT count(*)::int FROM deliveries d JOIN notifications n ON n.org_id=d.org_id AND n.id=d.notification_id
            WHERE n.org_id=$1 AND n.lease_id=$2) AS outbox,
          (SELECT count(*)::int FROM invites) AS invites`,[ORG_ID,leaseId])).rows[0];
        assert.deepEqual(counts,{events:0,attempts:0,outbox:0,invites:0});
        // Compare entire canonical row contents without printing any invitation data.
        assert.ok((await firstSnapshot())===firstRows,"lease 1 rows changed during refused create");
      };
      await t.test("Rule A: static shared-owner binding refuses before lease write",async()=>{
        await query("UPDATE property_owners SET owner_contact_id=$4 WHERE org_id=$1 AND property_id=$2 AND owner_contact_id=$3",
          [ORG_ID,b.property,originalOwner.id,owner.id]);
        try {
          await assertRuleARefusal(data,"Unavailable");
          assert.deepEqual(await secondLeaseRows(),[]);
          assert.ok((await firstSnapshot())===firstRows,"lease 1 rows changed during refused create");
        } finally {
          await query("UPDATE property_owners SET owner_contact_id=$4 WHERE org_id=$1 AND property_id=$2 AND owner_contact_id=$3",
            [ORG_ID,b.property,owner.id,originalOwner.id]);
        }
      });
      await t.test("1: ownership changes after lease commit; lease 2 kept, frame 4, no signing/delivery/mail and lease 1 byte-identical",async t=>{
        const before=attempts;
        const outboxCounts=async()=>(await query(`SELECT
          (SELECT count(*)::int FROM app.b028_notification_events WHERE org_id=$1) AS events,
          (SELECT count(*)::int FROM app.b028_delivery_attempts WHERE org_id=$1) AS attempts,
          (SELECT count(*)::int FROM app.mgt172_invite_delivery WHERE org_id=$1) AS deliveries,
          (SELECT count(*)::int FROM notifications WHERE org_id=$1) AS notices`,[ORG_ID])).rows[0];
        const beforeOutbox=await outboxCounts();
        // Let the actual lease transaction commit first. A second connection
        // then updates ownership before the create-signing adapter can read it.
        const originalQuery=Client.prototype.query;
        const leaseConnections=new Set<Client>();
        let changed=false;
        const spy=t.mock.method(Client.prototype,"query",(async function(this:Client,sql:string,params?:unknown[]){
          const result=await (originalQuery as (this:Client,s:string,p?:unknown[])=>Promise<unknown>).call(this,sql,params);
          if(sql.includes("INSERT INTO app.mgt172_create_signing") && params?.[2]===requestId) leaseConnections.add(this);
          if(sql==="COMMIT" && leaseConnections.has(this) && !changed) {
            assert.equal((await secondLeaseRows()).length,1,"lease must be visible on a separate connection");
            assert.equal((await query("UPDATE property_owners SET owner_contact_id=$4 WHERE org_id=$1 AND property_id=$2 AND owner_contact_id=$3",
              [ORG_ID,b.property,originalOwner.id,owner.id])).rowCount,1);
            changed=true;
          }
          return result;
        }) as Client["query"]);
        try { second=await createLease(staff,data); } finally { spy.mock.restore(); }
        assert.equal(changed,true,"concurrent ownership change ran after lease commit");
        assert.equal(second.reused,false);
        assert.deepEqual(state(second),{state:"unavailable"});
        assert.deepEqual(await secondLeaseRows(),[{id:second.leaseId}]);
        assert.equal(attempts,before);
        assert.deepEqual(await outboxCounts(),beforeOutbox);
        await assertRefused(second.leaseId);
      });
      await t.test("2: accept the original owner invitation, then ordinary send3 succeeds and mails lease 2 tenant once",async t=>{
        assert.ok(second);
        const originalReceipt=await receipt(second.leaseId);
        const before=attempts;
        // Even while the owner invitation is pending, the original create request is safe to repeat.
        const replay=await createLease(staff,data);
        assert.equal(replay.leaseId,second.leaseId);
        assert.equal(replay.reused,true);
        assert.deepEqual(state(replay),{state:"unavailable"});
        assert.deepEqual(await secondLeaseRows(),[{id:second.leaseId}]);
        await assertRefused(second.leaseId);
        assert.equal(attempts,before);
        const token=await svc(null,c=>readPortalTokenForSigning(c,ORG_ID,ownerInvite.id));
        assert.ok(token,"original owner invitation must remain usable");
        assert.equal((await web({token,id:ownerInvite.id,contact:owner.id,lease:"",email:owner.email,kind:"owner"})).ok,true);
        assert.equal((await invitation(owner.id)).status,"accepted");
        assert.equal((await invitation(owner.id)).id,ownerInvite.id);
        await t.test("round 7: owner accepted, refused create remains read-only before ordinary send",async()=>{
          await assertReadOnlyReplay(data,second!.leaseId,[owner.id,tenant2.id]);
        });
        const mailBefore=recipients.length;
        // Same entry and arguments as actionEsignSend3; intentionally no create receipt/request id.
        const {pdf,pair,foreign,companySignerId,signBy}=signing;
        const sent=await sendSigning3(staff,{leaseId:second.leaseId,pdf,pair,foreign,companySignerId,signBy},origin);
        assert.equal(sent.leaseId,second.leaseId);
        assert.equal(await versions(second.leaseId),1);
        assert.equal((await query("SELECT 1 FROM esign_versions WHERE id=$1 AND status='sent'",[sent.versionId])).rowCount,1);
        assert.equal(recipients.slice(mailBefore).filter(to=>to===tenant2.email).length,1);
        assert.equal(await deliveries(second.leaseId),0);
        assert.deepEqual(await receipt(second.leaseId),originalReceipt);
      });
      await t.test("3: same create request after ordinary send does not create a second lease or version",async()=>{
        assert.ok(second);
        const leaseId=second.leaseId;
        const before=attempts;
        const originalReceipt=await receipt(second.leaseId);
        const sentVersions=async()=>(await query<{id:string;status:string}>(`SELECT v.id,v.status FROM esign_versions v
          JOIN esign_cases c ON c.id=v.case_id WHERE c.org_id=$1 AND c.lease_id=$2 ORDER BY v.id`,[ORG_ID,leaseId])).rows;
        const originalVersions=await sentVersions();
        assert.equal(originalVersions.length,1);
        assert.equal(originalVersions[0].status,"sent");
        const replay=await createLease(staff,data);
        assert.equal(replay.reused,true);
        assert.equal(replay.leaseId,second.leaseId);
        assert.deepEqual(state(replay),{state:"unavailable"});
        assert.deepEqual(await secondLeaseRows(),[{id:second.leaseId}]);
        assert.deepEqual(await sentVersions(),originalVersions);
        assert.deepEqual(await receipt(second.leaseId),originalReceipt);
        assert.equal(await deliveries(second.leaseId),0);
        assert.equal(attempts,before);
      });
      await t.test("round 7: expired ordinary-send invitation is unchanged on create replay",async()=>{
        // Primary lease creation provisions a user; keep that primary for the
        // idempotency lookup and use a separate, genuinely userless co-tenant.
        const space=await target(),primary=await contact(),cotenant=await contact();
        const expiryData=await input(space.id,primary.id,[cotenant.id]);
        assert.ok(expiryData.signing);
        const before=attempts;
        process.env.ESIGN_ENABLED="false";
        let made:Awaited<ReturnType<typeof createLease>>;
        try { made=await createLease(staff,expiryData); } finally { process.env.ESIGN_ENABLED="true"; }
        assert.equal(made.reused,false);
        assert.deepEqual(state(made),{state:"unavailable"});
        assert.deepEqual(await membership(cotenant.id),{joined:false,leases:1});
        assert.equal(await invitation(cotenant.id),undefined);
        assert.equal(await versions(made.leaseId),0);
        assert.equal(await deliveries(made.leaseId),0);
        assert.equal(attempts,before);
        const {pdf,pair,foreign,companySignerId,signBy}=expiryData.signing;
        const mailBefore=recipients.length;
        const sent=await sendSigning3(staff,{leaseId:made.leaseId,pdf,pair,foreign,companySignerId,signBy},origin);
        assert.equal(sent.leaseId,made.leaseId);
        const pending=await invitation(cotenant.id);
        assert.ok(pending,"ordinary send must issue a tenant invitation");
        assert.equal(pending.lease_id,made.leaseId);
        assert.equal(pending.status,"pending");
        assert.ok(pending.signing_version_id,"ordinary invitation must be bound");
        assert.equal(pending.signing_version_id,sent.versionId);
        assert.equal(await versions(made.leaseId),1);
        assert.equal(await deliveries(made.leaseId),0);
        assert.equal(recipients.slice(mailBefore).filter(to=>to===cotenant.email).length,1);
        // Model elapsed wall-clock time in the disposable fixture. A normal
        // invitation UPDATE resets expires_at to the immutable version deadline.
        await withClient(async client=>{
          await client.query("BEGIN");
          try {
            await client.query("SET LOCAL session_replication_role = replica");
            assert.equal((await client.query(`WITH deadline AS (SELECT clock_timestamp()-interval '1 second' AS past_deadline)
              UPDATE esign_versions v SET sign_by=deadline.past_deadline,state=jsonb_set(v.state,'{signBy}',to_jsonb(deadline.past_deadline))
              FROM esign_cases c,deadline WHERE c.id=v.case_id AND c.org_id=$1 AND c.lease_id=$2 AND v.id=$3`,
            [ORG_ID,made.leaseId,sent.versionId])).rowCount,1);
            assert.equal((await client.query(`UPDATE invitations i SET expires_at=v.sign_by FROM esign_versions v
              WHERE i.org_id=$1 AND i.id=$2 AND i.signing_version_id=v.id AND v.id=$3`,[ORG_ID,pending.id,sent.versionId])).rowCount,1);
            await client.query("COMMIT");
          } catch(error) { await client.query("ROLLBACK"); throw error; }
        });
        const expired=await invitation(cotenant.id);
        assert.deepEqual(expired,pending);
        assert.equal((await query(`SELECT 1 FROM invitations i JOIN esign_versions v ON v.id=i.signing_version_id
          WHERE i.org_id=$1 AND i.id=$2 AND i.status='pending' AND v.status='sent'
            AND i.expires_at=v.sign_by AND i.expires_at<clock_timestamp()`,[ORG_ID,pending.id])).rowCount,1);
        const noticeDeliveries=async()=>(await query(`SELECT count(*)::int AS n FROM deliveries d
          JOIN notifications n ON n.id=d.notification_id AND n.org_id=d.org_id
          WHERE n.org_id=$1 AND n.lease_id=$2`,[ORG_ID,made.leaseId])).rows[0].n;
        const deliveryCount=await noticeDeliveries();
        await assertReadOnlyReplay(expiryData,made.leaseId,[primary.id,cotenant.id]);
        assert.deepEqual(await invitation(cotenant.id),expired);
        assert.equal(await versions(made.leaseId),1);
        assert.equal(await deliveries(made.leaseId),0);
        assert.equal(await noticeDeliveries(),deliveryCount);
      });
      await t.test("round 7: ordinary version voided, refused create stays read-only",async()=>{
        assert.ok(second);
        const version=(await query<{id:string;case_id:string}>(`SELECT v.id,v.case_id FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.org_id=$1 AND c.lease_id=$2`,[ORG_ID,second.leaseId])).rows[0];
        await esignFlowV3.step(staff,{type:"void",caseId:version.case_id,versionId:version.id,reason:"Synthetic fixture"});
        assert.equal((await query("SELECT status FROM esign_versions WHERE id=$1",[version.id])).rows[0].status,"voided");
        await assertReadOnlyReplay(data,second.leaseId,[owner.id,tenant2.id]);
      });
    });
    await t.test("round 7: committed start without outcome is never retried",async()=>{
      const c=await contact(),space=await target(),data=await input(space.id,c.id);
      process.env.ESIGN_ENABLED="false";
      let made:Awaited<ReturnType<typeof createLease>>;
      try { made=await createLease(staff,data); } finally { process.env.ESIGN_ENABLED="true"; }
      assert.deepEqual(state(made),{state:"unavailable"});
      // Fixture models the persisted state of a process stopped after lease commit.
      const started=await query(`UPDATE app.mgt172_create_signing SET outcome=NULL,settled_at=NULL
        WHERE org_id=$1 AND lease_id=$2 AND started_at IS NOT NULL AND version_id IS NULL AND outcome='unavailable'`,[ORG_ID,made.leaseId]);
      assert.equal(started.rowCount,1);
      await assertReadOnlyReplay(data,made.leaseId,[c.id]);
    });
    await t.test("AC9 joined gets no email and existing bell source",async()=>{
      const c=await contact(),space=await target(),issued=await issue(space.id,c.id);
      assert.equal((await web({token:issued.token,id:issued.id,contact:c.id,lease:"",email:c.email!,kind:"tenant"})).ok,true);
      const before=attempts;
      const joined=await createLease(staff,await input(space.id,c.id));
      assert.equal(state(joined)?.state,"notified");assert.equal(attempts,before);
      assert.equal(await versions(joined.leaseId),1);
      assert.equal((await query(`SELECT count(*)::int AS n FROM app.b001s3_esign_notices
        WHERE org_id=$1 AND version_id=$2 AND kind='esign_sign_requested'`,[ORG_ID,state(joined)?.versionId])).rows[0].n,1);
      assert.equal((await query("SELECT count(*)::int AS n FROM invitations WHERE org_id=$1 AND contact_id=$2",[ORG_ID,c.id])).rows[0].n,1);
      assert.equal((await query(`SELECT count(*)::int AS n FROM notifications n JOIN deliveries d ON d.notification_id=n.id AND d.org_id=n.org_id
        WHERE n.org_id=$1 AND n.lease_id=$2 AND n.recipient_contact_id=$3 AND n.event_type='lease_to_sign' AND d.channel='line'`,[ORG_ID,joined.leaseId,c.id])).rows[0].n,1);
    });
    await t.test("AC10 synchronous rejection keeps lease/version/invite; retry is not a resend",async()=>{
      const c=await contact(),space=await target(),data=await input(space.id,c.id);
      const before=attempts;reject=true;
      const made=await createLease(staff,data);const i=await invitation(c.id);
      assert.equal(state(made)?.state,"send_failed");assert.equal(await versions(made.leaseId),1);
      assert.equal(i.lease_id,made.leaseId);assert.equal(await readCreateSigningDelivery(staff,i.id),"rejected");
      assert.ok((await leaseInviteCardsV3(staff,made.leaseId))?.some(c=>c.data.state==="pending"&&c.data.delivery==="rejected"));
      const turns=await readInviteFailureTurns(staff);
      assert.ok(turns.state==="ready"&&turns.rows.some(r=>r.invitationId===i.id));
      const off={state:"off"} as const;
      const row=todayMineRows({payments:off,rentals:off,overdue:off,roomUnits:{},inviteFailures:turns})
        .find(row=>row.type==="inviteFailure"&&row.row.invitationId===i.id);
      assert.ok(row);
      assert.equal(todayRowHref(row,{}),`/m/leases/${made.leaseId}#tenant-invite`);
      await createLease(staff,data);assert.equal(attempts,before+1);
      reject=false;
      const requestId=randomUUID();
      assert.equal(await retryCreateSigningMail(staff,{invitationId:i.id,requestId}),"accepted");
      await retryCreateSigningMail(staff,{invitationId:i.id,requestId});
      assert.equal(attempts,before+2);assert.equal(await versions(made.leaseId),1);
      assert.equal((await query("SELECT app.b005_resend_used($1,$2) AS used",[ORG_ID,i.id])).rows[0].used,false);
      const audit=(await query(`SELECT new_row->>'email' AS masked FROM audit_log
        WHERE org_id=$1 AND event_type='mgt172_invite_delivery' AND new_row->>'invitationId'=$2 ORDER BY occurred_at`,[ORG_ID,i.id])).rows;
      assert.equal(audit.length,2);assert.ok(audit.every(a=>typeof a.masked==="string"&&a.masked.includes("***@")));
    });
    // Spec-Change: MGT-172 — simulate only unsent outcomes, with the real
    // claim/settlement SQL and local mail capture. Never synthesize a failed
    // delivery from a row whose provider was already called.
    for (const initial of ["paused","queued"] as const) await t.test(`round 9: ${initial} unsent delivery Today and retry eligibility, one concurrent send, no resend`,async t=>{
      const c=await contact(),space=await target(),data=await input(space.id,c.id),before=attempts;
      const originalQuery=Client.prototype.query;
      let interrupted=false;
      const mock=t.mock.method(Client.prototype,"query",(async function(this:Client,sql:string,params?:unknown[]){
        if(!interrupted && (initial==="queued"
          ? sql.includes("FOR UPDATE OF d") && sql.includes("app.mgt172_invite_delivery")
          : sql.includes("AND d.attempt_id=$3 AND d.state='sending'") && sql.includes("SELECT 1"))) {
          interrupted=true;
          return {rows:[],rowCount:0};
        }
        return (originalQuery as (this:Client,s:string,p?:unknown[])=>Promise<unknown>).call(this,sql,params);
      }) as Client["query"]);
      let made:Awaited<ReturnType<typeof createLease>>;
      try { made=await createLease(staff,data); }
      finally { mock.mock.restore(); }
      assert.equal(interrupted,true);
      const i=await invitation(c.id);
      assert.equal(state(made)?.state,"unavailable");
      assert.equal(await readCreateSigningDelivery(staff,i.id),initial);
      assert.equal(attempts,before);
      const visible=async()=>{
        const turns=await readInviteFailureTurns(staff);
        assert.equal(turns.state,"ready");
        return turns.state==="ready"&&turns.rows.some(r=>r.invitationId===i.id&&r.kind==="invite_send_failed");
      };
      const delivery=async()=>(await query("SELECT state,attempt_ids,updated_at FROM app.mgt172_invite_delivery WHERE org_id=$1 AND invitation_id=$2",[ORG_ID,i.id])).rows[0];
      if(initial==="queued"){
        const fresh=await delivery();
        assert.deepEqual(fresh.attempt_ids,[]);
        assert.equal(await visible(),false);
        assert.equal(await retryCreateSigningMail(staff,{invitationId:i.id,requestId:randomUUID()}),"queued");
        assert.deepEqual(await delivery(),fresh);
        assert.equal(attempts,before);
        await query("UPDATE app.mgt172_invite_delivery SET updated_at=clock_timestamp()-interval '11 minutes' WHERE org_id=$1 AND invitation_id=$2",[ORG_ID,i.id]);
      }
      assert.equal(await visible(),true);
      const requests:string[]=[randomUUID(),randomUUID()];
      await Promise.all(requests.map(requestId=>retryCreateSigningMail(staff,{invitationId:i.id,requestId})));
      assert.equal(await readCreateSigningDelivery(staff,i.id),"accepted");
      assert.equal(attempts,before+1);
      const done=await delivery();
      assert.equal(done.attempt_ids.filter((id:string)=>requests.includes(id)).length,1);
      assert.equal(await visible(),false);
      assert.equal(await versions(made.leaseId),1);
      assert.deepEqual(await invitation(c.id),i);
      assert.equal((await query("SELECT app.b005_resend_used($1,$2) AS used",[ORG_ID,i.id])).rows[0].used,false);
      assert.equal((await query("SELECT count(*)::int AS n FROM app.b005_resend_requests WHERE org_id=$1 AND source_id=$2",[ORG_ID,i.id])).rows[0].n,0);
    });
    // Spec-Change: MGT-172 — an independent join ends the Today failure turn
    // without consuming the invitation; email correction still requires rotation.
    await t.test("round 10: rejected delivery disappears from Today after independent join; retry does not send",async()=>{
      const c=await contact(),space=await target(),before=attempts;
      reject=true;
      try {
        const made=await createLease(staff,await input(space.id,c.id)),i=await invitation(c.id);
        assert.equal(state(made)?.state,"send_failed");
        assert.equal(i.status,"pending");
        assert.equal(await readCreateSigningDelivery(staff,i.id),"rejected");
        assert.equal(attempts,before+1);
        const visible=async()=>{
          const turns=await readInviteFailureTurns(staff);
          assert.equal(turns.state,"ready");
          return turns.state==="ready"&&turns.rows.some(r=>r.invitationId===i.id&&r.kind==="invite_send_failed");
        };
        const joined=async()=>(await query("SELECT app.mgt172_contact_joined($1,$2) AS joined",[ORG_ID,c.id])).rows[0].joined;
        assert.equal(await joined(),false);
        assert.equal(await visible(),true);
        const delivery=async()=>(await query(`SELECT state,attempt_id,attempt_ids,updated_at FROM app.mgt172_invite_delivery
          WHERE org_id=$1 AND invitation_id=$2`,[ORG_ID,i.id])).rows[0];
        const rejected=await delivery();
        reject=false;
        // An email mismatch must remain actionable for rotation, not authorize a send.
        await query("UPDATE contacts SET email=$3 WHERE org_id=$1 AND id=$2",[ORG_ID,c.id,`${randomUUID()}@example.invalid`]);
        assert.equal(await visible(),true);
        assert.equal(await retryCreateSigningMail(staff,{invitationId:i.id,requestId:randomUUID()}),"rejected");
        assert.deepEqual(await delivery(),rejected);
        assert.equal(attempts,before+1);
        await query("UPDATE contacts SET email=$3 WHERE org_id=$1 AND id=$2",[ORG_ID,c.id,c.email]);
        // Model the pre-provisioned user's independent sign-in, not invite acceptance.
        const activated=await query(`UPDATE auth.users u SET last_sign_in_at=clock_timestamp()
          FROM contacts ct WHERE ct.org_id=$1 AND ct.id=$2 AND u.id=ct.user_id`,[ORG_ID,c.id]);
        assert.equal(activated.rowCount,1);
        assert.equal(await joined(),true);
        assert.deepEqual(await invitation(c.id),i);
        assert.equal(await visible(),false);
        assert.equal(await retryCreateSigningMail(staff,{invitationId:i.id,requestId:randomUUID()}),"rejected");
        assert.equal(attempts,before+1);
        assert.deepEqual(await delivery(),rejected);
        assert.deepEqual(await invitation(c.id),i);
        assert.equal(await versions(made.leaseId),1);
      } finally { reject=false; }
    });
    await t.test("AC10 rejected retry with the same request ID does not send again or consume resend",async()=>{
      const c=await contact(),space=await target(),data=await input(space.id,c.id);
      const before=attempts;
      reject=true;
      try {
        const made=await createLease(staff,data),i=await invitation(c.id);
        assert.equal(state(made)?.state,"send_failed");
        assert.equal(await readCreateSigningDelivery(staff,i.id),"rejected");
        assert.equal(attempts,before+1);
        const requestId=randomUUID();
        assert.equal(await retryCreateSigningMail(staff,{invitationId:i.id,requestId}),"rejected");
        assert.equal(attempts,before+2);
        const delivery=async()=>(await query(`SELECT state,attempt_id,attempt_ids,updated_at FROM app.mgt172_invite_delivery
          WHERE org_id=$1 AND invitation_id=$2`,[ORG_ID,i.id])).rows[0];
        const rejected=await delivery();
        assert.equal(rejected.attempt_id,requestId);
        assert.deepEqual(rejected.attempt_ids,[data.idempotencyKey,requestId]);
        const resendUsed=async()=>(await query("SELECT app.b005_resend_used($1,$2) AS used",[ORG_ID,i.id])).rows[0].used;
        assert.equal(await resendUsed(),false);
        reject=false;
        assert.equal(await retryCreateSigningMail(staff,{invitationId:i.id,requestId}),"rejected");
        assert.equal(attempts,before+2);
        assert.deepEqual(await delivery(),rejected);
        assert.equal(await resendUsed(),false);
        // A different explicit retry still works: rejected was a genuinely claimable state.
        assert.equal(await retryCreateSigningMail(staff,{invitationId:i.id,requestId:randomUUID()}),"accepted");
        assert.equal(attempts,before+3);
        assert.equal(await resendUsed(),false);
        assert.equal(await versions(made.leaseId),1);
        assert.deepEqual(await invitation(c.id),i);
      } finally { reject=false; }
    });
  } finally {
    setEmailBinding(undefined);
    await query("UPDATE platform_settings SET value=$1 WHERE key='room_invite_v1'",[oldFlag]);
    if(oldArchiveFlag) await query("UPDATE platform_settings SET value=$1 WHERE key='record_archive'",[oldArchiveFlag.value]);
    else await query("DELETE FROM platform_settings WHERE key='record_archive'");
    await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[ORG_ID,oldOrgFlags]);
    for(const k of ["ESIGN_ENABLED","ESIGN_V3_MAIL_ENABLED","MAIL_PROVIDER","CONDOLA_SITE_URL"]){
      if(prior[k]===undefined)delete process.env[k];else process.env[k]=prior[k];
    }
    await cleanup();
  }
});
