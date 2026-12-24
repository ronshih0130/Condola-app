// MGT-177-AC9. A private disposable clone, HTTP blocked and mail captured locally.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { normalizeContactPhone } from "../lib/owner-contact";
import { describeInviteForPage, resetPassword } from "./auth";
import { issue, line, meta, password, setup, staff, web, type Fixture } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { query, withClient } from "./db";
import { createLease } from "./domain";
import { esignFlowV3 } from "./esign/v3";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { tenantPageInviteV3 } from "./invite-card";
import { emailJoinContextOn, sendInviteEmailCode } from "./line/invite-email-code";
import { acceptLineLink, inviteJoinViewOn, lineTransaction } from "./line/login-link";
import { LineError } from "./line/login-token";
import { lineInviteEntry } from "./line/tenant-entry";
import { useEmailBinding } from "./mail";
import { readMgt175List } from "./mgt175-lists";
import { hashInviteToken, issuePortalInvite, lockPortalContact, mintedLoginEmail, newInviteToken } from "./portal-invite";
import { portalResendControl, resendPortalInvite } from "./portal-resend";
import { readRoomInviteState } from "./room-invite";
import { closeDirectoryEdit, directoryContactEditView, directoryEditStatus, editDirectoryContact } from "./tenant-directory-edit";
import { insertTestAuthSession } from "./test-auth-session";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

const address = () => `${randomUUID()}@example.com`;
const origin = "https://example.com";
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
let manager: Session, deliveries = 0;
const previous = process.env.ESIGN_ENABLED;
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  staff.consent = buildStoredConsent("reconsent");
  manager = { ...staff, userId: USERS.manager, role: "manager", sessionId: await withClient(c => insertTestAuthSession(c, USERS.manager)) };
  for (const key of ["tenant_directory_edit", "room_invite_v1", "INVITE_RESEND_RESULTS"]) {
    await query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, {enabled:true,allowed_org_ids:[ORG_ID]}]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID,key]);
  }
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"esign":true}'::jsonb WHERE id=$1`,[ORG_ID]);
  process.env.ESIGN_ENABLED = "true";
  useEmailBinding({ send: async () => { deliveries++; return {ok:true,messageId:"local"}; } });
});
test.after(async () => {
  useEmailBinding(null);
  if (previous === undefined) delete process.env.ESIGN_ENABLED; else process.env.ESIGN_ENABLED = previous;
  try { await cleanup?.(); } finally { await clone?.cleanup(); }
});

async function newRoom() {
  const p = randomUUID(), u = randomUUID();
  const roomId = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')",[p,ORG_ID,p]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')",[u,ORG_ID,p]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')",[roomId,ORG_ID,u]);
  return roomId;
}

async function tenant(room = false): Promise<Fixture> {
  const contact = randomUUID(), email = address();
  await query(`INSERT INTO contacts(id,org_id,is_tenant,display_name,email,phone_e164)
    VALUES($1,$2,true,'Fixture',$3,'+12025550101')`,[contact,ORG_ID,email]);
  let lease: string;
  if (room) {
    lease = await newRoom();
  } else {
    lease = (await query(`SELECT lp.lease_id FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id
      WHERE c.org_id=$1 AND c.user_id=$2 AND lp.role='primary' ORDER BY lp.lease_id LIMIT 1`,[ORG_ID,USERS.tenant])).rows[0].lease_id;
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')",[ORG_ID,lease,contact]);
  }
  const invitation = await issuePortalInvite(staff,{kind:"tenant",contactId:contact,pageId:lease,
    ...(room ? {targetId:lease} : {leaseId:lease})},origin);
  assert.ok(!invitation.activated);
  const id = (await query("SELECT id FROM invitations WHERE contact_id=$1 AND status='pending'",[contact])).rows[0].id;
  return {id,token:invitation.token,contact,lease,email,kind:"tenant"};
}

