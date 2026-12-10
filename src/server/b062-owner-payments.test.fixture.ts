// Shared disposable OWN-38 fixtures. No production entrypoint or live credentials.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import type { Session } from "./types";

export async function setOwnerPaymentFlags(db: Client, on: boolean, keys = ["owner_proxy_confirm","mgt176_payee_s1","payment_results_v2","notification_center_v2"]) {
  for(const key of keys) {
    await db.query("INSERT INTO public.platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',to_jsonb($3::text[]),'expires_at','2027-02-01T07:59:59Z')) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,on,[ORG_ID,ORG2_ID]]);
    await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object($1::text,$2::boolean) WHERE id=ANY($3::uuid[])",[key,on,[ORG_ID,ORG2_ID]]);
  }
}

export async function decisionSession(db: Client, userId: string, kind: Session["kind"], role: Session["role"]=null, orgId=ORG_ID): Promise<Session> {
  const sessionId=randomUUID(), consent=buildStoredConsent("signup");
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",[sessionId,userId,randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",[userId,consent.accepted_at,consent.terms_version,consent.privacy_version,consent.source]);
  return {userId,sessionId,orgId,liveOrgId:orgId,kind,role,environment:"live",locale:"en",calendar:"gregorian",email:"",name:"Synthetic",leaseId:null,consent};
}
export async function syntheticOwner(db:Client, orgId=ORG_ID, name="Synthetic owner") {
  const userId=randomUUID(), contact=randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')",[userId,`${userId}@example.invalid`]);
  await db.query("INSERT INTO public.profiles(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name",[userId,name]);
  await db.query("INSERT INTO public.contacts(id,org_id,user_id,display_name,is_owner) VALUES($1,$2,$3,$4,true)",[contact,orgId,userId,name]);
  return {session:await decisionSession(db,userId,"owner",null,orgId),contact,name};
}

/** Select one of the actual M176 co-owners by account, not the legacy B010
 * collector fixture. Plant immutable selection and lease account together as
 * the disposable DB owner, analogous to the M176 gateway's persisted state. */
export async function selectOwnerAccount(db: Client, orgId:string, propertyId:string, leaseId:string, ownerContact:string) {
  const account=(await db.query<{id:string}>("INSERT INTO public.bank_accounts(org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,owner_contact_id,show_to_tenants) VALUES($1,'Synthetic','Synthetic','Synthetic','013','1234','TW','TWD',$2,true) RETURNING id::text",[orgId,ownerContact])).rows[0].id;
  await db.query("INSERT INTO public.payee_account_numbers(org_id,bank_account_id,account_number) VALUES($1,$2,'0000054321')",[orgId,account]);
  await db.query("INSERT INTO app.m176_selections(org_id,kind,target_id,mode,account_id,actor_id,actor_role,actor_name,owner_contact_id,log_line) VALUES($1,'property',$2,'owner',$3,$4,'admin','Synthetic',$5,'Synthetic fixture')",[orgId,propertyId,account,USERS.admin,ownerContact]);
  await db.query("UPDATE public.leases SET payee_bank_account_id=$3 WHERE org_id=$1 AND id=$2",[orgId,leaseId,account]);
  assert.deepEqual((await db.query("SELECT collector,owner_contact_id::text FROM app.m176_lease_collector($1,$2)",[orgId,leaseId])).rows,[{collector:"owner",owner_contact_id:ownerContact}]);
  return account;
}
