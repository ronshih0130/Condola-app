import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { completeSecondFactor, createSession, signIn } from "./auth";
import { DEMO_PASSWORD } from "./demo-password";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { createLineFlow, exchangeLineSession, lineSessionOn, lineTransaction, randomProof, unlinkLine, type LineFlow } from "./line/login-link";
import { lineHash } from "./line/login-token";
import { providerUserHash } from "./line/webhook";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { backupCodes, randomBase32, totpCode } from "./totp";

// PLT-34; B-041 S-a2.5 "method, MFA, flow and session lineage" (the B-075 S2 gate); DESIGN-r3 §3 (method/owner/
// generation lineage survives MFA and session rotation), §4 "MFA lineage NIT is an activation blocker", §10 MFA/session
// ("Retire while TOTP/backup-code/enrollment challenge waits: no session. Generic MFA cannot drop lineage. Same-user
// Email cookie cannot be reused as an untracked LINE login. Switch rotation preserves method generation. Existing
// Email-only flow remains functional."), plus atomicity/rollback and lineage for new rows. Disposable clone; LINE
// gateways called directly with crafted flows (as b041-sa2-3-line-writers). No outbound.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let channel = "", contactA = "";
const A = ORG_ID, B = ORG2_ID;
const meta = { ua: "b041-sa2-5", ip: null };
const previous = { ...process.env };
const hex = () => randomBytes(32).toString("hex");
const loginSecret = "b041-sa25-secret", loginPepper = "b041-sa25-pepper";
const resolve = async () => ({ secret: loginSecret, identityPepper: loginPepper, destination: "local-bot" });
const sid = async (token: string) => (await db.query("SELECT id::text FROM auth_sessions WHERE token_hash=$1", [lineHash(token)])).rows[0]?.id as string | undefined;
const count = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].n as number;
const codeOf = (e: unknown) => (e as { code?: string }).code;

async function flag(key: string, org: string, extra: Record<string, unknown> = {}) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [key, JSON.stringify({ enabled: true, allowed_org_ids: [A, B], ...extra })]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [org, key]);
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  await resetAndSeed();
  process.env.DEMO_MODE = "false"; process.env.LINE_PLATFORM_ENABLED = "true"; process.env.BRAND_V2 = "false";
  process.env.LINE_CHANNEL_SECRETS = JSON.stringify({ "b041-sa25-ref": { secret: loginSecret, identityPepper: loginPepper, destination: "local-bot" } });
  for (const org of [A, B]) {
    for (const key of ["line_platform", "line_vendor_portal", "line_tenant_portal", "line_owner_portal"]) await flag(key, org);
    await flag("line_unified_entry", org, { expires_at: "2026-12-31T23:59:59-08:00" });
  }
  channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  await db.query("UPDATE line_channels SET login_channel_id='b041-sa25',login_channel_secret_ref='b041-sa25-ref',line_provider_id='b041-sa25-provider' WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_liff_configure($1,'legacy-tenant','legacy-vendor','legacy-owner')", [channel]);
  await db.query("SELECT app.b033_liff_configure_unified($1,'1234567890-SA25')", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  contactA = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant ORDER BY id LIMIT 1", [A, USERS.tenant])).rows[0].id;
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  for (const key of ["DEMO_MODE", "ID_DOC_ENCRYPTION_KEY", "LINE_PLATFORM_ENABLED", "BRAND_V2", "LINE_CHANNEL_SECRETS"]) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
});
test.beforeEach(async () => {
  await db.query("UPDATE organizations SET settings=settings - 'require_2fa' WHERE id=ANY($1::uuid[])", [[A, B]]);
  await db.query("DELETE FROM user_mfa WHERE user_id=ANY($1::uuid[])", [[USERS.tenant2, USERS.manager, USERS.tenant]]);
});

