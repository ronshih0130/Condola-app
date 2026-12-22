/** S3ALINE-AUTH-1..7 / TEN-60-AC6 / OWN-37. The sole trusted LINE evidence writer caller.
 * Runtime login is trusted (S-A); only DB helpers set the transaction-bound writer marker.
 * Provider exchange is injected only in slice 1. No production provider adapter is installed.
 */
import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { withClient } from "../db";
import { consentCoversCurrent, type StoredConsent } from "../consent";
import type { Session } from "../types";
import { admit, type LineCodeExchange } from "../line/login-link";
import { lineAuthorizationUrl } from "../line/oauth-authorize";
import { lineHash, LineError, verifyFreshLoginToken } from "../line/login-token";
import { providerUserHash, type SecretResolver } from "../line/webhook";
import { lockSigningCase } from "./lock";
import { EsignRepo, requireSigningPhotos, type Connection } from "./repo";

export const LINE_ERROR_KEYS = ["esign.line.retry", "esign.line.expired", "esign.line.wrongAccount", "esign.line.notLinked", "esign.line.unavailable"] as const;
export type LineIdentityKey = typeof LINE_ERROR_KEYS[number];
// Slice 2 owns copy. Existing generic error is the display fallback for all five keys.
export const LINE_ERROR_COPY = Object.fromEntries(LINE_ERROR_KEYS.map(key => [key, "errors.generic"]));
export class LineIdentityError extends Error {
  constructor(readonly key: LineIdentityKey = "esign.line.retry", readonly reason = "retry", readonly off = false) { super(key); }
}
/** Map only bounded known reasons; never return a database/provider message to the client. */
export function lineIdentityFailure(error: unknown): LineIdentityError {
  if (error instanceof LineIdentityError) return error;
  if (error instanceof LineError && error.code === "rate_limited") return new LineIdentityError("esign.line.retry","retry");
  if (error instanceof LineError && error.code === "invalid_line_token") return new LineIdentityError("esign.line.retry","invalid_proof");
  const e = error as { code?: string; message?: string } | null;
  if (e?.code === "55P03") return new LineIdentityError("esign.line.retry","retry");
  if (e?.message === "S3ALINE off") return new LineIdentityError("esign.line.unavailable","unavailable",true);
  if (e?.message === "S3ALINE expired") return new LineIdentityError("esign.line.expired","expired");
  if (e?.message === "S3ALINE not linked") return new LineIdentityError("esign.line.notLinked","changed");
  if (e?.code === "42501" || e?.code === "P0002") return new LineIdentityError("esign.line.retry","changed");
  return new LineIdentityError("esign.line.unavailable","unavailable");
}
export function lineIdentityEnv(env: Record<string,string|undefined> = process.env) {
  return env.ESIGN_LINE_ENABLED === "true" && env.ESIGN_ENABLED === "true" && env.LINE_PLATFORM_ENABLED === "true";
}
export function canonicalCallback(origin: string | undefined) {
  try {
    if (!origin) throw new Error();
    const u = new URL(origin);
    if (u.protocol !== "https:" || u.origin !== origin || u.username || u.password) throw new Error();
    return `${u.origin}/api/esign/line/callback`;
  } catch { throw new LineIdentityError("esign.line.unavailable", "unavailable"); }
}
const proof = () => randomBytes(32).toString("base64url");
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const validProof = (value: string) => /^[\w-]{43}$/.test(value);
type Runner = <T>(session: Session, work: (c: Client) => Promise<T>) => Promise<T>;
const transaction: Runner = (session, work) => withClient(async c => {
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL lock_timeout='3s'");
    await c.query("SET LOCAL statement_timeout='8s'");
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)",
      [session.userId,session.orgId,session.environment]);
    const result = await work(c);
    await c.query("COMMIT");
    return result;
  } catch (error) { await c.query("ROLLBACK"); throw error; }
});
type Flow = {
  id: string; org_id: string; user_id: string; persona: string; line_channel_id: string;
  esign_session_id: string; esign_case_id: string; esign_version_id: string; esign_identity_id: string;
  esign_channel_config: string; nonce_hash: string; oauth_started_at: Date; expires_at: Date; return_path: string;
};
type Channel = { config: string; id: string; login_channel_id: string; login_channel_secret_ref: string; line_provider_id: string };
type Dependencies = { run?: Runner; enabled?: () => boolean; callbackOrigin?: string; disableAutoLogin?: boolean;
  exchange?: LineCodeExchange; resolve?: SecretResolver };
