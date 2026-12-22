import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { assertCustomAuthorityOn, customAuthorityAllowsOn } from "./b017-custom-role-governance";
import { can } from "./perms";
import { FlowError } from "./errors";
import { contactEmailChanged, contactReplaced } from "../lib/owner-contact";
import { contactInviteStatusOn, correctWizardLoginOn, lockContactInvitesOn, withdrawContactInvitesOn } from "./portal-invite";
import { withClient } from './db';
import { isUuid } from './repair-rules';
import type { Client } from "pg";
import type { Session } from './types';

const OUTCOMES = ['changed','no_change','cancelled','rejected_conflict','rejected_invalid','rejected_disabled','rejected_unavailable','rejected_email_exists'] as const;
type Outcome = typeof OUTCOMES[number];
export type DirectoryEditResult = {status:'recorded';request_id:string;outcome:Outcome;recorded_at:string} | {status:'joined'} | {status:'signing_open';error:string} | {status:'unknown'|'busy'|'unavailable'|'request_mismatch'};
export type DirectoryEditIntent = {requestId:string;contactId:string;expected:string;name:string;email:string;phone:string};
type Mode = 'edit'|'close'|'status';

function validResult(value:unknown,requestId:string):value is DirectoryEditResult {
 if(!value || typeof value!=='object')return false;
 const row=value as Record<string,unknown>;
 return row.status==='unknown' || (row.status==='recorded' && row.request_id===requestId && typeof row.recorded_at==='string' && OUTCOMES.includes(row.outcome as Outcome));
}

async function contactJoinedOn(client: Client, orgId: string, contactId: string) {
  const { rows } = await client.query<{joined:boolean}>(
    "SELECT app.mgt172_contact_joined($1,$2) AS joined", [orgId,contactId]);
  return rows[0].joined;
}