// ---------------------------------------------------------------- fixtures
async function mfa(user: string) {
  const secret = randomBase32(), codes = backupCodes();
  await db.query(`INSERT INTO user_mfa(user_id,totp_secret,enabled,backup_code_hashes,confirmed_at) VALUES($1,$2,true,$3,now())
    ON CONFLICT(user_id) DO UPDATE SET totp_secret=excluded.totp_secret,enabled=true,backup_code_hashes=excluded.backup_code_hashes`,
    [user, secret, codes.map(sha)]);
  return { secret, codes };
}
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
async function challenge(id: string) {
  return (await db.query(`SELECT purpose,b041_auth_method AS method,b041_owner_id::text AS owner,b041_owner_generation::text AS generation,
    b041_flow_id::text AS flow FROM auth_challenges WHERE id=$1`, [id])).rows[0] ?? null;
}
async function context(sessionId: string) {
  return (await db.query(`SELECT active_role,org_id::text,auth_method,owner_id::text,owner_generation::text,revision::int,revoked_at IS NOT NULL AS revoked
    FROM app.session_contexts WHERE session_id=$1`, [sessionId])).rows[0] ?? null;
}
async function projection(sessionId: string) {
  return (await db.query(`SELECT identity_id::text,flow_id::text,b041_auth_method AS method,b041_owner_id::text AS owner,b041_owner_generation::text AS generation
    FROM app.b033_line_sessions WHERE session_id=$1`, [sessionId])).rows[0] ?? null;
}
async function owner(user: string, hash: string, generation = 1) {
  return (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id,generation)
    VALUES('line',$1,'v1',$2,$2,$3) RETURNING id::text`, [hash, user, generation])).rows[0].id as string;
}
async function retire(id: string) {
  await db.query("UPDATE app.line_identity_owners SET state='retired',retired_at=now(),generation=generation+1 WHERE id=$1", [id]);
}
async function identity(user: string, hash: string) {
  return (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id::text`,
    [channel, hash, user])).rows[0].id as string;
}
async function verifiedFlow(hash: string, org = A, lineage?: { owner: string; generation: number }) {
  return (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id,verified_hash,verified_at,
      return_path,b041_auth_method,b041_owner_id,b041_owner_generation)
    VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes',$3,$4,now(),'/t',$5,$6,$7) RETURNING id::text`,
    [hex(), channel, org, hash, lineage ? "line" : null, lineage?.owner ?? null, lineage?.generation ?? null])).rows[0].id as string;
}
async function lineChallenge(user: string, flow: string, ownerId: string, generation: number, purpose: "2fa" | "enroll" = "2fa", secret: string | null = null) {
  return (await db.query(`INSERT INTO auth_challenges(user_id,purpose,remember,totp_secret,expires_at,b041_auth_method,b041_owner_id,b041_owner_generation,b041_flow_id)
    VALUES($1,$2,false,$3,now()+interval '10 minutes','line',$4,$5,$6) RETURNING id::text`, [user, purpose, secret, ownerId, generation, flow])).rows[0].id as string;
}
/**
 * A live company-A tenant portal link from `ident` to the person's tenant contact (the link a LINE MFA completion
 * revalidates). Replaces any earlier link of that contact on this channel.
 */
async function portalLink(user: string, ident: string) {
  const contact = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL ORDER BY id LIMIT 1", [A, user])).rows[0].id as string;
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1 AND line_channel_id=$2", [contact, channel]);
  return (await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at)
    VALUES($1,$2,$3,$4,'tenant','linked',now(),now()) RETURNING id::text`, [A, contact, channel, ident])).rows[0].id as string;
}
/** Wraps a statement the DB must reject in a rolled-back transaction. */
async function rejects(sql: string, args: unknown[], code: string, message?: string) {
  await db.query("BEGIN");
  try {
    await assert.rejects(db.query(sql, args), (e: unknown) => {
      assert.equal(codeOf(e), code, `${sql}: ${String(e)}`);
      if (message) assert.equal((e as Error).message, message);
      return true;
    });
  } finally { await db.query("ROLLBACK"); }
}
/** A temporary, clone-only failing audit trigger for one event type (dropped afterwards). */
async function failingAudit<T>(event: string, work: () => Promise<T>) {
  await db.query(`CREATE FUNCTION public.sa25_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.event_type='${event}' THEN RAISE EXCEPTION 'sa25 forced' USING ERRCODE='P0099'; END IF; RETURN NEW; END $$`);
  await db.query("CREATE TRIGGER sa25_fail_audit BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION public.sa25_fail_audit()");
  try { return await work(); } finally {
    await db.query("DROP TRIGGER sa25_fail_audit ON public.audit_log; DROP FUNCTION public.sa25_fail_audit()");
  }
}
function idToken(subject: string) {
  const now = Math.floor(Date.now() / 1000);
  const content = [{ alg: "HS256" }, { iss: "https://access.line.me", aud: "b041-sa25", sub: subject, iat: now - 1, exp: now + 300 }]
    .map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
  return `${content}.${createHmac("sha256", loginSecret).update(content).digest("base64url")}`;
}
/** USERS.tenant linked to LINE subject `subject` for its company-A tenant contact (unified entry). */
async function linkedLine() {
  const subject = `U${randomBytes(16).toString("hex")}`, hash = providerUserHash("b041-sa25-provider", subject, loginPepper);
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contactA]);
  const id = await identity(USERS.tenant, hash);
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,login_identity_id,persona,status,identity_verified_at,linked_at)
    VALUES($1,$2,$3,$4,'tenant','linked',now(),now())`, [A, contactA, channel, id]);
  const proof = { browser: randomProof(), csrf: randomProof() };
  const login = async (sessionToken?: string, lineage?: { owner: string; generation: number }) => {
    const flow = await createLineFlow({ purpose: "login", orgId: A, persona: "tenant" }, proof, { identityId: id });
    if (lineage) await db.query("UPDATE app.b033_line_flows SET b041_auth_method='line',b041_owner_id=$2,b041_owner_generation=$3 WHERE flow_hash=$1",
      [lineHash(flow.flow), lineage.owner, lineage.generation]);
    return exchangeLineSession(flow.flow, proof, idToken(subject), resolve, meta, { sessionToken });
  };
  return { hash, identity: id, login };
}
const tokenOf = (result: unknown) => {
  assert.ok(result && typeof result === "object" && "token" in result && typeof result.token === "string", `no token: ${JSON.stringify(result)}`);
  return (result as { token: string }).token;
};

