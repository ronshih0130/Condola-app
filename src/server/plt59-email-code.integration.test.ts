// Spec-Change: PLT-59 PR 3 — successful flagged card joins now require both explicit consents.
import { secondStepKey } from "./second-step-limit";
import "./legal-texts-test-loader";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { shownTerms } from "./shown-terms";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { TERMS_VERSION, PRIVACY_VERSION } from "./legal-versions";
import { maskedJoinEmail } from "./line/invite-email-code";
import { randomBase32, totpCode } from "./totp";
import { useEmailBinding, type MailMessage } from "./mail";
import { asApiRole } from "./esign/line-source-guard.test";
import { provisionAcceptedLogin } from "./auth";
import { lineHash } from "./line/login-token";
import { createLineHandlers, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_JOIN_RECOVERY_COOKIE } from "./line/login-routes";
import { randomProof } from "./line/login-link";
import { cookieName } from "@/lib/cookie-names";
import { createLiffBootstrap } from "./line/bootstrap";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://app.condola.app", previousEnv = { ...process.env };
const originalFetch = globalThis.fetch;
// Ephemeral local signing material; no external provider, network or captured credentials.
const secret = randomBytes(32).toString("hex"), pepper = randomBytes(32).toString("hex");
const sub = `U${randomBytes(16).toString("hex")}`;
const messages: MailMessage[] = [];
let mailFails = false;
let waitForMail: (() => Promise<void>) | undefined;
const handlers = createLineHandlers({ sendJoinMail: async message => {
 messages.push(message);
 await waitForMail?.();
 return mailFails ? { ok: false, skipped: true, reason: "send failed" } : { ok: true, messageId: "fake", provider: "cloudflare" };
}, resolveSecret: async () => ({ secret, identityPepper: pepper, destination: "plt59-local" }) });
let db: Client, clone: Awaited<ReturnType<typeof cloneTestDatabase>>, channel: string, contact: string, lease: string, browser: string, csrf: string;
function jwt(subject = sub) {
 const now = Math.floor(Date.now() / 1000);
 const raw = [{ alg: "HS256", typ: "JWT" }, { iss: "https://access.line.me", aud: "plt59-local", sub: subject, iat: now - 1, exp: now + 300 }]
  .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return `${raw}.${createHmac("sha256", secret).update(raw).digest("base64url")}`;
}
function req(path: string, body?: Record<string, unknown>) {
 return new Request(origin + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Origin: origin,
  Cookie: `${cookieName(LINE_BROWSER_COOKIE)}=${browser}; ${cookieName(LINE_CSRF_COOKIE)}=${csrf}` }, ...(body ? { body: JSON.stringify({ ...body, csrf }) } : {}) });
}
async function parsed(res: Response, status = 200) { assert.equal(res.status, status, await res.clone().text()); return res.json(); }
async function flag(on: boolean) {
 await db.query("UPDATE platform_settings SET value=$1 WHERE key='plt59_line_join'", [JSON.stringify({ enabled: on, allowed_org_ids: [ORG_ID], expires_at: "2099-12-31T00:00:00Z" })]);
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('plt59_line_join',$2::boolean) WHERE id=$1", [ORG_ID, on]);
}
async function invite() {
 const token = randomProof(), id = randomUUID();
 const email = (await db.query("SELECT email FROM contacts WHERE id=$1", [contact])).rows[0].email;
 await db.query("UPDATE invitations SET status='revoked' WHERE contact_id=$1 AND status='pending'", [contact]);
 await db.query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,status,expires_at,invited_by)
  VALUES($1,$2,'tenant',$3,$4,$5,$6,'pending',now()+interval '1 day',$7)`, [id, ORG_ID, contact, lease, email, lineHash(token), USERS.admin]);
 const response = await handlers.flows(req("/api/line/flows", { purpose: "invite", inviteToken: token }));
 const f = await parsed(response, 201);
 return { ...f, id, cookies: response.headers.get("set-cookie") ?? "" } as { flow: string; expiresAt: string; id: string; cookies: string };
}
async function accept(flow: string, fields: Record<string, unknown> = {}) {
 return handlers.accept(req("/api/line/invites/accept", { flow, idToken: jwt(), consentTextKey: "line.binding.v1", shownTerms: await shownTerms(), ...fields }));
}
async function wizard() {
 const email = `plt59-${randomUUID()}@example.test`;
 await db.query("BEGIN");
 let id: string | null;
 try { id = await provisionAcceptedLogin(db, { email, name: "PLT59", phone: null, password: null }); await db.query("COMMIT"); }
 catch (error) { await db.query("ROLLBACK"); throw error; }
 assert.ok(id);
 await db.query("UPDATE contacts SET user_id=$2,email=$3 WHERE id=$1", [contact, id, email]);
 return id;
}
async function page(flow: string) { const res = await createLiffBootstrap("tenant")(req(`/t/liff?flow=${flow}`)); assert.equal(res.status, 200); return res.text(); }
async function verify(flow: string) { await parsed(await handlers.session(req("/api/line/session", { flow, idToken: jwt() }))); }
async function pending(id: string) { assert.equal((await db.query("SELECT status FROM invitations WHERE id=$1", [id])).rows[0].status, "pending"); }

test.before(async () => {
 clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
 globalThis.fetch = async () => { throw new Error("PLT-59 external HTTP forbidden"); };
});
test.beforeEach(async () => {
 delete process.env.CONDOLA_ENV; process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); process.env.DEMO_MODE = "false";
 process.env.ESIGN_EMAIL_SECRET = randomBytes(32).toString("hex"); process.env.CONDOLA_ENV = "staging"; messages.length = 0; mailFails = false; waitForMail = undefined;
 useEmailBinding({send:async()=>{throw new Error("PLT-59 real delivery forbidden");}});
 process.env.LINE_PLATFORM_ENABLED = "true"; browser = randomProof(); csrf = randomProof();
 for (const key of ["line_platform", "line_tenant_portal"]) {
  await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
 }
 channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
 await db.query("SELECT app.b033_liff_configure($1,'plt59-tenant','plt59-vendor','plt59-owner')", [channel]);
 await db.query("UPDATE line_channels SET login_channel_id='plt59-local',login_channel_secret_ref='PLT59_TEST_SECRET_REF' WHERE id=$1", [channel]);
 await db.query("SELECT app.b033_channel_verify($1)", [channel]);
 contact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.tenant])).rows[0].id;
 lease = (await db.query("SELECT lease_id FROM lease_parties WHERE org_id=$1 AND contact_id=$2 AND role='primary'", [ORG_ID, contact])).rows[0].lease_id;
 await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
 await flag(true);
});
test.after(async () => {
 useEmailBinding(undefined); globalThis.fetch = originalFetch; await db?.end(); await clone?.cleanup();
 for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "ESIGN_EMAIL_SECRET", "CONDOLA_ENV"]) {
  if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
 }
});


async function send(flow: string) { return handlers.accept(req("/api/line/invites/accept",{ flow,emailAction:"send" })); }
function code() { const value=messages.at(-1)?.text.match(/驗證碼是 (\d{6})，/)?.[1]; assert.ok(value,"fake email contains six digits");return value; }
async function row(flow: string) { return (await db.query(`SELECT e.* FROM app.plt59_email_codes e JOIN app.b033_line_flows f ON f.id=e.flow_id
 WHERE f.flow_hash=$1 ORDER BY e.sent_at DESC,e.id DESC LIMIT 1`,[lineHash(flow)])).rows[0]; }
async function ageSend() { await db.query("UPDATE app.plt59_email_codes SET sent_at=sent_at-interval '61 seconds'"); }
async function unbound(id: string) {
 await pending(id); assert.equal((await db.query("SELECT count(*)::int n FROM line_account_links WHERE contact_id=$1",[contact])).rows[0].n,0);
}
async function start() { const f=await invite();await verify(f.flow);await parsed(await send(f.flow));return f; }

test("PLT-59 PR2 happy path: send only after verified LINE and tap, confirmed auth email, hash-only, consume exactly once",async()=>{
 const f=await invite();
 await db.query("UPDATE invitations SET email='  DIFFERENT@example.test  ' WHERE id=$1",[f.id]);
 const before=await page(f.flow);assert.doesNotMatch(before,/maskedEmail|plt59-line-send/);
 await parsed(await send(f.flow),401);assert.equal(messages.length,0);
 await verify(f.flow);const html=await page(f.flow);assert.match(html,/plt59-line-send/);assert.doesNotMatch(html,/name="password"/);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_email_codes")).rows[0].n,0);
 await parsed(await send(f.flow));assert.equal(messages.length,1);
 const email=(await db.query("SELECT email FROM auth.users WHERE id=$1",[USERS.tenant])).rows[0].email;
 assert.ok(messages[0].to===email);const challenge=await row(f.flow);
 assert.equal(challenge.delivery,"accepted");assert.ok(/^[a-f0-9]{64}$/.test(challenge.code_hash));
 assert.ok(!JSON.stringify(challenge).includes(code()));assert.ok(!JSON.stringify(challenge).includes(email));
 const result=await accept(f.flow,{emailCode:code(),portalConsent:"true"});assert.equal((await parsed(result)).next,"/t");assert.match(result.headers.get("set-cookie")??"",/staging_condola_line_joined=/);
 const portalConsents=async()=>(await db.query("SELECT source,terms_version,privacy_version FROM public.consents WHERE user_id=$1 AND source='portal'",[USERS.tenant])).rows;
 const expected=[{source:"portal",terms_version:TERMS_VERSION,privacy_version:PRIVACY_VERSION}];
 assert.deepEqual(await portalConsents(),expected);
 assert.ok((await row(f.flow)).consumed_at);await parsed(await accept(f.flow,{emailCode:code()}),409);
 assert.deepEqual(await portalConsents(),expected);
 const audits=(await db.query("SELECT event_type,new_row,reason FROM audit_log WHERE table_name='plt59_email_codes' ORDER BY id")).rows;
 assert.ok(audits.some(a=>a.event_type==='plt59_email_send'));assert.ok(audits.some(a=>a.event_type==='plt59_email_bind'));
 assert.ok(audits.every(a=>a.new_row.email===maskedJoinEmail(email)));
 assert.ok(!JSON.stringify(audits).includes(email));assert.ok(!JSON.stringify(audits).includes(code()));
});
test("PLT-59 PR2 invite email case/whitespace never changes confirmed delivery destination",async()=>{
 const email=(await db.query("SELECT email FROM auth.users WHERE id=$1",[USERS.tenant])).rows[0].email;
 const f=await invite();await db.query("UPDATE invitations SET email=$2 WHERE id=$1",[f.id,`  ${email.toUpperCase()}  `]);
 await verify(f.flow);await parsed(await send(f.flow));assert.ok(messages[0].to===email);
 await parsed(await accept(f.flow,{emailCode:code(),portalConsent:"true"}));
});
test("PLT-59 PR2 five wrong attempts persist, void challenge and remove input without binding",async()=>{
 const f=await start(), correct=code(), wrong=String((Number(correct)+1)%1000000).padStart(6,"0");
 for(let n=1;n<=5;n++) {const result=await parsed(await accept(f.flow,{emailCode:wrong,portalConsent:"true"}),n===5?429:401);assert.equal(result.error,n===5?'code_locked':'code_wrong');assert.equal((await row(f.flow)).wrong_attempts,n);await unbound(f.id);}
 const html=await page(f.flow);assert.match(html,/plt59-line-code_locked/);assert.doesNotMatch(html,/name="emailCode"/);
 await parsed(await accept(f.flow,{emailCode:correct}),429);assert.ok((await row(f.flow)).voided_at);
});
test("PLT-59 PR2 expired code is refused and audited without binding",async()=>{
 const f=await start();await db.query("UPDATE app.plt59_email_codes SET expires_at=clock_timestamp()-interval '1 second'");
 assert.equal((await parsed(await accept(f.flow,{emailCode:code()}),401)).error,'code_expired');await unbound(f.id);
 assert.match(await page(f.flow),/驗證碼已過期，請重新寄送。/);
 assert.equal((await db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='plt59_email_failure'")).rows[0].n,1);
});
test("PLT-59 PR2 resend under 60 seconds refused, new send voids old, sixth per account/hour refused",async()=>{
 const f=await start(), old=code();await parsed(await send(f.flow),429);assert.equal(messages.length,1);
 for(let n=2;n<=5;n++){await ageSend();await parsed(await send(f.flow));assert.equal(messages.length,n);}
 await ageSend();assert.equal((await parsed(await send(f.flow),429)).error,'send_locked');assert.equal(messages.length,5);
 const rows=(await db.query("SELECT voided_at FROM app.plt59_email_codes ORDER BY sent_at")).rows;
 assert.equal(rows.filter(r=>r.voided_at).length,4);
 assert.ok(old!==code(),"resends cannot revive the previous six digits");
 await parsed(await accept(f.flow,{emailCode:old,portalConsent:"true"}),401);
 await parsed(await accept(f.flow,{emailCode:code(),portalConsent:"true"}));
});
test("PLT-59 PR2 code cannot replay in another flow, account or LINE subject",async()=>{
 const f=await start(), original=code();
 const other=await invite();await verify(other.flow);await parsed(await accept(other.flow,{emailCode:original}),401);
 await unbound(other.id);
 // Corrupt only the challenge's binding in the disposable fixture: each change must reject.
 const challenge=await row(f.flow);
 for(const field of ['user_id','flow_id','subject_hash'] as const) {
  if(field==='user_id') await db.query("UPDATE app.plt59_email_codes SET user_id=$2 WHERE id=$1",[challenge.id,USERS.owner]);
  if(field==='flow_id') await db.query("UPDATE app.plt59_email_codes SET flow_id=(SELECT id FROM app.b033_line_flows WHERE flow_hash=$2) WHERE id=$1",[challenge.id,lineHash(other.flow)]);
  if(field==='subject_hash') await db.query("UPDATE app.plt59_email_codes SET subject_hash=$2 WHERE id=$1",[challenge.id,lineHash(randomProof())]);
  await parsed(await accept(other.flow,{emailCode:original,portalConsent:"true"}),401);await unbound(other.id);
  await db.query("UPDATE app.plt59_email_codes SET user_id=$2,flow_id=$3,subject_hash=$4 WHERE id=$1",[challenge.id,challenge.user_id,challenge.flow_id,challenge.subject_hash]);
 }
});
test("PLT-59 PR2 own 2FA requires correct TOTP as well as email code",async()=>{
 const secret=randomBase32();
 await db.query("INSERT INTO user_mfa(user_id,enabled,totp_secret) VALUES($1,true,$2) ON CONFLICT(user_id) DO UPDATE SET enabled=true,totp_secret=$2",[USERS.tenant,secret]);
 const f=await start();assert.match(await page(f.flow),/name="secondFactor"/);
 await parsed(await accept(f.flow,{emailCode:code(),portalConsent:"true"}),401);await unbound(f.id);
 // PLT-34: while the person waits, a right code is not read and the emailed code is not used up.
 const key=secondStepKey(USERS.tenant,"2fa");
 await db.query("INSERT INTO app.b033_line_limits(key_hash,attempts,reset_at) VALUES($1,5,now()+interval '15 minutes') ON CONFLICT(key_hash) DO UPDATE SET attempts=5,reset_at=EXCLUDED.reset_at",[key]);
 const used=(await row(f.flow)).wrong_attempts;
 assert.deepEqual(await parsed(await accept(f.flow,{emailCode:code(),secondFactor:totpCode(secret),portalConsent:"true"}),429),{error:"rate_limited"});
 assert.equal((await row(f.flow)).wrong_attempts,used);await unbound(f.id);
 await db.query("UPDATE app.b033_line_limits SET reset_at=now() WHERE key_hash=$1",[key]);
 // One database connection at a time: behind a pooler, a request that holds one and waits for a second can wait forever.
 const {connect}=Client.prototype;let open=0,most=0;
 Client.prototype.connect=function(this:Client){most=Math.max(most,++open);this.once("end",()=>{open-=1;});return (connect as ()=>Promise<unknown>).call(this);} as typeof connect;
 try{
  // The step runs twice, once before and once after the count. A wrong code still counts once, for the person and for the emailed code.
  const wrong=String((Number(totpCode(secret))+500000)%1000000).padStart(6,"0");
  await parsed(await accept(f.flow,{emailCode:code(),secondFactor:wrong,portalConsent:"true"}),401);
  assert.equal((await row(f.flow)).wrong_attempts,used+1);await unbound(f.id);
  assert.equal((await db.query("SELECT attempts FROM app.b033_line_limits WHERE key_hash=$1",[key])).rows[0].attempts,1);
  await parsed(await accept(f.flow,{emailCode:code(),secondFactor:totpCode(secret),portalConsent:"true"}));
 }finally{Client.prototype.connect=connect;}
 assert.equal(most,1);
});
// Spec-Change: PLT-76-AC13. Only a colleague's company can ask for the second step, and a colleague is refused before it now.
test("PLT-76-AC13 a colleague whose company asks for a second step hears the reason after the right code, and nothing is used up",async()=>{
 await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance','active')",[ORG2_ID,USERS.tenant]);
 await db.query("UPDATE organizations SET settings=settings||'{\"require_2fa\":true}'::jsonb WHERE id=$1",[ORG2_ID]);
 const f=await start();await page(f.flow);
 assert.equal((await parsed(await accept(f.flow,{emailCode:code(),portalConsent:"true"}),409)).error,"staff_account");
 await unbound(f.id);assert.equal((await row(f.flow)).wrong_attempts,0);assert.equal((await row(f.flow)).consumed_at,null);
});
test("PLT-59 PR2 consent unticked and cross-org hints refuse without consumption",async()=>{
 const f=await start();await parsed(await accept(f.flow,{emailCode:code(),consentTextKey:undefined}),403);
 assert.deepEqual(await parsed(await accept(f.flow,{emailCode:code()}),403),{error:"consent_required"});
 assert.equal((await row(f.flow)).consumed_at,null);
 assert.equal((await row(f.flow)).wrong_attempts,0);
 assert.deepEqual(await parsed(await accept(f.flow,{emailCode:code(),orgId:ORG2_ID}),409),{error:"account_mismatch"});await unbound(f.id);
 assert.equal((await row(f.flow)).consumed_at,null);assert.equal((await row(f.flow)).wrong_attempts,0);
});
test("CoS: after PR 2 -> an account that was used before asks for the code from the mail",async()=>{
 const user=await wizard();
 // Spec-Change: PLT-59, an unused account that holds something at another company opens with that company's invitation (line-join-accounts).
 await db.query("UPDATE auth.users SET last_sign_in_at=now() WHERE id=$1",[user]);
 const f=await invite();await verify(f.flow);assert.match(await page(f.flow),/plt59-line-send/);assert.doesNotMatch(await page(f.flow),/name="password"/);
 assert.equal((await parsed(await accept(f.flow),401)).error,'email_code_required');await unbound(f.id);
 await parsed(await send(f.flow));await parsed(await accept(f.flow,{emailCode:code(),portalConsent:"true"}));
});
// Spec-Change: PLT-59-AC10, with the switch off the card has no form and says to contact the company.
test("PLT-59 PR2 flag OFF shows no form and creates no code rows or new audit",async()=>{
 await flag(false);const f=await invite();assert.ok(!f.cookies.includes(cookieName(LINE_JOIN_RECOVERY_COOKIE)));await verify(f.flow);assert.doesNotMatch(await page(f.flow),/name="password"|<input/);
 assert.equal((await parsed(await send(f.flow),409)).error,"contact_company");assert.equal(messages.length,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_email_codes")).rows[0].n,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM audit_log WHERE table_name='plt59_email_codes'")).rows[0].n,0);
});
test("PLT-59 PR2 AC8 minted email stays fail-closed with no send card, code row or mail",async()=>{
 const user=await wizard();await db.query("UPDATE auth.users SET email=$2,last_sign_in_at=now() WHERE id=$1",[user,`portal-${randomUUID()}@demo.condola.local`]);
 const f=await invite();await verify(f.flow);
 assert.doesNotMatch(await page(f.flow),/plt59-send|plt59-line-send|寄送驗證碼/);
 // Spec-Change: CoS 12/06 ruling — existing minted principals always use the AC8 company refusal with the flag ON.
 const company = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
 assert.deepEqual(await parsed(await accept(f.flow, { email: "different@example.test" }),409), { error: "contact_company", company });
 assert.deepEqual(await parsed(await accept(f.flow),409), { error: "contact_company", company });
 assert.deepEqual(await parsed(await send(f.flow),409), { error: "contact_company", company });
 assert.equal(messages.length,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_email_codes")).rows[0].n,0);await unbound(f.id);
 assert.equal((await db.query("SELECT user_id FROM contacts WHERE id=$1",[contact])).rows[0].user_id,user);
 // The same with the switch off.
 await flag(false);const off=await invite();await verify(off.flow);
 assert.deepEqual(await parsed(await accept(off.flow),409), { error: "contact_company", company });
 assert.equal(messages.length,0);await unbound(off.id);await flag(true);
});
test("PLT-59 PR2 expired flow renders restart, fresh flow pins same invitation and requires LINE verification again",async()=>{
 const f=await start();await db.query("UPDATE app.b033_line_flows SET expires_at=clock_timestamp()-interval '1 second' WHERE flow_hash=$1",[lineHash(f.flow)]);
 assert.deepEqual(await parsed(await accept(f.flow,{emailCode:code()}),410),{error:"flow_expired"});
 assert.equal((await row(f.flow)).consumed_at,null);
 const html=await page(f.flow);assert.match(html,/操作時間已過，請重新開始/);assert.match(html,/plt59-restart/);assert.doesNotMatch(html,/name="password"/);
 const next=await parsed(await handlers.accept(req('/api/line/invites/accept',{flow:f.flow,emailAction:'restart'})));
 const restarted=(await db.query("SELECT invitation_id,verified_hash,expires_at FROM app.b033_line_flows WHERE flow_hash=$1",[lineHash(next.flow)])).rows[0];
 assert.equal(restarted.invitation_id,f.id);assert.equal(restarted.verified_hash,null);
 assert.ok(restarted.expires_at.getTime()>Date.now()+890000);await parsed(await send(next.flow),401);await unbound(f.id);
});
test("PLT-59 PR2 RLS denies anonymous/authenticated access, service-only privileges and no public RPC",async()=>{
 for(const role of ['anon','authenticated'] as const){
  await db.query('BEGIN');try {await asApiRole(db,role);await assert.rejects(db.query('SELECT * FROM app.plt59_email_codes'),(e:{code:string})=>e.code==='42501');}finally{await db.query('ROLLBACK');}
 }
 const rel=(await db.query("SELECT relrowsecurity FROM pg_class WHERE oid='app.plt59_email_codes'::regclass")).rows[0];assert.equal(rel.relrowsecurity,true);
 for(const role of ['anon','authenticated'])for(const privilege of ['SELECT','INSERT','UPDATE','DELETE'])
  assert.equal((await db.query("SELECT has_table_privilege($1,'app.plt59_email_codes',$2) ok",[role,privilege])).rows[0].ok,false);
});

test("PLT-59 PR2 parallel send reservations serialize the account budget",async()=>{
 const f=await invite();await verify(f.flow);
 const results=await Promise.all([send(f.flow),send(f.flow)]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,429]);assert.equal(messages.length,1);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_email_codes")).rows[0].n,1);
});
test("PLT-59 PR2 missing confirmed email or changed confirmed address cannot send/consume another address proof",async()=>{
 const f=await start();await db.query("UPDATE auth.users SET email_confirmed_at=NULL WHERE id=$1",[USERS.tenant]);
 await parsed(await accept(f.flow,{emailCode:code()}),401);await parsed(await send(f.flow),401);await unbound(f.id);
 await db.query("UPDATE auth.users SET email=$2,email_confirmed_at=now() WHERE id=$1",[USERS.tenant,`changed-${randomUUID()}@example.test`]);
 await parsed(await accept(f.flow,{emailCode:code()}),401);assert.equal((await row(f.flow)).consumed_at,null);await unbound(f.id);
});
test("PLT-59 PR2 mail sender failure is recorded and voids only the reserved code, without a real send",async()=>{
 mailFails=true;const f=await invite();await verify(f.flow);
 assert.equal((await parsed(await send(f.flow),503)).error,"line_unavailable");assert.equal(messages.length,1);const challenge=await row(f.flow);
 assert.equal(challenge.delivery,'failed');assert.ok(challenge.voided_at);await unbound(f.id);
 assert.equal((await db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='plt59_email_failure' AND reason='failed'")).rows[0].n,1);
});

for(const state of ['expired','revoked','accepted'] as const)test(`PLT-59 PR2 ${state} invitation keeps dead-link message and cannot restart`,async()=>{
 const f=await start();
 if(state==='expired') await db.query("UPDATE invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[f.id]);
 else await db.query("UPDATE invitations SET status=$2 WHERE id=$1",[f.id,state]);
 await db.query("UPDATE app.b033_line_flows SET expires_at=clock_timestamp()-interval '1 second' WHERE flow_hash=$1",[lineHash(f.flow)]);
 const html=await page(f.flow);assert.match(html,/加入連結已失效/);assert.doesNotMatch(html,/plt59-restart/);
 const result=await handlers.accept(req('/api/line/invites/accept',{flow:f.flow,emailAction:'restart'}));assert.ok(result.status>=400);
});

test("PLT-59 AC8 contact bound to another account refuses without code or delivery", async () => {
 // A bound principal without a login address falls back to the invite address.
 const f = await invite();
 await verify(f.flow);
 const other = await wizard();
 await db.query("UPDATE auth.users SET email=NULL WHERE id=$1", [other]);
 const company = (await db.query("SELECT name FROM organizations WHERE id=$1", [ORG_ID])).rows[0].name;
 const html = await page(f.flow);
 assert.match(html, /"joinContactCompany":true/);
 assert.ok(html.includes(`請聯絡${company}。`));
 assert.doesNotMatch(html, /plt59-line-send|plt59-send|maskedEmail|requiresTotp|name="password"/);
 assert.deepEqual(await parsed(await accept(f.flow),409), { error: "contact_company", company });
 assert.deepEqual(await parsed(await send(f.flow),409), { error: "contact_company", company });
 await unbound(f.id);
 assert.equal((await db.query("SELECT user_id FROM contacts WHERE id=$1",[contact])).rows[0].user_id,other);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.plt59_email_codes")).rows[0].n,0);
 assert.equal(messages.length,0);
});
test("PLT-59 AC8 browser signed in as another account retains generic mismatch", async () => {
 const { createSessionOn, SESSION_COOKIE } = await import("./auth");
 const f = await start();
 const token = await createSessionOn(db, USERS.owner, false, { ua: null, ip: null });
 const request = req("/api/line/invites/accept", { flow: f.flow, emailCode: code(), consentTextKey: "line.binding.v1" });
 request.headers.set("Cookie", request.headers.get("Cookie") + `; ${cookieName(SESSION_COOKIE)}=${token}`);
 assert.deepEqual(await parsed(await handlers.accept(request),409), { error: "account_mismatch" });
 await unbound(f.id);
 assert.equal((await row(f.flow)).consumed_at,null);
 assert.equal(messages.length,1);
});

test("PLT-59 PR2 send commits reservation before dispatch; page completes while delivery is outstanding", async () => {
 const f = await invite(); await verify(f.flow);
 let entered!: () => void, release!: () => void;
 const started = new Promise<void>(resolve => { entered = resolve; });
 const blocked = new Promise<void>(resolve => { release = resolve; });
 waitForMail = async () => { entered(); await blocked; };
 const sending = send(f.flow);
 try {
  await Promise.race([started, sending.then(() => { throw new Error("send finished before dispatch"); })]);
  assert.equal((await row(f.flow)).delivery, "pending");
  const html = await page(f.flow);
  assert.match(html, /plt59-line-send/);
  assert.equal((await row(f.flow)).delivery, "pending");
  // A completed dispatch must not reopen the now-expired flow just to build its response.
  await db.query("UPDATE app.b033_line_flows SET expires_at=clock_timestamp()-interval '1 second' WHERE flow_hash=$1", [lineHash(f.flow)]);
 } finally { release(); waitForMail = undefined; await sending; }
 const result = await parsed(await sending);
 assert.equal(result.emailCode.state, "code");
 assert.equal((await row(f.flow)).delivery, "accepted");
});

test("PLT-59 PR2 stale pending is retryable and pending proof cannot be consumed", async () => {
 const f = await start();
 const challenge = await row(f.flow);
 // Model lost finalization after dispatch in the disposable fixture.
 await db.query("UPDATE app.plt59_email_codes SET delivery='pending',sent_at=clock_timestamp()-interval '121 seconds' WHERE id=$1", [challenge.id]);
 const view = await parsed(await handlers.accept(req("/api/line/invites/accept", { flow: f.flow, emailAction: "view" })));
 assert.equal(view.emailCode.state, "send");
 assert.ok(view.emailCode.resendAt <= Date.now());
 await parsed(await accept(f.flow, { emailCode: code() }), 401);
 await unbound(f.id);
 await parsed(await send(f.flow));
 assert.equal(messages.length, 2);
 assert.ok((await db.query("SELECT voided_at FROM app.plt59_email_codes WHERE id=$1", [challenge.id])).rows[0].voided_at);
});

test("PLT-59 recovery proof alone cannot authorize any non-restart email action", async () => {
 const f = await invite(); await verify(f.flow);
 assert.ok(f.cookies.includes(cookieName(LINE_JOIN_RECOVERY_COOKIE)));
 for (const fields of [{}, { emailAction: "send" }, { emailAction: "view" }]) {
  const request = req("/api/line/invites/accept", { flow: f.flow, ...fields });
  request.headers.set("Cookie", `${cookieName(LINE_JOIN_RECOVERY_COOKIE)}=${browser}.${csrf}`);
  assert.deepEqual(await parsed(await handlers.accept(request), 403), { error: "csrf" });
 }
 assert.equal(messages.length, 0);
});

for (const status of ["invited", "removed"] as const) test(`PLT-59 existing-email branch uses only active 2FA memberships (${status})`, async () => {
 await db.query("DELETE FROM user_mfa WHERE user_id=$1", [USERS.tenant]);
 await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'maintenance',$3)", [ORG2_ID, USERS.tenant, status]);
 await db.query("UPDATE organizations SET settings=settings||'{\"require_2fa\":true}'::jsonb WHERE id=$1", [ORG2_ID]);
 const f = await start();
 assert.match(await page(f.flow), /"requiresTotp":false/);
 await parsed(await accept(f.flow, { emailCode: code(), portalConsent: "true" }));
});

test("PLT-59 recovery-only expired render does not renew ordinary proof; restart does", async () => {
 const f = await invite(); await verify(f.flow);
 await db.query("UPDATE app.b033_line_flows SET expires_at=clock_timestamp()-interval '1 second' WHERE flow_hash=$1", [lineHash(f.flow)]);
 const recovery = `${cookieName(LINE_JOIN_RECOVERY_COOKIE)}=${browser}.${csrf}`;
 const renderRequest = req(`/t/liff?flow=${f.flow}`);
 renderRequest.headers.set("Cookie", recovery);
 const rendered = await createLiffBootstrap("tenant")(renderRequest);
 assert.equal(rendered.status, 200);
 assert.match(await rendered.text(), /plt59-restart/);
 assert.equal(rendered.headers.get("set-cookie"), null);
 const restartRequest = req("/api/line/invites/accept", { flow: f.flow, emailAction: "restart" });
 restartRequest.headers.set("Cookie", recovery);
 const restarted = await handlers.accept(restartRequest);
 await parsed(restarted);
 assert.ok((restarted.headers.get("set-cookie") ?? "").includes(cookieName(LINE_BROWSER_COOKIE)));
});