async function view(f: Fixture, actor = staff) {
  const data = await directoryContactEditView(actor,f.contact);
  assert.ok(data.state==="enabled");
  return data;
}
async function edit(f: Fixture, change: {email?:string;phone?:string;name?:string} = {email:address()}, actor = staff) {
  const data = await view(f,actor);
  return {contactId:f.contact,requestId:randomUUID(),expected:data.expected,name:data.name,
    email:data.email??"",phone:data.phone??"",...change};
}
async function state(f: Fixture) {
  return (await query(`SELECT c.email::text,c.phone_e164,c.user_id,i.status,
    EXISTS(SELECT 1 FROM portal_invite_secrets s WHERE s.invitation_id=i.id) AS secret,
    EXISTS(SELECT 1 FROM audit_log a WHERE a.org_id=i.org_id AND a.table_name='invitations'
      AND a.row_id=i.id::text AND a.action='update' AND a.reason='tenant_contact_corrected'
      AND a.actor_user_id=$3 AND a.occurred_at IS NOT NULL AND a.old_row->>'status'='pending'
      AND a.new_row->>'status'='revoked' AND NOT (a.new_row ? 'code_hash' OR a.old_row ? 'code_hash')
      AND a.xmin=i.xmin AND EXISTS (
        SELECT 1 FROM app.b015_edit_commands cmd WHERE cmd.org_id=i.org_id AND cmd.actor_id=$3
          AND cmd.requested_contact_id=c.id AND cmd.outcome='changed' AND cmd.xmin=i.xmin)) AS atomic
    FROM invitations i JOIN contacts c ON c.org_id=i.org_id AND c.id=i.contact_id
    WHERE i.org_id=$1 AND i.id=$2`,[ORG_ID,f.id,manager.userId])).rows[0];
}