// ---------------------------------------------------------------- catalog
test("B-041 S-a2.5 catalog: two pinned definer lineage guards, no client EXECUTE, bound BEFORE INSERT OR UPDATE", async () => {
  const rows = (await db.query(`SELECT p.proname,p.prosecdef,p.proconfig,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE x.grantee=0 AND x.privilege_type='EXECUTE') public_exec,
      has_function_privilege('anon',p.oid,'EXECUTE') a,has_function_privilege('authenticated',p.oid,'EXECUTE') u,has_function_privilege('service_role',p.oid,'EXECUTE') s
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='app' AND p.proname IN ('auth_challenge_lineage_guard','line_session_lineage_guard') ORDER BY 1`)).rows;
  assert.deepEqual(rows.map(r => r.proname), ["auth_challenge_lineage_guard", "line_session_lineage_guard"]);
  for (const r of rows) {
    assert.equal(r.prosecdef, true, r.proname);
    assert.ok(r.proconfig.some((c: string) => /^search_path=pg_catalog, ?pg_temp$/.test(c)) && r.proconfig.includes("lock_timeout=3s"), r.proname);
    assert.deepEqual([r.public_exec, r.a, r.u, r.s], [false, false, false, false], r.proname);
  }
  assert.deepEqual((await db.query(`SELECT tgname,tgrelid::regclass::text rel,tgtype::int,tgenabled,tgfoid::regproc::text fn FROM pg_trigger
    WHERE NOT tgisinternal AND tgname IN ('auth_challenge_lineage_guard','line_session_lineage_guard') ORDER BY 1`)).rows, [
    { tgname: "auth_challenge_lineage_guard", rel: "auth_challenges", tgtype: 1 | 2 | 4 | 16, tgenabled: "O", fn: "app.auth_challenge_lineage_guard" },
    { tgname: "line_session_lineage_guard", rel: "app.b033_line_sessions", tgtype: 1 | 2 | 4 | 16, tgenabled: "O", fn: "app.line_session_lineage_guard" }]);
});

// ---------------------------------------------------------------- Email MFA parity
test("§10 existing Email-only MFA remains functional: Email lineage on the challenge, wrong code keeps it, TOTP signs in once with an Email context", async () => {
  const { secret } = await mfa(USERS.tenant2);
  const first = await signIn("xiaomei.wang@tenant.demo", DEMO_PASSWORD, true, meta);
  assert.ok(!first.ok && "step" in first && first.step === "2fa", JSON.stringify(first));
  const id = (first as { challengeId: string }).challengeId;
  assert.deepEqual(await challenge(id), { purpose: "2fa", method: "email", owner: null, generation: null, flow: null });
  const sessions = () => count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]);
  const before = await sessions();
  const wrong = String((Number(totpCode(secret)) + 500000) % 1000000).padStart(6, "0");
  assert.deepEqual(await completeSecondFactor(id, wrong, meta), { ok: false, error: "invalid" });
  assert.ok(await challenge(id), "a wrong code does not consume the challenge");
  assert.equal(await sessions(), before);
  const done = await completeSecondFactor(id, totpCode(secret), meta);
  assert.ok(done.ok, JSON.stringify(done));
  assert.equal(done.remember, true); assert.equal(done.backupCodes, undefined);
  assert.equal(await challenge(id), null, "consumed");
  const s = await sid(tokenOf(done));
  assert.ok(s);
  assert.deepEqual(await context(s!), { active_role: "tenant", org_id: A, auth_method: "email", owner_id: null, owner_generation: null, revision: 1, revoked: false });
  assert.equal(await projection(s!), null, "an Email MFA session has no LINE projection");
  assert.equal(await count("SELECT count(*)::int n FROM auth_sessions WHERE id=$1 AND expires_at>now()+interval '29 days'", [s]), 1, "remember kept");
  assert.equal(await count("SELECT count(*)::int n FROM audit_log WHERE actor_user_id=$1 AND event_type='sign_in' AND occurred_at>now()-interval '1 minute'", [USERS.tenant2]) >= 1, true);
  assert.deepEqual(await completeSecondFactor(id, totpCode(secret), meta), { ok: false, error: "invalid" }, "one-shot");
});

