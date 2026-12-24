// Disposable DB helpers only; no production hooks. MGT-160 / PLT-56 S2B-G6 / S2B-LOCK.
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { acceptInvite } from "./auth";
import { query, withClient } from "./db";
import { ORG_ID, USERS } from "./ids";
import { joinWithCode, notForTheCode, provedJoin } from "./join-code-test-helper";
import { sendInviteEmailCode } from "./line/invite-email-code";
import { connectLine } from "./line/test-connect-line";
import { createLineHandlers } from "./line/login-routes";
import { acceptLineLink, callbackLineLogin, createLineFlow, randomProof, startLineLogin } from "./line/login-link";
import { LineError } from "./line/login-token";
import { hashInviteToken, issuePortalInvite, savePortalInviteSecret } from "./portal-invite";
import { resetAndSeed } from "./seed";
import { shownTerms } from "./shown-terms";
import { disposableDbUrl } from "./test-disposable-db";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";

export const password = "ValidLocalPass903";
export const meta = { ua: "s2b", ip: null };
export const staff: Session = { userId: USERS.admin, sessionId: "s2b", email: "staff@example.com", name: "Staff", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
export type Fixture = { token: string; id: string; contact: string; lease: string; email: string; kind: "owner" | "tenant" };
// Spec-Change: test isolation — b005-s2b fixture restores org flags/settings; b029 pins brand_v3 OFF for the legacy paper path (B029 order pollution).
export async function setup() {
  disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  const prior = { ...process.env }, fetch = globalThis.fetch;
  process.env.DEMO_MODE = "true";
  process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  await resetAndSeed();
  const platformKeys = ["line_platform", "line_tenant_portal", "line_owner_portal", "plt59_line_join"];
  const priorOrgFlags = (await query<{ feature_flags: string }>("SELECT feature_flags::text FROM organizations WHERE id=$1", [ORG_ID])).rows[0].feature_flags;
  const priorPlatformSettings = (await query<{ key: string; value: string }>("SELECT key, value::text FROM platform_settings WHERE key=ANY($1::text[])", [platformKeys])).rows;
  // Existing S2b co-tenant-positive fixtures declare opt-in; no environment activation.
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"cotenant_portal_invite":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  staff.sessionId = await withClient(c=>insertTestAuthSession(c,staff.userId));
  process.env.DEMO_MODE = "false";
  process.env.LINE_PLATFORM_ENABLED = "true";
  process.env.ESIGN_EMAIL_SECRET ??= randomBytes(32).toString("hex");
  globalThis.fetch = async () => { throw new Error("S2b forbids external HTTP"); };
  for (const key of platformKeys) {
    await query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID], ...(key === "plt59_line_join" ? { expires_at: "2099-01-01T00:00:00Z" } : {}) })]);
    await query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID,key]);
  }
  const channel = (await query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  await query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')",[channel]);
  await query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref' WHERE id=$1",[channel]);
  await query("SELECT app.b033_channel_verify($1)",[channel]);
  return async () => {
    globalThis.fetch = fetch;
    for (const key of ["DEMO_MODE","ID_DOC_ENCRYPTION_KEY","LINE_PLATFORM_ENABLED","ESIGN_EMAIL_SECRET"]) {
      if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key];
    }
    await query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1", [ORG_ID, priorOrgFlags]);
    for (const { key, value } of priorPlatformSettings) {
      await query("UPDATE platform_settings SET value=$2::jsonb WHERE key=$1", [key, value]);
    }
    // Leave the disposable LINE channel configuration to resetAndSeed, which recreates the channel; the enablement flags are restored above.
  };
}
export async function fixture(kind: Fixture["kind"] = "tenant"): Promise<Fixture> {
  const token=randomProof(), email=`s2b-${randomUUID()}@local.test`;
  const lease=(await query(`SELECT lp.lease_id FROM lease_parties lp JOIN contacts c ON c.id=lp.contact_id WHERE c.org_id=$1 AND c.user_id=$2 AND lp.role='primary' LIMIT 1`,[ORG_ID,USERS.tenant])).rows[0].lease_id;
  const contact=(await query(`INSERT INTO contacts(org_id,is_owner,is_tenant,display_name,email) VALUES($1,$2,$3,'S2b',$4) RETURNING id`,[ORG_ID,kind==="owner",kind==="tenant",email])).rows[0].id;
  if(kind==="tenant") await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')",[ORG_ID,lease,contact]);
  const id=(await query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,expires_at,invited_by) VALUES($1,$2,$3,$4,$5,$6,now()+interval '1 day',$7) RETURNING id`,[ORG_ID,kind,contact,kind==="tenant"?lease:null,email,hashInviteToken(token),USERS.admin])).rows[0].id;
  await withClient(async c=>{ await c.query("BEGIN"); try { await savePortalInviteSecret(c,id,token); await c.query("COMMIT"); } catch(e) { await c.query("ROLLBACK"); throw e; } });
  return {token,id,contact,lease,email,kind};
}
type Linked = Pick<Fixture,"token"> & Partial<Fixture>;
/** Joining by Email as the company asks for it: a 2.0 company takes the password; a 3.0 company wants the code for a new
 * account and signs in one that has a password. The code is fetched here, so a test can change something before it joins. */
export async function emailJoin(f: Linked) {
  const at=(await query(`SELECT o.feature_flags->'brand_v3'='true'::jsonb AS v3,i.status='pending' AND i.expires_at>now() AS open,
    EXISTS(SELECT 1 FROM auth.users u WHERE lower(u.email)=lower(coalesce(i.email,c.email)) AND coalesce(btrim(u.encrypted_password),'')<>'') AS known
    FROM invitations i JOIN organizations o ON o.id=i.org_id LEFT JOIN contacts c ON c.id=i.contact_id WHERE i.code_hash=$1`,[hashInviteToken(f.token)])).rows[0];
  const proof=at?.v3 && at.open && !at.known ? await provedJoin(f.token) : null;
  return async(pass=password,email="")=>{
    return notForTheCode(await acceptInvite(f.token,"",pass,"",meta,"",email,false,Boolean(at?.v3 && at.known),proof));
  };
}
export const web=async(f: Linked,pass=password,email="")=>(await emailJoin(f))(pass,email);
export const issue = (f: Fixture, rotate=true) => issuePortalInvite(staff,{kind:f.kind,contactId:f.contact,pageId:f.kind==="tenant"?f.lease:f.contact,leaseId:f.kind==="tenant"?f.lease:undefined,rotate},"https://app.condola.app");
export async function brand(on: boolean) {
  await query("UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('brand_v2',true,'brand_v3',$2::boolean) WHERE id=$1",[ORG_ID,on]);
}
/** The 3.0 join by Email, with its code. */
export async function v3(f: Fixture) {
  const out=await joinWithCode(f.token,password);
  if(!("accepted" in out)) return {kind:"refused" as const,...out};
  assert.ok(out.accepted.ok);
  return {kind:"session" as const,token:out.accepted.token,destination:"destination" in out.accepted?out.accepted.destination:undefined};
}
export async function line(f: Fixture) {
  const proof={browser:randomProof(),csrf:randomProof()};
  const created=await createLineFlow({purpose:"invite",inviteToken:f.token},proof);
  const secret="local-login-secret", sub=`U${randomBytes(16).toString("hex")}`;
  const jwt=(nonce?:string)=>{
    const now=Math.floor(Date.now()/1000);
    const raw=[{alg:"HS256",typ:"JWT"},{iss:"https://access.line.me",aud:"local-login",sub,iat:now-1,exp:now+300,...(nonce?{nonce}:{})}].map(v=>Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
    return `${raw}.${createHmac("sha256",secret).update(raw).digest("base64url")}`;
  };
  const resolve=async()=>({secret,identityPepper:"local-identity-pepper",destination:"local-bot"});
  let landed: string|undefined;
  return {flow:created.flow, proof, landed:()=>landed, jwt, resolve,
    start:()=>startLineLogin(created.flow,proof,"https://app.condola.app"),
    callback:async(started:{url:string;verifier:string})=>{
      const url=new URL(started.url);
      await callbackLineLogin({flow:created.flow,state:url.searchParams.get("state")!,code:"local-code",verifier:started.verifier,origin:"https://app.condola.app"},
        proof,resolve,async()=>jwt(url.searchParams.get("nonce")!),meta,{});
      return 200;
    },
    /** The code from the mail of an account that somebody uses already. LINE has confirmed the person before. */
    code:async()=>{
      let code="";
      await sendInviteEmailCode(created.flow,proof,async mail=>{ code=/(\d{6})/.exec(mail.text)![1]; return {ok:true,messageId:"local",provider:"cloudflare"}; });
      return code;
    },
    // portalConsent mirrors the join panel's portal-consent checkbox: every join with LINE needs it.
    run:async(verified=false,portalConsent:"true"|null="true",emailCode?:string)=> {
      try { landed=(await acceptLineLink({flow:created.flow,...(verified?{}:{idToken:jwt()}),consentTextKey:"line.binding.v1",...(portalConsent?{portalConsent,shownTerms:await shownTerms()}:{}),...(emailCode?{emailCode}:{})},proof,resolve,meta,"invite")).next; return 200; }
      catch(e) { if(e instanceof LineError) return e.status; throw e; }
    }
  };
}

/** Joined, with LINE connected: a tenant joins with LINE, an owner by Email and connects it afterwards. */
export async function joinedWithLine(f: Fixture) {
  const entry=await line(f);
  if(f.kind==="tenant") return assert.equal(await entry.run(),200);
  assert.ok((await web(f)).ok);
  const user=(await query("SELECT user_id::text AS id FROM contacts WHERE id=$1",[f.contact])).rows[0].id;
  await withClient(c=>connectLine(c,createLineHandlers({resolveSecret:entry.resolve}),{user,org:ORG_ID,contact:f.contact,idToken:entry.jwt(),persona:"owner",password}));
}

/** Includes all relevant refusal side effects without printing credentials. */
export async function facts(f: Fixture) {
  return (await query(`SELECT
    (SELECT row_to_json(i) FROM invitations i WHERE id=$1) AS invitation,
    (SELECT row_to_json(c) FROM contacts c WHERE id=$2) AS contact,
    (SELECT count(*)::int FROM portal_invite_secrets WHERE invitation_id=$1) AS secrets,
    (SELECT md5(coalesce(string_agg(row_to_json(u)::text,'' ORDER BY id),'')) FROM auth.users u) AS logins,
    (SELECT count(*)::int FROM profiles) AS profiles,
    (SELECT count(*)::int FROM auth_sessions) AS sessions,
    (SELECT count(*)::int FROM consents) AS consents,
    (SELECT count(*)::int FROM audit_log) AS audits,
    (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY ip),'[]') FROM portal_invite_attempts a) AS attempts`,[f.id,f.contact])).rows[0];
}
/** Observe a real ungranted lock and its blocker, never a sleep as proof. */
export async function blocked(blocker: number, pattern: RegExp, timeout=750): Promise<number> {
  const until=Date.now()+timeout;
  while(Date.now()<until) {
    const rows=(await query(`SELECT DISTINCT a.pid,a.query FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE NOT l.granted AND a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid))`,[blocker])).rows;
    const found=rows.find(r=>pattern.test(r.query));
    if(found) return found.pid;
    await new Promise(r=>setTimeout(r,5));
  }
  assert.fail(`S2b barrier missing: ${pattern.source}`);
}
export async function pid(c: Client) { return (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number; }
export async function gone(pids: number[]) {
  const until=Date.now()+1000;
  while(Date.now()<until) {
    const r=await query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid=ANY($1::int[])",[pids]);
    if(r.rows[0].n===0) return;
    await new Promise(r=>setTimeout(r,5));
  }
  assert.fail("S2b worker connection survived completion");
}