/** One fixed operation; no caller callback/SQL or external work inside its locks. */
async function run(session:Session,contactId:string,requestId:string,mode:Mode,intent?:DirectoryEditIntent,page?:"v3"):Promise<DirectoryEditResult> {
 if(session.kind!=='staff' || session.needsSandbox || ![session.userId,session.orgId,session.liveOrgId,session.sessionId,contactId,requestId].every(isUuid) || !['live','sandbox'].includes(session.environment))return {status:'unavailable'};
 if(mode==='edit' && (!intent || [intent.expected,intent.name,intent.email,intent.phone].some(v=>typeof v!=='string' || v.length>1024)))return {status:'unavailable'};
 try {
  session = await guardEffectiveSession(session, "tenants.contact");
  return await withClient(async client=>{
   try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout='5s'`);
    await client.query(`SET LOCAL lock_timeout='500ms'`);
    await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)`,[session.userId,session.orgId,session.environment]);
    await client.query('SET LOCAL ROLE service_role');
    await assertCustomAuthorityOn(client,session,"tenants.contact");
    const scope=[session.orgId,session.liveOrgId,session.environment,session.sessionId,contactId,requestId];
    if(mode==='edit') {
     // MGT-177-AC9: B-015 can edit a contact shared with an owner. Its
     // authorized view pins the preimage and checks the directory flags.
     const before = (await client.query<{view: DirectoryEditView}>(
       "SELECT app.b015_edit_view($1,$2,$3,$4,$5) AS view", scope.slice(0,5))).rows[0].view;
     // The view holds the contact FOR SHARE. Serialize even a rename with web/LINE
     // acceptance, including the no-invitation case. Never wait in reverse lock order.
     const locked = page === "v3" && before.state === "enabled"
       ? await lockContactInvitesOn(client,session.orgId,contactId,"nowait") : undefined;
     if (locked && await contactJoinedOn(client,session.orgId,contactId)) {
       // A completed request still belongs to B-015 for payload checks and receipt replay.
       const prior = (await client.query<{result:DirectoryEditResult}>(
         "SELECT app.b015_edit_status($1,$2,$3,$4,$5,$6) AS result",scope)).rows[0].result;
       if (prior.status !== "recorded") {
         await client.query("ROLLBACK");
         return {status:"joined"};
       }
     }
     const { result } = (await client.query<{result: DirectoryEditResult}>(
       "SELECT app.b015_edit_contact($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result",
       [...scope,intent!.expected,intent!.name,intent!.email,intent!.phone])).rows[0];
     if (before.state === "enabled" && result.status === "recorded" && result.outcome === "changed") {
       // A retry returns the old receipt. Only a real change in THIS transaction counts.
       const after = (await client.query<{user_id: string | null; phone: string | null; email: string | null}>(
         "SELECT user_id::text, phone_e164 AS phone, email::text FROM contacts WHERE org_id=$1 AND id=$2 AND is_tenant",
         [session.orgId,contactId])).rows[0];
       const emailChanged = contactEmailChanged(before.email, after.email);
       const withdraw = contactReplaced("email", before.email, after.email) || contactReplaced("phone", before.phone, after.phone);
       if (withdraw || (emailChanged && after.user_id)) {
         const pending = locked ?? await lockContactInvitesOn(client,session.orgId,contactId,"nowait");
         const withdrawn = withdraw && await withdrawContactInvitesOn(client,session.orgId,contactId,pending,"service_role",session.role==="admin");
         if (withdrawn && pending.some(i => i.kind === "owner"))
           await assertCustomAuthorityOn(client,session,"props.edit");
         if (emailChanged && after.user_id) {
           await correctWizardLoginOn(client,session.orgId,contactId,after.user_id,after.email,session.environment,"service_role");
           // The person can set a password from an old reset link after the check above. The login is
           // locked now, so look again: a login in use keeps its Email, and nothing here may be saved.
           if (locked && await contactJoinedOn(client,session.orgId,contactId)) {
             await client.query("ROLLBACK");
             return {status:"joined"};
           }
         }
       }
     }
    } else if(mode==='close') {
     await client.query(`SELECT app.b015_close_edit_request($1,$2,$3,$4,$5,$6)`,scope);
    } else {
     await client.query(`SELECT app.b015_edit_status($1,$2,$3,$4,$5,$6)`,scope);
    }
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    const result=(await client.query<{result:unknown}>(`SELECT app.b015_finish_edit_request($1,$2,$3,$4,$5,$6,$7) result`,[...scope,mode])).rows[0]?.result;
    // The immediately following awaited COMMIT is the operation's decision.
    await client.query('COMMIT');
    return validResult(result,requestId)?result:{status:'unknown'};
   } catch(error) {
    try {await client.query('ROLLBACK');} catch {return {status:'unknown'};}
    throw error;
   }
  });
 } catch(error) {
  if(mode==="edit" && error instanceof FlowError && /^errors\.(owner|tenant)SigningOpen(AskAdmin)?$/.test(error.key))
    return {status:"signing_open",error:error.key};
  const code=(error as {code?:string})?.code;
  if(code==='42501' || (error instanceof FlowError && error.key==='errors.forbidden'))return {status:'unavailable'};
  if(code==='55P03' || code==='57014')return {status:'busy'};
  if(code==='23514' && (error as {constraint?:string})?.constraint==='b015_request_identity')return {status:'request_mismatch'};
  // A transport failure cannot establish whether COMMIT reached PostgreSQL.
  return {status:'unknown'};
 }
}

export function editDirectoryContact(session:Session,intent:DirectoryEditIntent,page?:"v3"){return run(session,intent.contactId,intent.requestId,'edit',intent,page);}
export function directoryEditStatus(session:Session,contactId:string,requestId:string){return run(session,contactId,requestId,'status');}
export function closeDirectoryEdit(session:Session,contactId:string,requestId:string){return run(session,contactId,requestId,'close');}