test("§10 Email MFA: a backup code signs in exactly once; enrolment under a 2FA company enables MFA, returns codes and audits, as before", async () => {
  const { codes } = await mfa(USERS.tenant2);
  const opened = async () => (await signIn("xiaomei.wang@tenant.demo", DEMO_PASSWORD, false, meta) as { challengeId: string }).challengeId;
  const one = await opened();
  assert.ok((await completeSecondFactor(one, codes[0].toLowerCase(), meta)).ok, "backup code (case-insensitive)");
  assert.equal(await count("SELECT count(*)::int n FROM user_mfa WHERE user_id=$1 AND $2=ANY(backup_code_hashes)", [USERS.tenant2, sha(codes[0])]), 0);
  assert.deepEqual(await completeSecondFactor(await opened(), codes[0], meta), { ok: false, error: "invalid" }, "a used backup code is refused");
  // Enrolment: the manager is staff in a company that requires 2FA and has no factor yet.
  await db.query(`UPDATE organizations SET settings=settings||'{"require_2fa":"true"}' WHERE id=$1`, [A]);
  const email = (await db.query("SELECT email FROM auth.users WHERE id=$1", [USERS.manager])).rows[0].email as string;
  const enrol = await signIn(email, DEMO_PASSWORD, false, meta);
  assert.ok(!enrol.ok && "step" in enrol && enrol.step === "enroll" && "secret" in enrol, JSON.stringify(enrol));
  const e = enrol as { challengeId: string; secret: string };
  assert.deepEqual(await challenge(e.challengeId), { purpose: "enroll", method: "email", owner: null, generation: null, flow: null });
  const done = await completeSecondFactor(e.challengeId, totpCode(e.secret), meta);
  assert.ok(done.ok && done.backupCodes?.length === 6, JSON.stringify(done));
  assert.equal(await count("SELECT count(*)::int n FROM user_mfa WHERE user_id=$1 AND enabled AND totp_secret=$2", [USERS.manager, e.secret]), 1);
  assert.equal(await count("SELECT count(*)::int n FROM audit_log WHERE actor_user_id=$1 AND event_type IN ('mfa_enabled','sign_in') AND occurred_at>now()-interval '1 minute'", [USERS.manager]) >= 2, true);
});

test("atomicity: an audit failure rolls back the whole MFA completion (no session; challenge, backup code and enrolment untouched)", async () => {
  const { codes } = await mfa(USERS.tenant2);
  const id = (await signIn("xiaomei.wang@tenant.demo", DEMO_PASSWORD, false, meta) as { challengeId: string }).challengeId;
  const sessions = () => count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]);
  const before = await sessions();
  await failingAudit("sign_in", () => assert.rejects(completeSecondFactor(id, codes[1], meta), (e: unknown) => codeOf(e) === "P0099"));
  assert.equal(await sessions(), before, "no session");
  assert.ok(await challenge(id), "challenge not consumed");
  assert.equal(await count("SELECT count(*)::int n FROM user_mfa WHERE user_id=$1 AND $2=ANY(backup_code_hashes)", [USERS.tenant2, sha(codes[1])]), 1, "backup code not consumed");
  assert.ok((await completeSecondFactor(id, codes[1], meta)).ok, "the same challenge and code work once the audit writes");
  // Enrolment: mfa_enabled audit failure leaves MFA not enabled and no session.
  await db.query(`UPDATE organizations SET settings=settings||'{"require_2fa":"true"}' WHERE id=$1`, [A]);
  const email = (await db.query("SELECT email FROM auth.users WHERE id=$1", [USERS.manager])).rows[0].email as string;
  const e = await signIn(email, DEMO_PASSWORD, false, meta) as { challengeId: string; secret: string };
  const managerSessions = await count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.manager]);
  await failingAudit("mfa_enabled", () => assert.rejects(completeSecondFactor(e.challengeId, totpCode(e.secret), meta)));
  assert.equal(await count("SELECT count(*)::int n FROM user_mfa WHERE user_id=$1", [USERS.manager]), 0, "enrolment rolled back");
  assert.equal(await count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.manager]), managerSessions);
  assert.ok(await challenge(e.challengeId));
});

test("atomicity: two concurrent completions of one challenge yield exactly one session", async () => {
  const { secret } = await mfa(USERS.tenant2);
  const id = (await signIn("xiaomei.wang@tenant.demo", DEMO_PASSWORD, false, meta) as { challengeId: string }).challengeId;
  const before = await count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]);
  const results = await Promise.all([completeSecondFactor(id, totpCode(secret), meta), completeSecondFactor(id, totpCode(secret), meta)]);
  assert.deepEqual(results.map(r => r.ok).sort(), [false, true]);
  assert.equal(await count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]), before + 1);
});

test("§10 generic MFA cannot invent lineage: a challenge with no recorded method (demo, settings enrolment, pre-S-a2.5) signs in with no context", async () => {
  const { secret } = await mfa(USERS.tenant2);
  const id = (await db.query(`INSERT INTO auth_challenges(user_id,purpose,remember,expires_at) VALUES($1,'2fa',false,now()+interval '10 minutes') RETURNING id::text`,
    [USERS.tenant2])).rows[0].id;
  const done = await completeSecondFactor(id, totpCode(secret), meta);
  assert.ok(done.ok);
  assert.equal(await context((await sid(tokenOf(done)))!), null, "never guessed as Email");
});