async function wizardTenant() {
  const email=address();
  const {leaseId:lease,tenantUserId:user}=await createLease(staff,{roomId:await newRoom(),tenantName:"Fixture",
    tenantPhone:"+12025550101",tenantEmail:email,lineUserId:"",startDate:"2027-03-01",endDate:"2028-02-29",
    rentMajor:9000,depositMonths:2,depositReason:"",dueDay:5,splitMethod:"even",periodStart:"2027-03-01",
    periodEnd:"2027-03-31",billTotalMajor:null,usageKwh:null,rateMajor:null,rateSource:"fixed_rate",
    overrideReason:"",subUsages:[],idempotencyKey:randomUUID()},undefined,true);
  const contact=(await query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2",[ORG_ID,user])).rows[0].id;
  const invite=await issuePortalInvite(staff,{kind:"tenant",contactId:contact,pageId:lease,leaseId:lease},origin);
  assert.ok(!invite.activated && invite.email===email);
  assert.ok((await query("SELECT 1 FROM auth.users WHERE id=$1 AND email=$2 AND encrypted_password IS NULL",[user,email])).rowCount);
  const id=(await query("SELECT id FROM invitations WHERE contact_id=$1 AND status='pending'",[contact])).rows[0].id;
  return {contact,user,lease,email,kind:"tenant" as const,id,token:invite.token};
}

async function checkLogin(f:Fixture & {user:string}, email:string|null) {
  const {rows:[row]}=await query(`SELECT u.email, p.email=u.email AS matches,
    u.recovery_token='' AND u.confirmation_token='' AS cleared
    FROM auth.users u JOIN profiles p USING(id) WHERE u.id=$1`,[f.user]);
  assert.ok(row.matches && row.cleared && (email ? row.email===email : mintedLoginEmail(row.email)));
  assert.equal((await query("SELECT 1 FROM auth.users WHERE lower(email)=lower($1)",[f.email])).rowCount,0);
}

async function localReset(user:string) {
  const token=randomUUID();
  await query(`INSERT INTO auth_password_resets(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')`,
    [user,createHash("sha256").update(token).digest("hex")]);
  return token;
}
const openLink=async(token:string)=>(await query("SELECT 1 FROM auth_password_resets WHERE token_hash=$1 AND used_at IS NULL",
  [createHash("sha256").update(token).digest("hex")])).rowCount;
const setPassword=(user:string)=>query("UPDATE auth.users SET encrypted_password=crypt($2,gen_salt('bf')) WHERE id=$1",[user,password]);

test("MGT-177-AC9 wizard correction invalidates old recovery links before reissue and password join",async()=>{
  const f=await wizardTenant(), intent=await edit(f), token=await localReset(f.user);
  await query("UPDATE auth.users SET recovery_token=$2,confirmation_token=$3 WHERE id=$1",[f.user,randomUUID(),randomUUID()]);
  // Spec-Change: PLT-81-AC11, a sign-in without a password has no reset at all; the correction still ends the open link itself.
  assert.equal(await openLink(token),1);
  await withClient(async c=>{
    await c.query("BEGIN");
    try {
      await c.query("SELECT id FROM auth.users WHERE id=$1 FOR UPDATE",[f.user]);
      assert.deepEqual(await editDirectoryContact(staff,intent,"v3"),{status:"busy"});
    } finally {await c.query("ROLLBACK");}
  });
  assert.equal((await state(f)).status,"pending");
  const saved=await editDirectoryContact(staff,intent,"v3");
  assert.ok(saved.status==="recorded" && saved.outcome==="changed");
  assert.equal((await state(f)).status,"revoked");
  await checkLogin(f,intent.email);
  assert.equal(await openLink(token),0);
  assert.deepEqual(await resetPassword(token,password,password),{ok:false,error:"expired"});
  const next=await issue(f,false);
  assert.ok(!next.activated && next.email===intent.email && (await web({...f,token:next.token})).ok);
  await checkLogin(f,intent.email);
  assert.equal((await state(f)).user_id,f.user);
  const later=await editDirectoryContact(staff,await edit(f));
  assert.ok(later.status==="recorded" && later.outcome==="changed");
  await checkLogin(f,intent.email);
});

test("MGT-177-AC9 a password set while the correction saves refuses the whole correction",async()=>{
  const f=await wizardTenant(), intent=await edit(f), before=await state(f);
  // Hold the save between its first joined check and its lock on the login.
  await query(`CREATE FUNCTION public.fixture_slow_correction() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(2); RETURN NEW; END $$`);
  await query(`CREATE TRIGGER fixture_slow_correction BEFORE UPDATE ON contacts FOR EACH ROW
    WHEN (OLD.id='${f.contact}'::uuid) EXECUTE FUNCTION public.fixture_slow_correction()`);
  try {
    const saving=editDirectoryContact(staff,intent,"v3");
    for(let n=0;;n++) {
      if((await query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='PgSleep'")).rowCount) break;
      assert.ok(n<100,"the save never reached the contact");
      await new Promise(done=>setTimeout(done,20));
    }
    // Spec-Change: PLT-81-AC11, a reset link counts as expired for this account, so the password is written directly.
    await setPassword(f.user);
    assert.deepEqual(await saving,{status:"joined"});
  } finally {
    await query("DROP TRIGGER fixture_slow_correction ON contacts");
    await query("DROP FUNCTION public.fixture_slow_correction()");
  }
  // Contact, invitation and login are all as before; no receipt says it was saved.
  assert.deepEqual(await state(f),before);
  assert.equal((await query("SELECT email FROM auth.users WHERE id=$1",[f.user])).rows[0].email,f.email);
  assert.equal((await directoryEditStatus(staff,f.contact,intent.requestId)).status,"unknown");
});

test("MGT-177-AC9 clearing, first fill with no pending invitation, and a taken login",async()=>{
  const f=await wizardTenant(), taken=address();
  const other=(await query("SELECT app.provision_portal_user($1,'Other',NULL) AS id",[taken])).rows[0].id;
  await query("UPDATE auth.users SET encrypted_password=crypt($2,gen_salt('bf')) WHERE id=$1",[other,password]);
  for(const email of ["",address(),taken]){
    const result=await editDirectoryContact(staff,await edit(f,{email}));
    assert.ok(result.status==="recorded" && result.outcome==="changed");
    assert.equal((await state(f)).status,"revoked");
    await checkLogin(f,email===taken?null:email);
  }
  const next=await issue(f,false);
  assert.ok(!next.activated && next.email===taken && (await web({...f,token:next.token})).ok);
  assert.equal((await state(f)).user_id,other);
});

test("MGT-177-AC9 a second company using the login protects it even when staff clear the contact email",async()=>{
  const f=await wizardTenant();
  await query(`INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Other')`,[ORG2_ID,f.user]);
  const result=await editDirectoryContact(staff,await edit(f,{email:""}),"v3");
  assert.ok(result.status==="recorded" && result.outcome==="changed");
  assert.ok((await query("SELECT 1 FROM auth.users u JOIN profiles p USING(id) WHERE u.id=$1 AND u.email=$2 AND p.email=$2",
    [f.user,f.email])).rowCount);
  for(const rotate of [true,false]){
    const next=await issue(f,rotate);
    assert.ok(!next.activated && !next.email);
  }
});

test("MGT-177-AC9 LINE reissue uses the corrected wizard login both directly and with email proof",async()=>{
  const prior=process.env.ESIGN_EMAIL_SECRET;
  process.env.ESIGN_EMAIL_SECRET=randomUUID();
  await query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'",[{enabled:true,allowed_org_ids:[ORG_ID],expires_at:"2099-01-01T00:00:00Z"}]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"plt59_line_join":true}'::jsonb WHERE id=$1`,[ORG_ID]);
  try {
    for(const codeRequired of [false,true]){
      const f=await wizardTenant(), intent=await edit(f);
      const saved=await editDirectoryContact(staff,intent,"v3");
      assert.ok(saved.status==="recorded" && saved.outcome==="changed");
      await checkLogin(f,intent.email);
      const next=await issue(f,false);
      assert.ok(!next.activated && next.email===intent.email);
      // PLT-59 only sends a code if the login has since gained credentials.
      if(codeRequired) await setPassword(f.user);
      const join=await line({...f,token:next.token});
      await join.callback(await join.start());
      if(codeRequired) {
        let code:string|undefined;
        await sendInviteEmailCode(join.flow,join.proof,async message=>{
          assert.ok(message.to===intent.email);
          code=message.text.match(/\d{6}/)?.[0];
          return {ok:true,provider:"cloudflare",messageId:"local"};
        });
        assert.ok(code);
        await acceptLineLink({flow:join.flow,emailCode:code,consentTextKey:"line.binding.v1",portalConsent:"true",shownTerms:await shownTerms()},
          join.proof,async()=>null,meta,"invite");
      } else assert.equal(await join.run(true,"true"),200);
      assert.ok((await query("SELECT 1 FROM invitations WHERE contact_id=$1 AND status='accepted' AND accepted_by=$2",
        [f.contact,f.user])).rowCount);
      await checkLogin(f,intent.email);
    }
  } finally {
    if(prior===undefined)delete process.env.ESIGN_EMAIL_SECRET;else process.env.ESIGN_EMAIL_SECRET=prior;
    await query("UPDATE organizations SET feature_flags=feature_flags-'plt59_line_join' WHERE id=$1",[ORG_ID]);
  }
});

test("MGT-177-AC9 shared contact with a tenant invitation: same transaction, actor and reason, dead web/QR and LINE, safe replay",async()=>{
  const f=await tenant(), other=await tenant();
  assert.equal(f.lease,other.lease);
  await query("UPDATE contacts SET is_owner=true WHERE id=$1",[f.contact]);
  const waiting=await line(f), started=await waiting.start(), verified=await line(f);
  await verified.callback(await verified.start());
  assert.equal((await view(f,manager)).open,true);
  assert.equal((await portalResendControl(manager,f.contact,"tenant",f.lease))?.id,f.id);
  const qr=()=>issuePortalInvite(staff,{kind:"tenant",contactId:f.contact,pageId:f.lease,leaseId:f.lease,qrInviteId:f.id},origin);
  const live=await qr();
  assert.ok(!live.activated && live.token===f.token);
  const intent=await edit(f,undefined,manager), before=deliveries;
  const result=await editDirectoryContact(manager,intent);
  assert.ok(result.status==="recorded" && result.outcome==="changed");
  assert.equal(deliveries,before);
  const after=await state(f);
  assert.ok(after.atomic && !after.secret && !after.user_id);
  assert.equal(after.email,intent.email);
  assert.equal((await state(other)).status,"pending");
  assert.equal(await portalResendControl(manager,f.contact,"tenant",f.lease),null);
  await assert.rejects(qr(),{key:"errors.portalRenew"});
  assert.equal((await resendPortalInvite(manager,{sourceId:f.id,requestId:randomUUID()})).status,"unavailable");
  assert.deepEqual(await describeInviteForPage(f.token),{view:{state:"revoked",kind:"tenant"},page:null});
  assert.deepEqual(await web(f),{ok:false,error:"revoked",kind:"tenant"});
  assert.equal(await lineInviteEntry(f.token),null);
  const dead=(e:unknown)=>e instanceof LineError && e.status===404;
  await assert.rejects(waiting.callback(started),dead);
  assert.equal(await verified.run(true),404);
  assert.deepEqual(await lineTransaction(c=>inviteJoinViewOn(c,verified.flow,verified.proof)),{lineJoin:true,joinDead:true});
  await query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'",[{enabled:true,allowed_org_ids:[ORG_ID],expires_at:"2099-01-01T00:00:00Z"}]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"plt59_line_join":true}'::jsonb WHERE id=$1`,[ORG_ID]);
  try { await assert.rejects(lineTransaction(c=>emailJoinContextOn(c,verified.flow,verified.proof)),dead); }
  finally { await query("UPDATE organizations SET feature_flags=feature_flags-'plt59_line_join' WHERE id=$1",[ORG_ID]); }
  assert.equal((await tenantPageInviteV3(staff,f.contact,f.lease))?.data.state,"none");
  assert.equal((await view(f,manager)).withdrawn,true);
  assert.equal((await view(f)).withdrawn,true);
  const fresh=await issue(f,false);
  assert.ok(!fresh.activated && fresh.email===intent.email && fresh.token!==f.token);
  await assert.rejects(qr(),{key:"errors.portalRenew"});
  assert.deepEqual(await editDirectoryContact(manager,intent),result);
  assert.ok(!(await view(f)).withdrawn);
  assert.equal((await state(f)).status,"revoked");
  assert.ok((await web({...f,token:fresh.token})).ok);
});

test("MGT-177-AC9 first fills, name, case and phone formatting preserve the link; a replacement clears room and list waiting state",async()=>{
  const f=await tenant(true);
  await query("UPDATE contacts SET email=NULL,phone_e164=NULL WHERE id=$1",[f.contact]);
  for(const change of [{email:f.email},{phone:"+12025550101"},{name:"Updated"},{email:f.email.toUpperCase()}]) {
    const result=await editDirectoryContact(staff,await edit(f,change));
    assert.ok(result.status==="recorded" && ["changed","no_change"].includes(result.outcome));
    assert.equal((await state(f)).secret,true);
  }
  const formatted=await editDirectoryContact(staff,await edit(f,{phone:normalizeContactPhone("+1 (202) 555-0101")!}));
  assert.ok(formatted.status==="recorded" && formatted.outcome==="no_change");
  assert.equal((await state(f)).status,"pending");
  const room=async()=>{
    const rows=await readRoomInviteState(staff,f.lease);
    assert.ok(rows);
    return rows.find(row=>row.contactId===f.contact);
  };
  const list=async()=>{
    const page=await readMgt175List(staff,"tenants");
    assert.ok(page.state==="ready");
    return page.rows.find(r=>r.id===f.contact)?.turn;
  };
  assert.equal((await room())?.state,"pending");
  assert.equal(await list(),"waiting");
  const changed=await editDirectoryContact(staff,await edit(f,{phone:"+12025550102"}),"v3");
  assert.ok(changed.status==="recorded" && changed.outcome==="changed");
  assert.equal((await state(f)).status,"revoked");
  assert.equal(await room(),undefined);
  assert.equal(await list(),"mine");
  // The next staff member reads the actual room and tenant projections, with no client receipt.
  const units=await readMgt175List(manager,"units"), tenants=await readMgt175List(manager,"tenants");
  assert.ok(units.state==="ready" && tenants.state==="ready");
  const unit=units.rows.find(r=>r.id===f.lease)?.room, person=tenants.rows.find(r=>r.id===f.contact);
  assert.ok(unit?.inviteAvailable && !unit.invite);
  assert.ok(person?.status==="notJoined" && person.turn==="mine" && person.phone==="+12025550102");
  const next=await directoryContactEditView(manager,f.contact,"v3");
  assert.ok(next.state==="enabled" && next.withdrawn && next.inviteHref===`/m/rooms/${f.lease}`);
  assert.equal((await tenantPageInviteV3(staff,f.contact))?.data.state,"none");
  const replacement=await issuePortalInvite(manager,{kind:"tenant",contactId:f.contact,pageId:f.lease,
    tenantPage:true,targetId:f.lease},origin);
  assert.ok(!replacement.activated && replacement.token!==f.token);
  const current=await directoryContactEditView(staff,f.contact,"v3");
  assert.ok(current.state==="enabled" && current.open && !current.withdrawn);
});

test("MGT-177-AC9 a pending QR application is separate from joining and retains its original submission",async()=>{
  const f=await tenant(true);
  const applicant=(await query(`INSERT INTO app.b005_unit_qr_applicants
    (org_id,unit_id,user_id,contact_id,submitted_name,submitted_phone,submitted_email)
    SELECT org_id,unit_id,$3,$4,'Fixture','+12025550101',$5 FROM rooms WHERE org_id=$1 AND id=$2 RETURNING id`,
    [ORG_ID,f.lease,USERS.tenant,f.contact,f.email])).rows[0];
  const result=await editDirectoryContact(staff,await edit(f,{phone:"+12025550102"}));
  assert.ok(result.status==="recorded" && result.outcome==="changed");
  assert.equal((await state(f)).status,"revoked");
  assert.deepEqual((await query(`SELECT status,submitted_phone FROM app.b005_unit_qr_applicants
    WHERE org_id=$1 AND id=$2 AND contact_id=$3`,[ORG_ID,applicant.id,f.contact])).rows[0],
    {status:"pending",submitted_phone:"+12025550101"});
});

test("MGT-177-AC9 contention and failed withdrawal roll back the contact, receipt and secret",async()=>{
  const f=await tenant(), intent=await edit(f), before=await state(f);
  await withClient(async c=>{
    for(const lock of ["advisory","invitation"]) {
      await c.query("BEGIN");
      try {
        if(lock==="advisory") await lockPortalContact(c,f.contact);
        else await c.query("SELECT id FROM invitations WHERE id=$1 FOR UPDATE",[f.id]);
        assert.deepEqual(await editDirectoryContact(staff,intent),{status:"busy"});
      } finally { await c.query("ROLLBACK"); }
      assert.deepEqual(await state(f),before);
    }
  });
  await query(`CREATE FUNCTION app.ac9_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$`);
  try {
    await query(`CREATE TRIGGER ac9_fail AFTER UPDATE ON invitations FOR EACH ROW WHEN (NEW.id='${f.id}') EXECUTE FUNCTION app.ac9_fail()`);
    assert.deepEqual(await editDirectoryContact(staff,intent),{status:"unknown"});
    assert.deepEqual(await directoryEditStatus(staff,f.contact,intent.requestId),{status:"unknown"});
    assert.deepEqual(await state(f),before);
  } finally { await query("DROP FUNCTION app.ac9_fail() CASCADE"); }
});

for(const method of ["web","LINE"]) test(`MGT-177-AC9 joined via ${method} keeps login and residual invitation`,async()=>{
  const f=await tenant();
  const rename=await edit(f,{name:"Must not save"});
  if(method==="web") assert.ok((await web(f)).ok);
  else assert.equal(await (await line(f)).run(),200);
  assert.equal((await directoryContactEditView(staff,f.contact,"v3")).state,"recovery_only");
  assert.deepEqual(await editDirectoryContact(staff,rename,"v3"),{status:"joined"});
  assert.deepEqual(await directoryEditStatus(staff,f.contact,rename.requestId),{status:"unknown"});
  assert.equal((await view(f)).name,"Fixture");
  const login=async()=> (await query(`SELECT c.user_id,u.email::text,
    EXISTS(SELECT 1 FROM line_account_links l WHERE l.contact_id=c.id AND l.status='linked') AS linked
    FROM contacts c JOIN auth.users u ON u.id=c.user_id WHERE c.id=$1`,[f.contact])).rows[0];
  const before=await login();
  assert.ok(before.user_id);
  if(method==="LINE")assert.equal(before.linked,true);
  const pending=(await query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,invited_by)
    VALUES($1,'tenant',$2,$3,$4,$5,$6) RETURNING id`,[ORG_ID,f.contact,f.lease,f.email,hashInviteToken(newInviteToken()),staff.userId])).rows[0];
  assert.ok(!(await view(f)).open);
  const result=await editDirectoryContact(staff,await edit(f));
  assert.ok(result.status==="recorded" && result.outcome==="changed");
  assert.equal((await state({...f,id:pending.id})).status,"pending");
  assert.deepEqual(await login(),before);
});

async function openSigning(owner?: Fixture) {
  const f=await tenant(true), pdf=await PDFDocument.create();
  if(owner) await query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id)
    SELECT u.org_id,u.property_id,$3 FROM units u JOIN rooms r ON r.unit_id=u.id AND r.org_id=u.org_id
    WHERE u.org_id=$1 AND r.id=$2`,[ORG_ID,f.lease,owner.contact]);
  pdf.addPage();
  const made=await createLease(staff,{roomId:f.lease,tenantContactId:f.contact,tenantName:"",tenantPhone:"",tenantEmail:"",lineUserId:"",
    startDate:"2027-03-01",endDate:"2028-02-29",rentMajor:9000,depositMonths:2,depositReason:"",dueDay:5,
    splitMethod:"even",periodStart:"2027-03-01",periodEnd:"2027-03-31",billTotalMajor:null,usageKwh:null,rateMajor:null,
    rateSource:"fixed_rate",overrideReason:"",subUsages:[],idempotencyKey:randomUUID(),
    signing:{pdf:new Uint8Array(await pdf.save()),pair:owner?"owner_tenant":"company_tenant",foreign:[],coTenantContactIds:[]}});
  const version=(await query(`SELECT v.id,v.case_id FROM esign_versions v JOIN invitations i ON i.signing_version_id=v.id
    WHERE i.id=$1 AND i.lease_id=$2 AND i.status='pending'`,[f.id,made.leaseId])).rows[0];
  assert.ok(version);
  return {f,version};
}

async function sharedOwner(): Promise<Fixture> {
  const contact=randomUUID(), email=address();
  await query(`INSERT INTO contacts(id,org_id,is_tenant,is_owner,display_name,email,phone_e164)
    VALUES($1,$2,true,true,'Fixture',$3,'+12025550101')`,[contact,ORG_ID,email]);
  const invite=await issuePortalInvite(staff,{kind:"owner",contactId:contact,pageId:contact},origin);
  assert.ok(!invite.activated);
  const id=(await query("SELECT id FROM invitations WHERE org_id=$1 AND contact_id=$2 AND kind='owner' AND status='pending'",[ORG_ID,contact])).rows[0].id;
  return {contact,email,id,token:invite.token,kind:"owner",lease:""};
}

test("MGT-177-AC9 / MGT-160-AC10 tenant dialog withdraws the same contact's unused owner invitation",async()=>{
  const f=await sharedOwner(), intent=await edit(f);
  const initial=await directoryContactEditView(staff,f.contact,"v3");
  assert.ok(initial.state==="enabled" && initial.isOwner && initial.open);
  const result=await editDirectoryContact(staff,intent,"v3");
  assert.ok(result.status==="recorded" && result.outcome==="changed");
  const after=await state(f);
  assert.ok(after.status==="revoked" && !after.secret && after.email===intent.email);
  assert.deepEqual(await web(f),{ok:false,error:"revoked",kind:"owner"});
  const next=await directoryContactEditView(manager,f.contact,"v3");
  assert.ok(next.state==="enabled" && next.withdrawn && !next.open);
});

for(const kind of ["tenant","owner"] as const) test(`MGT-177-AC9 refused ${kind} edit leaves the original invitation usable during signing`,async()=>{
  const owner=kind==="owner"?await sharedOwner():undefined;
  const signing=await openSigning(owner), f=owner??signing.f;
  const before=await state(f);
  for(const actor of [staff,manager]) {
    const intent=await edit(f,{name:"Must not save",phone:"+12025550102",email:address()},actor);
    assert.deepEqual(await editDirectoryContact(actor,intent,"v3"),{status:"signing_open",
      error:`errors.${kind}SigningOpen${actor.role==="admin"?"":"AskAdmin"}`});
    assert.deepEqual(await state(f),before);
    assert.equal((await view(f)).name,"Fixture");
    assert.deepEqual(await directoryEditStatus(actor,f.contact,intent.requestId),{status:"unknown"});
  }
  assert.equal((await query(`SELECT 1 FROM invitations i JOIN esign_versions v ON v.id=i.signing_version_id
    WHERE i.id=$1 AND v.id=$2 AND v.status='sent' AND i.status='pending'`,[f.id,signing.version.id])).rowCount,1);
  assert.ok((await web(f)).ok);
  assert.equal((await state(f)).status,"accepted");
});

test("MGT-177-AC9 open signing refuses the save, status/close recover, void then save works",async()=>{
  const {f,version}=await openSigning();
  const before=await state(f);
  for(const actor of [staff,manager]) {
    const intent=await edit(f,undefined,actor);
    assert.deepEqual(await editDirectoryContact(actor,intent),{status:"signing_open",
      error:actor.role==="admin"?"errors.tenantSigningOpen":"errors.tenantSigningOpenAskAdmin"});
    assert.deepEqual(await state(f),before);
    assert.deepEqual(await directoryEditStatus(actor,f.contact,intent.requestId),{status:"unknown"});
    const closed=await closeDirectoryEdit(actor,f.contact,intent.requestId);
    assert.ok(closed.status==="recorded" && closed.outcome==="cancelled");
    assert.deepEqual(await directoryEditStatus(actor,f.contact,intent.requestId),closed);
  }
  await esignFlowV3.step(staff,{type:"void",caseId:version.case_id,versionId:version.id,reason:"Fixture correction"});
  const retry=await edit(f);
  const result=await editDirectoryContact(staff,retry);
  assert.ok(result.status==="recorded" && result.outcome==="changed");
  assert.equal((await state(f)).email,retry.email);
  assert.equal((await state(f)).status,"revoked");
});

test("MGT-177-AC9 foreign organization, non-staff and disabled directory cannot withdraw",async()=>{
  const f=await tenant(),before=await state(f),intent=await edit(f);
  for(const actor of [{...staff,kind:"tenant" as const},{...staff,orgId:ORG2_ID,liveOrgId:ORG2_ID}])
    assert.deepEqual(await editDirectoryContact(actor,intent),{status:"unavailable"});
  await query("UPDATE organizations SET feature_flags=feature_flags-'tenant_directory_edit' WHERE id=$1",[ORG_ID]);
  try {
    assert.equal((await directoryContactEditView(staff,f.contact,"v3")).state,"disabled");
    const result=await editDirectoryContact(staff,intent,"v3");
    assert.ok(result.status==="recorded" && result.outcome==="rejected_disabled");
    assert.deepEqual(await state(f),before);
  } finally {await query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_directory_edit":true}'::jsonb WHERE id=$1`,[ORG_ID]);}
});

test("MGT-177-AC9 all live tenant links across leases, even in legacy data without contact uniqueness",async()=>{
  const f=await tenant();
  // Only in this private clone. Real schema allows one pending portal link per contact.
  const other=(await query("SELECT id FROM leases WHERE org_id=$1 AND id<>$2 LIMIT 1",[ORG_ID,f.lease])).rows[0].id;
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')",[ORG_ID,other,f.contact]);
  await query("DROP INDEX invitations_one_pending_portal");
  const second=(await query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,invited_by)
    VALUES($1,'tenant',$2,$3,$4,$5,$6) RETURNING id`,[ORG_ID,f.contact,other,f.email,hashInviteToken(newInviteToken()),staff.userId])).rows[0];
  const result=await editDirectoryContact(manager,await edit(f,undefined,manager));
  assert.ok(result.status==="recorded" && result.outcome==="changed");
  for(const id of [f.id,second.id]) assert.equal((await state({...f,id})).atomic,true);
});