type InviteNotice = {state:"notice";contactId:string;name:string;email:string|null;phone:string|null;withdrawn:true;inviteHref?:string};
export type DirectoryEditView = InviteNotice | {state:'disabled'|'unavailable'|'busy'|'recovery_only'} | {state:'enabled';contactId:string;name:string;email:string|null;phone:string|null;expected:string;isOwner:boolean;isVendor:boolean;open?:boolean;withdrawn?:boolean;inviteHref?:string};
export async function directoryContactEditView(session:Session,contactId:string,page?:"v3"):Promise<DirectoryEditView>{
  session = await guardEffectiveSession(session, "tenants.contact");
 if(session.kind!=='staff' || session.needsSandbox || ![session.userId,session.orgId,session.liveOrgId,session.sessionId,contactId].every(isUuid) || !['live','sandbox'].includes(session.environment))return {state:'unavailable'};
 try{return await withClient(async client=>{
  try{
   await client.query('BEGIN');await client.query(`SET LOCAL statement_timeout='5s'`);await client.query(`SET LOCAL lock_timeout='500ms'`);
   await client.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)`,[session.userId,session.orgId,session.environment]);await client.query('SET LOCAL ROLE service_role');
    await assertCustomAuthorityOn(client,session,"tenants.contact");
   const view=(await client.query<{view:DirectoryEditView}>(`SELECT app.b015_edit_view($1,$2,$3,$4,$5) view`,[session.orgId,session.liveOrgId,session.environment,session.sessionId,contactId])).rows[0]?.view;
   // The owner editor can retire a tenant link even when B-015 editing is off.
   // Keep its staff/session and custom-role checks, but expose no edit snapshot.
   if(page==="v3" && view?.state==="disabled") {
     const contact=(await client.query<{name:string;email:string|null;phone:string|null}>(
       `SELECT display_name AS name,email::text,phone_e164 AS phone FROM contacts
         WHERE org_id=$1 AND id=$2 AND is_tenant AND archived_at IS NULL FOR SHARE NOWAIT`,[session.orgId,contactId])).rows[0];
     if(contact) {
       const invite=await contactInviteStatusOn(client,session.orgId,contactId,"service_role");
       if(invite?.kind==="tenant" && invite.withdrawn && !invite.joined) {
         const notice:InviteNotice={state:"notice",contactId,...contact,withdrawn:true};
         if(invite.href && can(session,"leases.edit") && await customAuthorityAllowsOn(client,session,"leases.edit"))
           notice.inviteHref=invite.href;
         await client.query("COMMIT");
         return notice;
       }
     }
   }
   if(view?.state==="enabled" && view.contactId===contactId) {
     const invite=await contactInviteStatusOn(client,session.orgId,contactId,"service_role");
     // No invitation history does not imply an unjoined contact.
     if(page==="v3" && (invite?.joined ?? await contactJoinedOn(client,session.orgId,contactId))) {
       await client.query("COMMIT");
       return {state:"recovery_only"};
     }
     if(invite?.open && !invite.joined) view.open=true;
     if(invite?.withdrawn && !invite.joined && (invite.kind==="tenant" || page==="v3")) {
       view.withdrawn=true;
       if(invite.href && can(session,"leases.edit") && await customAuthorityAllowsOn(client,session,"leases.edit"))
         view.inviteHref=invite.href;
     }
   }
   await client.query('COMMIT');
   if(view?.state==='disabled' || view?.state==='unavailable' || view?.state==='recovery_only')return view;
   if(view?.state==='enabled' && view.contactId===contactId && typeof view.name==='string' && (view.email===null||typeof view.email==='string') && (view.phone===null||typeof view.phone==='string') && /^[a-f0-9]{64}$/.test(view.expected) && typeof view.isOwner==='boolean' && typeof view.isVendor==='boolean')return view;
   return {state:'unavailable'};
  }catch(error){try{await client.query('ROLLBACK');}catch{return {state:'unavailable'};}throw error;}
 });}catch(error){return {state:['55P03','57014'].includes((error as {code?:string})?.code??'')?'busy':'unavailable'};}
}