// ---------------------------------------------------------------- LINE MFA lineage
test("§10 LINE MFA: lineage is immutable and checked when the challenge opens (verified flow, active owner of that principal at that generation)", async () => {
  // Spec-Change: the flow is now stamped with its LINE proof lineage (owner, generation 1). Before the r1 fix the guard
  // ignored the flow's lineage, so an unstamped (NULL-lineage) flow opened a LINE challenge from the current owner alone
  // (S-a2.5 review r1 finding 2; DESIGN-r3 §3/§4 "MFA lineage": the proof's lineage, fail closed when missing).
  const hash = hex(), mine = await owner(USERS.tenant2, hash), flow = await verifiedFlow(hash, A, { owner: mine, generation: 1 });
  const other = hex(), theirs = await owner(USERS.tenant, other);
  const ok = await lineChallenge(USERS.tenant2, flow, mine, 1);
  assert.deepEqual(await challenge(ok), { purpose: "2fa", method: "line", owner: mine, generation: "1", flow });
  const insert = `INSERT INTO auth_challenges(user_id,purpose,expires_at,b041_auth_method,b041_owner_id,b041_owner_generation,b041_flow_id)
    VALUES($1,'2fa',now()+interval '10 minutes',$2,$3,$4,$5)`;
  await rejects(insert, [USERS.tenant2, "line", mine, 2, flow], "P0033", "identity_conflict"); // stale generation
  await rejects(insert, [USERS.tenant, "line", mine, 1, flow], "P0033", "identity_conflict"); // another principal
  await rejects(insert, [USERS.tenant2, "line", theirs, 1, flow], "P0033", "identity_conflict"); // owner of another hash
  await rejects(insert, [USERS.tenant2, "line", mine, 1, await verifiedFlow(other, A, { owner: mine, generation: 1 })], "P0033", "identity_conflict");
  await rejects(insert, [USERS.tenant2, "email", null, null, flow], "42501"); // a non-LINE method names no flow
  const unverified = (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id)
    VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes',$3) RETURNING id`, [hex(), channel, A])).rows[0].id;
  await rejects(insert, [USERS.tenant2, "line", mine, 1, unverified], "P0033", "identity_conflict");
  // The proof lineage comes from the flow, never from the current owner: an unstamped flow, one stamped for another
  // owner, or one stamped Email is refused even though the owner is active at the named generation.
  await rejects(insert, [USERS.tenant2, "line", mine, 1, await verifiedFlow(hash)], "P0033", "identity_conflict");
  await rejects(insert, [USERS.tenant2, "line", mine, 1, await verifiedFlow(hash, A, { owner: theirs, generation: 1 })], "P0033", "identity_conflict");
  const emailFlow = (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id,verified_hash,verified_at,return_path,b041_auth_method)
    VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes',$3,$4,now(),'/t','email') RETURNING id::text`, [hex(), channel, A, hash])).rows[0].id;
  await rejects(insert, [USERS.tenant2, "line", mine, 1, emailFlow], "P0033", "identity_conflict");
  for (const set of ["b041_auth_method='email',b041_owner_id=NULL,b041_owner_generation=NULL,b041_flow_id=NULL", `user_id='${USERS.tenant}'`, "purpose='enroll'"]) {
    await rejects(`UPDATE auth_challenges SET ${set} WHERE id=$1`, [ok], "42501", "B041 challenge lineage immutable");
  }
  await db.query("UPDATE auth_challenges SET expires_at=expires_at WHERE id=$1", [ok]); // non-lineage columns stay writable
  await retire(mine);
  await rejects(insert, [USERS.tenant2, "line", mine, 1, flow], "P0033", "identity_conflict"); // retired owner
});

test("§10 LINE MFA (r1 finding 2): a stale stamped flow cannot open a challenge at the owner's CURRENT generation, and the flow binding is rechecked at completion", async () => {
  const { secret } = await mfa(USERS.tenant2);
  const hash = hex(), ident = await identity(USERS.tenant2, hash), mine = await owner(USERS.tenant2, hash, 2);
  await portalLink(USERS.tenant2, ident);
  const insert = `INSERT INTO auth_challenges(user_id,purpose,expires_at,b041_auth_method,b041_owner_id,b041_owner_generation,b041_flow_id)
    VALUES($1,'2fa',now()+interval '10 minutes','line',$2,$3,$4)`;
  const stale = await verifiedFlow(hash, A, { owner: mine, generation: 1 });
  await rejects(insert, [USERS.tenant2, mine, 2, stale], "P0033", "identity_conflict"); // flow gen 1 <> challenge gen 2 (owner is at 2)
  await rejects(insert, [USERS.tenant2, mine, 1, stale], "P0033", "identity_conflict"); // flow gen 1 = challenge gen 1, owner moved on
  await rejects(insert, [USERS.tenant2, mine, 2, await verifiedFlow(hash)], "P0033", "identity_conflict"); // NULL flow lineage
  // A flow whose stamped lineage changes after the challenge opened no longer proves it: no session, nothing consumed.
  const flow = await verifiedFlow(hash, A, { owner: mine, generation: 2 });
  const id = await lineChallenge(USERS.tenant2, flow, mine, 2);
  await db.query("UPDATE app.b033_line_flows SET b041_auth_method=NULL,b041_owner_id=NULL,b041_owner_generation=NULL WHERE id=$1", [flow]);
  const before = await count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]);
  assert.deepEqual(await completeSecondFactor(id, totpCode(secret), meta), { ok: false, error: "invalid" });
  assert.equal(await count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]), before);
  assert.ok(await challenge(id), "challenge kept");
  await db.query("UPDATE app.b033_line_flows SET b041_auth_method='line',b041_owner_id=$2,b041_owner_generation=1 WHERE id=$1", [flow, mine]);
  assert.deepEqual(await completeSecondFactor(id, totpCode(secret), meta), { ok: false, error: "invalid" }, "flow restamped at another generation");
  await db.query("UPDATE app.b033_line_flows SET b041_owner_generation=2 WHERE id=$1", [flow]);
  assert.ok((await completeSecondFactor(id, totpCode(secret), meta)).ok, "exact flow lineage again: signs in");
});