export class LineIdentity {
  private run: Runner;
  constructor(private deps: Dependencies = {}) { this.run = deps.run ?? transaction; }
  private env() {
    if (!(this.deps.enabled?.() ?? lineIdentityEnv())) throw new LineIdentityError("esign.line.unavailable", "unavailable", true);
  }
  private async gate(c: Connection, session: Session) {
    this.env();
    if (!consentCoversCurrent(session.consent ?? null) || !["tenant","owner"].includes(session.kind) || session.role !== null)
      throw new LineIdentityError("esign.line.notLinked", "changed");
    const row = await c.query<{ enabled: boolean }>("SELECT app.b001s3line_gate($1::uuid,$2::text) enabled",[session.orgId,session.kind]);
    if (row.rows[0]?.enabled !== true) throw new LineIdentityError("esign.line.unavailable", "unavailable", true);
    const scope = await c.query(`SELECT 1 FROM organizations WHERE id=$1 AND environment::text=$2 AND coalesce(live_org_id,id)=$3`,
      [session.orgId,session.environment,session.liveOrgId]);
    if (scope.rowCount !== 1) throw new LineIdentityError("esign.line.retry", "changed");
  }
  async available(session: Session) {
    try { this.env(); return await this.run(session, async c => { await this.gate(c,session); return true; }); }
    catch { return false; }
  }
  private async currentConsent(c: Connection, session: Session) {
    const r = await c.query<StoredConsent>(`SELECT accepted_at::text,terms_version,privacy_version,source FROM public.consents
      WHERE user_id=$1 ORDER BY recorded_at DESC,id DESC LIMIT 1`,[session.userId]);
    if (!consentCoversCurrent(r.rows[0] ?? null)) throw new LineIdentityError("esign.line.retry","changed");
  }
  private async signing(c: Connection, session: Session, caseId: string, versionId: string) {
    await this.gate(c,session);
    const leaseId = await lockSigningCase(c,session,caseId,versionId,true,true);
    await c.query("SELECT id FROM esign_signers WHERE version_id=$1 AND id=$2 FOR UPDATE NOWAIT",[versionId,session.userId]);
    await c.query("SELECT id FROM auth_sessions WHERE id=$1 AND user_id=$2 FOR SHARE NOWAIT",[session.sessionId,session.userId]);
    await this.currentConsent(c,session);
    await requireSigningPhotos(c,session,leaseId);
  }
  private async channel(c: Connection, id: string) {
    const r=await c.query<Channel>(`SELECT id,login_channel_id,login_channel_secret_ref,line_provider_id,
      md5(jsonb_build_array(line_provider_id,login_channel_id,login_channel_secret_ref,tenant_config_verified_at)::text) config
      FROM line_channels WHERE id=$1 FOR SHARE NOWAIT`,[id]);
    if (!r.rows[0]) throw new LineIdentityError("esign.line.unavailable","unavailable");
    return r.rows[0];
  }
  private async preExchange(session: Session, flow: Flow) {
    return this.run(session,async c=>{
      await this.signing(c,session,flow.esign_case_id,flow.esign_version_id);
      const live=await c.query("SELECT id FROM auth_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE NOWAIT",
        [session.sessionId,session.userId]);
      if(live.rowCount!==1)throw new LineIdentityError("esign.line.retry","changed");
      const selected=(await c.query<{id:string}>("SELECT app.b033_selected_channel($1) id",[session.orgId])).rows[0]?.id;
      if(selected!==flow.line_channel_id)throw new LineIdentityError("esign.line.retry","changed");
      const ch=await this.channel(c,selected);
      if(ch.config!==flow.esign_channel_config)throw new LineIdentityError("esign.line.retry","changed");
      return ch;
    });
  }
  async start(session: Session, input: { caseId: string; versionId: string }) {
    this.env();
    const redirectUri=canonicalCallback(this.deps.callbackOrigin ?? process.env.ESIGN_LINE_CALLBACK_ORIGIN);
    const handle=proof(), browser=proof(), csrf=proof(), state=proof(), nonce=proof(), verifier=proof();
    return this.run(session,async c=>{
      await this.gate(c,session);
      if (!UUID.test(input.caseId) || !UUID.test(input.versionId)) throw new LineIdentityError();
      await this.signing(c,session,input.caseId,input.versionId);
      await admit(c,`esign-create-org:${session.orgId}`,100);
      await admit(c,`esign-create-user:${session.orgId}:${session.userId}`,20);
      const r=await c.query<{id:string}>(`SELECT app.b001s3line_start($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) id`,
        [session.orgId,session.userId,session.sessionId,input.caseId,input.versionId,session.kind,
          ...[handle,browser,csrf,state,nonce,verifier].map(lineHash)]);
      const f=(await c.query<Flow>("SELECT * FROM app.b033_line_flows WHERE id=$1",[r.rows[0].id])).rows[0];
      const ch=await this.channel(c,f.line_channel_id);
      const url=lineAuthorizationUrl({channelId:ch.login_channel_id,redirectUri,state,nonce,verifier,
        fresh:true,disableAutoLogin:this.deps.disableAutoLogin});
      return {url,handle,browser,csrf,verifier};
    });
  }
  async callback(session: Session, input: { handle: string; browser: string; csrf: string; state: string; verifier: string; code?: string; error?: string }) {
    this.env();
    const redirectUri=canonicalCallback(this.deps.callbackOrigin ?? process.env.ESIGN_LINE_CALLBACK_ORIGIN);
    // Commit the claim before any exchange. Invalid foreign proof cannot burn a valid callback.
    const claimed=await this.run(session,async c=>{
      await this.gate(c,session);
      await this.currentConsent(c,session);
      if (![input.handle,input.browser,input.csrf,input.state,input.verifier].every(validProof)) throw new LineIdentityError();
      const r=await c.query<Flow>(`SELECT * FROM app.b001s3line_claim($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [session.orgId,session.userId,session.sessionId,session.kind,...[input.handle,input.browser,input.csrf,input.state,input.verifier].map(lineHash)]);
      await admit(c,`esign-exchange:${session.orgId}:${session.userId}`,30);
      return r.rows[0];
    });
    try {
      if (input.error) throw new LineIdentityError("esign.line.retry","cancelled");
      if (!input.code || input.code.length>4096) throw new LineIdentityError("esign.line.retry","invalid_proof");
      // Recheck after durable claim and before provider credentials. No locks held across HTTP.
      const ch=await this.preExchange(session,claimed);
      this.env();
      if (!this.deps.exchange || !this.deps.resolve) throw new LineIdentityError("esign.line.unavailable","unavailable");
      const secret=await this.deps.resolve(ch.login_channel_secret_ref);
      if (!secret?.secret || !secret.identityPepper) throw new LineIdentityError("esign.line.unavailable","unavailable");
      await this.preExchange(session,claimed); // Secret resolution may have yielded while a gate/session/channel changed.
      this.env();
      const token=await this.deps.exchange({code:input.code,verifier:input.verifier,redirectUri,channelId:ch.login_channel_id,secretRef:ch.login_channel_secret_ref});
      const claims=await verifyFreshLoginToken(token,secret.secret,ch.login_channel_id,claimed.nonce_hash,claimed.oauth_started_at.getTime());
      const hash=providerUserHash(ch.line_provider_id,claims.sub,secret.identityPepper);
      return await this.run(session,async c=>{
        await this.signing(c,session,claimed.esign_case_id,claimed.esign_version_id);
        await c.query("SELECT id FROM app.b033_line_flows WHERE id=$1 FOR UPDATE NOWAIT",[claimed.id]);
        await this.channel(c,claimed.line_channel_id);
        const dbNow=(await c.query<{at:Date}>("SELECT clock_timestamp() at")).rows[0].at;
        // Signature, exp/iat/nonce and auth_time are checked again with fresh DB time after lock waits.
        await verifyFreshLoginToken(token,secret.secret,ch.login_channel_id,claimed.nonce_hash,claimed.oauth_started_at.getTime(),dbNow.getTime());
        const identity=await c.query<{provider_user_hash:string}>("SELECT provider_user_hash FROM app.b033_line_identities WHERE id=$1 FOR SHARE NOWAIT",[claimed.esign_identity_id]);
        if(identity.rows[0]?.provider_user_hash!==hash)throw new LineIdentityError("esign.line.wrongAccount","wrong_account");
        await c.query("SELECT app.b001s3line_record($1,$2,$3,$4,$5,$6,$7)",[claimed.id,session.orgId,session.userId,session.sessionId,hash,
          new Date(claims.authTime*1000),new Date(claims.iat*1000)]);
        const at=(await c.query<{at:Date}>("SELECT clock_timestamp() at")).rows[0].at.toISOString();
        const repo=new EsignRepo({check:async()=>false},async (_actor,work)=>work(c),()=>true);
        await repo.recordLineIdentity(session,claimed.esign_case_id,claimed.esign_version_id,at,{flowId:claimed.id,sessionId:session.sessionId});
        return {next:claimed.return_path};
      });
    } catch(error) {
      const safe=lineIdentityFailure(error);
      // Completion has rolled back before entering this NEW transaction. Disable means no outcome write.
      if (!safe.off) {
        try { await this.run(session,async c=>{
          await this.gate(c,session);
          await c.query("SELECT app.b001s3line_outcome($1,$2,$3,$4,$5)",[claimed.id,session.orgId,session.userId,session.sessionId,safe.reason]);
        }); } catch { /* Durable claim remains burned. No retry, no logging of provider data. */ }
      }
      throw safe;
    }
  }
}
export const lineIdentity = new LineIdentity();