test("§10 LINE MFA: TOTP completion mints the session with its LINE projection and LINE context at the proof generation (lineage survives MFA)", async () => {
  const { secret } = await mfa(USERS.tenant2);
  // Spec-Change: the fixture now stamps the flow with its proof lineage (generation 4) and gives the identity a live
  // company-A tenant portal link. Before the r1 fix this case passed with an unstamped flow and no portal link at all;
  // both are now required (S-a2.5 review r1 findings 1 and 2; DESIGN-r3 §3/§4 "MFA lineage", §10 MFA/session).
  const hash = hex(), ident = await identity(USERS.tenant2, hash), mine = await owner(USERS.tenant2, hash, 4);
  const flow = await verifiedFlow(hash, A, { owner: mine, generation: 4 });
  await portalLink(USERS.tenant2, ident);
  const id = await lineChallenge(USERS.tenant2, flow, mine, 4);
  const done = await completeSecondFactor(id, totpCode(secret), meta);
  assert.ok(done.ok, JSON.stringify(done));
  const s = (await sid(tokenOf(done)))!;
  assert.deepEqual(await projection(s), { identity_id: ident, flow_id: flow, method: "line", owner: mine, generation: "4" });
  assert.deepEqual(await context(s), { active_role: "tenant", org_id: A, auth_method: "line", owner_id: mine, owner_generation: "4", revision: 1, revoked: false });
  assert.equal(await challenge(id), null);
});

test("§10 retire while a TOTP, backup-code or enrolment challenge waits: no session, nothing consumed", async () => {
  const { secret, codes } = await mfa(USERS.tenant2);
  const sessions = () => count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]);
  for (const kind of ["totp", "backup", "enroll", "unlinked"] as const) {
    // Spec-Change: stamped flow + live portal link (r1 findings 1 and 2), so each refusal is for the stated reason only.
    const hash = hex(), ident = await identity(USERS.tenant2, hash), mine = await owner(USERS.tenant2, hash);
    const flow = await verifiedFlow(hash, A, { owner: mine, generation: 1 });
    await portalLink(USERS.tenant2, ident);
    const enrolSecret = randomBase32();
    const id = await lineChallenge(USERS.tenant2, flow, mine, 1, kind === "enroll" ? "enroll" : "2fa", kind === "enroll" ? enrolSecret : null);
    if (kind === "unlinked") await db.query("UPDATE app.b033_line_identities SET status='revoked',unlinked_at=now() WHERE id=$1", [ident]);
    else await retire(mine);
    const before = await sessions();
    const code = kind === "backup" ? codes[2] : kind === "enroll" ? totpCode(enrolSecret) : totpCode(secret);
    assert.deepEqual(await completeSecondFactor(id, code, meta), { ok: false, error: "invalid" }, kind);
    assert.equal(await sessions(), before, `${kind}: no session`);
    assert.ok(await challenge(id), `${kind}: challenge kept`);
    assert.equal(await count("SELECT count(*)::int n FROM user_mfa WHERE user_id=$1 AND totp_secret=$2 AND $3=ANY(backup_code_hashes)", [USERS.tenant2, secret, sha(codes[2])]), 1,
      `${kind}: factor and backup code untouched`);
  }
});

test("§10 LINE MFA (r1 finding 1): portal unlink before completion refuses the session; completion first, then unlink, both succeed", async () => {
  const { secret } = await mfa(USERS.tenant2);
  const sessions = () => count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]);
  const opened = async () => {
    const hash = hex(), ident = await identity(USERS.tenant2, hash), mine = await owner(USERS.tenant2, hash, 3);
    const link = await portalLink(USERS.tenant2, ident);
    return { link, id: await lineChallenge(USERS.tenant2, await verifiedFlow(hash, A, { owner: mine, generation: 3 }), mine, 3) };
  };
  // Staff unlink through the real gateway (identity FOR UPDATE -> link UPDATE); identity, owner and grant stay valid.
  const staff = await createSession(USERS.manager, false, meta, { hint: { role: "staff", orgId: A } });
  // Unlink first: completion with a valid TOTP mints nothing and consumes nothing.
  const first = await opened();
  assert.deepEqual(await unlinkLine(first.link, staff, "staff_request"), { status: "unlinked" });
  let before = await sessions();
  assert.deepEqual(await completeSecondFactor(first.id, totpCode(secret), meta), { ok: false, error: "invalid" });
  assert.equal(await sessions(), before, "no session after the portal link was removed");
  assert.ok(await challenge(first.id), "challenge kept");
  // Unlink commits while the completion waits on the identity row: the completion re-reads the link and refuses.
  const race = await opened();
  const other = new Client({ connectionString: clone!.url });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query("SELECT id FROM app.b033_line_identities WHERE id=(SELECT login_identity_id FROM line_account_links WHERE id=$1) FOR UPDATE", [race.link]);
    await other.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE id=$1", [race.link]);
    before = await sessions();
    const pending = completeSecondFactor(race.id, totpCode(secret), meta);
    const deadline = Date.now() + 2000;
    while (!(await count(`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE '%b033_line_identities%FOR SHARE%'`))) {
      assert.ok(Date.now() < deadline, "the completion waits on the unlinking transaction");
      await new Promise(r => setTimeout(r, 20));
    }
    await other.query("COMMIT");
    assert.deepEqual(await pending, { ok: false, error: "invalid" });
    assert.equal(await sessions(), before, "no session");
    assert.ok(await challenge(race.id), "challenge kept");
  } finally { await other.query("ROLLBACK").catch(() => {}); await other.end(); }
  // Completion first: the session is minted with its LINE context, then the unlink goes ahead normally.
  const last = await opened();
  const done = await completeSecondFactor(last.id, totpCode(secret), meta);
  assert.ok(done.ok, JSON.stringify(done));
  assert.equal((await context((await sid(tokenOf(done)))!))?.auth_method, "line");
  assert.deepEqual(await unlinkLine(last.link, staff, "staff_request"), { status: "unlinked" });
  assert.equal(await count("SELECT count(*)::int n FROM line_account_links WHERE id=$1 AND status='unlinked'", [last.link]), 1);
});

// ---------------------------------------------------------------- LINE session lineage
test("§10 same-user Email cookie is never reused as an untracked LINE login: rotated with the same expiry and step-up; the Email session ends", async () => {
  const line = await linkedLine();
  const email = await createSession(USERS.tenant, true, meta, { hint: { role: "tenant", orgId: A } });
  const emailId = (await sid(email))!;
  assert.equal((await context(emailId))?.auth_method, "email");
  await db.query(`INSERT INTO app.b033_line_stepups(session_id,authenticated_at,mfa_verified,credential_hash) VALUES($1,clock_timestamp(),false,$2)`, [emailId, hex()]);
  const audits = () => count("SELECT count(*)::int n FROM audit_log WHERE actor_user_id=$1 AND event_type='line_sign_in'", [USERS.tenant]);
  const before = await audits();
  const token = tokenOf(await line.login(email));
  assert.notEqual(token, email, "a new LINE session, not the Email one");
  const lineId = (await sid(token))!;
  assert.deepEqual(await projection(lineId).then(p => p && [p.identity_id, p.method, p.owner]), [line.identity, null, null]);
  assert.equal(await context(lineId), null, "no owner (adoption OFF): no LINE context, never an Email one");
  const rows = (await db.query(`SELECT id::text,revoked_at IS NOT NULL AS revoked,expires_at FROM auth_sessions WHERE id=ANY($1::uuid[])`, [[emailId, lineId]])).rows;
  const byId = Object.fromEntries(rows.map(r => [r.id, r]));
  assert.equal(byId[emailId].revoked, true, "superseded Email session ends");
  assert.equal(byId[lineId].revoked, false);
  assert.equal(byId[lineId].expires_at.getTime(), byId[emailId].expires_at.getTime(), "sign-in lifetime unchanged");
  assert.equal((await context(emailId))?.revoked, true, "superseded Email context revoked");
  assert.equal(await count("SELECT count(*)::int n FROM app.b033_line_stepups WHERE session_id=$1", [lineId]), 1, "recent step-up evidence carried over");
  assert.equal(await count("SELECT count(*)::int n FROM app.b033_line_sessions WHERE session_id=$1", [emailId]), 0, "the Email session never got a LINE projection");
  assert.equal(await audits(), before + 1);
  // Parity: a LINE session (legacy lineage, no owner) is still reused by the next LINE sign-in in this browser.
  assert.equal(tokenOf(await line.login(token)), token, "same-user LINE session reused, never a second one");
});

test("missing LINE lineage fails closed for NEW rows: an owned identity signs in only with the proof's active-owner lineage", async () => {
  const line = await linkedLine();
  const mine = await owner(USERS.tenant, line.hash, 2);
  const sessions = () => count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant]);
  let before = await sessions();
  await assert.rejects(line.login(), (e: unknown) => (e as { status?: number; code?: string }).status === 409 && (e as { code?: string }).code === "identity_conflict");
  assert.equal(await sessions(), before, "no session without lineage");
  await assert.rejects(line.login(undefined, { owner: mine, generation: 1 }), (e: unknown) => (e as { status?: number }).status === 409, "stale generation");
  const token = tokenOf(await line.login(undefined, { owner: mine, generation: 2 }));
  const s = (await sid(token))!;
  assert.deepEqual(await projection(s).then(p => p && [p.method, p.owner, p.generation]), ["line", mine, "2"]);
  assert.deepEqual(await context(s).then(c => c && [c.active_role, c.org_id, c.auth_method, c.owner_id, c.owner_generation]), ["tenant", A, "line", mine, "2"]);
  // Reuse requires the same active lineage: after retirement the session is not reused and no new one is minted.
  assert.equal(tokenOf(await line.login(token, { owner: mine, generation: 2 })), token, "same lineage: reused");
  await retire(mine);
  before = await sessions();
  await assert.rejects(line.login(token, { owner: mine, generation: 2 }), (e: unknown) => (e as { status?: number }).status === 409);
  assert.equal(await sessions(), before);
  assert.equal(await count("SELECT count(*)::int n FROM auth_sessions WHERE id=$1 AND revoked_at IS NULL", [s]), 1, "rolled back: nothing revoked");
});

test("§10 switch rotation preserves method generation: a LINE session with another persona/company context rotates into a new LINE context", async () => {
  const line = await linkedLine();
  const mine = await owner(USERS.tenant, line.hash, 7);
  const token = tokenOf(await line.login(undefined, { owner: mine, generation: 7 }));
  const old = (await sid(token))!;
  // The LINE switch's next flow names company B (USERS.tenant is also a tenant there), with the same proof lineage.
  const flow = await verifiedFlow(line.hash, B, { owner: mine, generation: 7 });
  const f = (await db.query("SELECT * FROM app.b033_line_flows WHERE id=$1", [flow])).rows[0] as LineFlow;
  const rotated = await lineTransaction(async c => {
    await c.query("SELECT app.lock_line_owner('line',$1)", [line.hash]);
    return lineSessionOn(c, f, USERS.tenant, line.identity, meta, token);
  });
  assert.notEqual(rotated, token);
  const s = (await sid(rotated))!;
  assert.deepEqual(await context(s).then(c => c && [c.active_role, c.org_id, c.auth_method, c.owner_id, c.owner_generation]), ["tenant", B, "line", mine, "7"]);
  assert.deepEqual(await projection(s).then(p => p && [p.flow_id, p.method, p.owner, p.generation]), [flow, "line", mine, "7"]);
  assert.equal((await context(old))?.revoked, true);
  assert.equal(await count("SELECT count(*)::int n FROM auth_sessions WHERE id=$1 AND revoked_at IS NOT NULL", [old]), 1);
});

test("DB guards (defense in depth): no LINE projection on an Email-context session, of another principal, with a non-LINE method or a foreign owner; no LINE context without its projection", async () => {
  const hash = hex(), ident = await identity(USERS.tenant2, hash);
  const session = async (user: string = USERS.tenant2) => (await db.query(`INSERT INTO auth_sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour') RETURNING id::text`,
    [user, randomUUID()])).rows[0].id as string;
  const insert = `INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id,b041_auth_method,b041_owner_id,b041_owner_generation) VALUES($1,$2,$3,$4,$5,$6)`;
  // Legacy shape (no owner row): unchanged.
  const legacy = await session();
  await db.query(insert, [legacy, ident, await verifiedFlow(hash), null, null, null]);
  const withEmail = await session();
  await db.query(`INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,auth_method) VALUES($1,$2,'tenant',$3,'live','email')`, [withEmail, USERS.tenant2, A]);
  await rejects(insert, [withEmail, ident, await verifiedFlow(hash), null, null, null], "P0033", "identity_conflict");
  await rejects(insert, [await session(USERS.tenant), ident, await verifiedFlow(hash), null, null, null], "P0033", "identity_conflict");
  await rejects(insert, [await session(), ident, await verifiedFlow(hash), "email", null, null], "P0033", "identity_conflict");
  const foreign = await owner(USERS.tenant2, hex());
  await rejects(insert, [await session(), ident, await verifiedFlow(hash), "line", foreign, 1], "P0033", "identity_conflict");
  // Owner row: missing or stale lineage fails closed; exact lineage passes; a retarget is re-checked.
  const mine = await owner(USERS.tenant2, hash, 3);
  await rejects(insert, [await session(), ident, await verifiedFlow(hash), null, null, null], "P0033", "identity_conflict");
  await rejects(insert, [await session(), ident, await verifiedFlow(hash), "line", mine, 2], "P0033", "identity_conflict");
  const good = await session();
  await db.query(insert, [good, ident, await verifiedFlow(hash), "line", mine, 3]);
  await rejects("UPDATE app.b033_line_sessions SET b041_auth_method=NULL,b041_owner_id=NULL,b041_owner_generation=NULL WHERE session_id=$1", [good], "P0033", "identity_conflict");
  await db.query("UPDATE app.b033_line_sessions SET flow_id=$2 WHERE session_id=$1", [legacy, await verifiedFlow(hash)]); // flow-only refresh
  // Context guard: a LINE context needs its projection at the same lineage; an Email context never sits on one.
  const ctx = `INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,auth_method,owner_id,owner_generation) VALUES($1,$2,'tenant',$3,'live',$4,$5,$6)`;
  await rejects(ctx, [await session(), USERS.tenant2, A, "line", mine, 3], "P0033", "identity_conflict");
  await rejects(ctx, [good, USERS.tenant2, A, "email", null, null], "P0033", "identity_conflict");
  await db.query(ctx, [good, USERS.tenant2, A, "line", mine, 3]);
});
