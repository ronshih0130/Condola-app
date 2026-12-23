import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { SESSION_COOKIE, createSession, createSessionOn, setMemberActive, signIn } from "./auth";
import { createAccountContextHandlers } from "./b041-account-context";
import { svcOn, tx, withClient } from "./db";
import { DEMO_PASSWORD } from "./demo-password";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { readSessionOn, sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// PLT-34; B-041 S-a2.4 "protected session context, write path in shadow mode"; DESIGN-r3 §5 (authority:
// persisted session claim + transaction-local GUC projection; read-only accessors; switcher endpoints;
// audit contract), §6 (OFF behaviour), §10 (read-only context M4, OFF parity, RLS parity). No outbound.
// Disposable clone and cookie mock as in b041-sa2-member-status; S-a1 fixtures are written as the owner.
// Scope amendment (Ron, Codex review r1 BLOCKING #2 on 50233a48, verbatim 「Accept it (Recommended)」): minted staff
// contexts let the merged S-a2.1 status trigger end that company's staff-context sessions on a DIRECT-SQL suspension
// (MGT-154-AC5, DESIGN-r3 §8.2). App suspension paths already revoke every session of the person, so app users see no
// difference. The "scope amendment" tests below pin both halves.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let cookie = "";
const A = ORG_ID, B = ORG2_ID;
const meta = { ua: "b041-sa2-4", ip: "127.0.0.1" };
const URL_BASE = "http://localhost";
let memberA = "", memberB = "", adminA = "", channel = "";
mock.method(nextHeaders, "cookies", async () => ({ get(name: string) {
  if (name === SESSION_COOKIE) return cookie ? { value: cookie } : undefined;
  if (name === "condola_env") return { value: "live" };
  return undefined;
} }));
mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m" }));
const hex = () => randomBytes(32).toString("hex");

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  memberA = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, USERS.manager])).rows[0].id;
  adminA = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, USERS.admin])).rows[0].id;
  // The manager is also staff in a second company (a cross-org dual-grant principal).
  memberB = (await db.query(`INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')
    ON CONFLICT(org_id,user_id) DO UPDATE SET status='active' RETURNING id`, [B, USERS.manager])).rows[0].id;
});
test.after(async () => { await db?.end(); await clone?.cleanup(); mock.restoreAll(); });
test.beforeEach(async () => {
  cookie = "";
  // B-041 S-a2.5 fixtures give LINE projections an owner lineage (owner FK RESTRICT): clear them first.
  await db.query("DELETE FROM app.session_contexts; DELETE FROM app.account_context_preferences; DELETE FROM app.b033_line_sessions WHERE b041_owner_id IS NOT NULL; DELETE FROM app.line_identity_owners");
  await db.query("UPDATE org_members SET status='active' WHERE id=ANY($1::uuid[])", [[memberA, memberB, adminA]]);
  await db.query("UPDATE contacts SET archived_at=NULL WHERE user_id=$1", [USERS.tenant]);
  await db.query("UPDATE organizations SET settings=settings - 'require_2fa' WHERE id=ANY($1::uuid[])", [[A, B]]);
  await flag({ enabled: false, allowed_org_ids: [] });
});

async function flag(value: unknown) {
  await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='multi_login_context'", [JSON.stringify(value)]);
}
async function authSession(userId: string, hours = 24) {
  const id = randomUUID(), token = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+make_interval(hours=>$4))", [id, userId, sessionTokenHash(token), hours]);
  return { id, token };
}
async function context(sessionId: string, userId: string, role: string, org: string, member: string | null = null) {
  return (await db.query(`INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,member_id,auth_method)
    VALUES($1,$2,$3,$4,'live',$5,'email') RETURNING revision::int`, [sessionId, userId, role, org, member])).rows[0].revision as number;
}
async function contextRow(sessionId: string) {
  return (await db.query(`SELECT active_role,org_id::text,environment,member_id::text,unit_id,lease_id,auth_method,owner_id,owner_generation,
    revision::int,revoked_at IS NOT NULL AS revoked FROM app.session_contexts WHERE session_id=$1`, [sessionId])).rows[0] ?? null;
}
const count = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].n as number;
/** The accessor's row under owner-set GUCs on a READ ONLY transaction (SECURITY DEFINER: same body as for authenticated). */
async function accessor(gucs: Record<string, string | null>) {
  await db.query("BEGIN READ ONLY");
  try {
    for (const [name, value] of Object.entries(gucs)) if (value !== null) await db.query("SELECT set_config($1,$2,true)", [name, value]);
    return (await db.query("SELECT session_id::text,user_id::text,active_role,org_id::text,environment,member_id::text,revision::int,auth_method FROM app.b041_session_context()")).rows;
  } finally { await db.query("ROLLBACK"); }
}

test("B-041 S-a2.4 catalog: three pinned read-only definer accessors, exact EXECUTE grants, no PUBLIC/anon EXECUTE", async () => {
  const rows = (await db.query(`SELECT p.proname,p.prosecdef,p.provolatile,p.proconfig,p.prosrc,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE x.grantee=0 AND x.privilege_type='EXECUTE') public_exec,
      has_function_privilege('anon',p.oid,'EXECUTE') anon_exec,has_function_privilege('authenticated',p.oid,'EXECUTE') auth_exec,
      has_function_privilege('service_role',p.oid,'EXECUTE') service_exec
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='app' AND p.proname IN ('b041_account_grants','b041_bearer_projection','b041_session_context') ORDER BY p.proname`)).rows;
  assert.deepEqual(rows.map(r => [r.proname, r.prosecdef, r.provolatile, r.public_exec, r.anon_exec, r.auth_exec, r.service_exec]), [
    ["b041_account_grants", true, "s", false, false, false, true],
    ["b041_bearer_projection", true, "s", false, false, true, true],
    ["b041_session_context", true, "s", false, false, true, true]]);
  for (const r of rows) {
    assert.deepEqual(r.proconfig, ["search_path=pg_catalog, pg_temp"], r.proname);
    const body = String(r.prosrc).replace(/--[^\n]*/g, " ");
    // SELECT only: no DML, row lock, sequence, advisory lock, config write or dynamic SQL.
    assert.doesNotMatch(body, /\b(INSERT|UPDATE|DELETE|TRUNCATE|MERGE|EXECUTE|PERFORM)\b|FOR\s+(UPDATE|SHARE|NO\s+KEY|KEY)|nextval|pg_advisory|set_config/i, r.proname);
  }
});

test("shadow parity (structural): nothing but the new accessor reads app.session_id/app.context_revision or calls the accessors", async () => {
  const readers = (await db.query(`SELECT n.nspname||'.'||p.proname AS f FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema')
      AND (p.prosrc ~ 'app\\.session_id|app\\.context_revision|app\\.active_role''' OR p.prosrc ~ 'b041_session_context\\(|b041_account_grants\\(')
    ORDER BY 1`)).rows.map(r => r.f);
  assert.deepEqual(readers, ["app.b041_session_context"], "only the accessor itself; it calls b041_account_grants");
  for (const [what, sql] of [["policies", "SELECT coalesce(qual,'')||coalesce(with_check,'') t FROM pg_policies"],
    ["views", "SELECT definition t FROM pg_views WHERE schemaname NOT IN ('pg_catalog','information_schema')"],
    ["defaults", "SELECT pg_get_expr(adbin,adrelid) t FROM pg_attrdef"]] as const) {
    const hits = (await db.query(sql)).rows.filter(r => /session_id'|context_revision|b041_session_context|b041_account_grants/.test(r.t ?? ""));
    assert.deepEqual(hits, [], what);
  }
  // TS: the projection and the accessor names appear only in the S-a2.4 modules (and nowhere in an authorization helper).
  const root = new URL("../..", import.meta.url).pathname;
  const files = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
  const users = files("src").filter(p => !/\.test\.tsx?$/.test(p) && /app\.session_id|app\.context_revision|b041_session_context|b041_account_grants/.test(readFileSync(join(root, p), "utf8"))).sort();
  assert.deepEqual(users, ["src/server/b041-account-context.ts", "src/server/b041-session-context.ts", "src/server/db.ts"]);
});

test("§10 read-only context (M4): the accessor resolves under BEGIN READ ONLY with no xid, row lock or write", async () => {
  const s = await authSession(USERS.manager);
  const revision = await context(s.id, USERS.manager, "staff", A, memberA);
  const before = await count("SELECT (SELECT count(*) FROM app.session_contexts)+(SELECT count(*) FROM auth_sessions)+(SELECT count(*) FROM audit_log) AS n");
  for (const level of ["", " ISOLATION LEVEL REPEATABLE READ"]) {
    await db.query(`BEGIN${level} READ ONLY`);
    try {
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.session_id',$2,true),set_config('app.context_revision',$3,true)", [USERS.manager, s.id, String(revision)]);
      const rows = (await db.query("SELECT active_role,org_id::text,member_id::text,revision::int,auth_method FROM app.b041_session_context()")).rows;
      assert.deepEqual(rows, [{ active_role: "staff", org_id: A, member_id: memberA, revision, auth_method: "email" }]);
      assert.equal((await db.query("SELECT pg_current_xact_id_if_assigned() IS NULL AS none")).rows[0].none, true, "no xid allocated");
      const modes = (await db.query("SELECT DISTINCT mode FROM pg_locks WHERE pid=pg_backend_pid() AND locktype IN ('relation','tuple','transactionid') ORDER BY 1")).rows.map(r => r.mode);
      assert.deepEqual(modes, ["AccessShareLock"], "no row or write lock");
    } finally { await db.query("ROLLBACK"); }
  }
  assert.equal(await count("SELECT (SELECT count(*) FROM app.session_contexts)+(SELECT count(*) FROM auth_sessions)+(SELECT count(*) FROM audit_log) AS n"), before);
  assert.equal(await count("SELECT count(*)::int n FROM auth_sessions WHERE id=$1 AND last_active_at IS DISTINCT FROM created_at", [s.id]), 0, "no session touch");
});

test("§10 read-only context: missing, malformed, stale, foreign, revoked, expired, unconsented, ungranted or mismatched context denies", async () => {
  const s = await authSession(USERS.manager);
  const rev = String(await context(s.id, USERS.manager, "staff", A, memberA));
  const ok = { "request.jwt.claim.sub": USERS.manager, "app.session_id": s.id, "app.context_revision": rev };
  assert.equal((await accessor(ok)).length, 1);
  assert.equal((await accessor({ ...ok, "app.active_org_id": A, "app.env": "live", "app.active_role": "staff" })).length, 1, "agreeing projections");
  const denied: [string, Record<string, string | null>][] = [
    ["no session GUC", { ...ok, "app.session_id": null }],
    ["empty session GUC", { ...ok, "app.session_id": "" }],
    ["malformed session", { ...ok, "app.session_id": "not-a-uuid" }],
    ["no revision", { ...ok, "app.context_revision": null }],
    ["malformed revision", { ...ok, "app.context_revision": "1; DROP" }],
    ["stale revision", { ...ok, "app.context_revision": String(Number(rev) + 1) }],
    ["no principal", { ...ok, "request.jwt.claim.sub": null }],
    ["other principal", { ...ok, "request.jwt.claim.sub": USERS.admin }],
    ["unknown session", { ...ok, "app.session_id": randomUUID() }],
    ["org projection mismatch", { ...ok, "app.active_org_id": B }],
    ["env projection mismatch", { ...ok, "app.env": "sandbox" }],
    ["role projection mismatch", { ...ok, "app.active_role": "tenant" }],
  ];
  for (const [label, gucs] of denied) assert.deepEqual(await accessor(gucs), [], label);
  // Grant gone: pausing is not needed; an unarchived tenant grant disappears with its contact.
  const t = await authSession(USERS.tenant2);
  const trev = String(await context(t.id, USERS.tenant2, "tenant", A));
  const tok = { "request.jwt.claim.sub": USERS.tenant2, "app.session_id": t.id, "app.context_revision": trev };
  assert.equal((await accessor(tok)).length, 1);
  await db.query("UPDATE contacts SET archived_at=now() WHERE user_id=$1 AND org_id=$2", [USERS.tenant2, A]);
  try { assert.deepEqual(await accessor(tok), [], "grant no longer valid"); }
  finally { await db.query("UPDATE contacts SET archived_at=NULL WHERE user_id=$1 AND org_id=$2", [USERS.tenant2, A]); }
  // Consent no longer current.
  await db.query("BEGIN");
  try {
    await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'2026-01-01','2026-01-01','reconsent')", [USERS.manager]);
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.session_id',$2,true),set_config('app.context_revision',$3,true)", [USERS.manager, s.id, rev]);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b041_session_context()")).rows[0].n, 0, "stale consent");
  } finally { await db.query("ROLLBACK"); }
  // Session expired / revoked, then context revoked.
  await db.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE id=$1", [s.id]);
  assert.deepEqual(await accessor(ok), [], "expired session");
  await db.query("UPDATE auth_sessions SET expires_at=now()+interval '1 day', revoked_at=now() WHERE id=$1", [s.id]);
  assert.deepEqual(await accessor(ok), [], "revoked session");
  const s2 = await authSession(USERS.manager);
  const rev2 = await context(s2.id, USERS.manager, "staff", A, memberA);
  await db.query("UPDATE app.session_contexts SET revoked_at=now(),revision=revision+1 WHERE session_id=$1", [s2.id]);
  for (const r of [rev2, rev2 + 1]) assert.deepEqual(await accessor({ ...ok, "app.session_id": s2.id, "app.context_revision": String(r) }), [], `revoked context r${r}`);
});

test("§10 read-only context: a LINE context needs its active owner at that generation; a unit/lease selection is not validated yet (denied)", async () => {
  const hash = hex();
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id`,
    [channel, hash, USERS.tenant2])).rows[0].id;
  const owner = (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id)
    VALUES('line',$1,'v1',$2,$2) RETURNING id`, [hash, USERS.tenant2])).rows[0].id;
  const s = await authSession(USERS.tenant2);
  // Spec-Change: DESIGN-r3 §4/§10 B-041 S-a2.5: a LINE context needs its session's LINE projection at the same owner
  // lineage (app.b041_session_context_guard), so the fixture writes that projection first.
  const flowId = (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at)
    VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes') RETURNING id`, [hex(), channel])).rows[0].id;
  await db.query(`INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id,b041_auth_method,b041_owner_id,b041_owner_generation)
    VALUES($1,$2,$3,'line',$4,1)`, [s.id, identity, flowId, owner]);
  const rev = (await db.query(`INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,auth_method,owner_id,owner_generation)
    VALUES($1,$2,'tenant',$3,'live','line',$4,1) RETURNING revision::text`, [s.id, USERS.tenant2, A, owner])).rows[0].revision;
  const gucs = { "request.jwt.claim.sub": USERS.tenant2, "app.session_id": s.id, "app.context_revision": rev };
  assert.equal((await accessor(gucs))[0]?.auth_method, "line");
  await db.query("UPDATE app.line_identity_owners SET generation=2 WHERE id=$1", [owner]);
  assert.deepEqual(await accessor(gucs), [], "generation moved on");
  await db.query("UPDATE app.line_identity_owners SET generation=1,state='retired',retired_at=now() WHERE id=$1", [owner]);
  assert.deepEqual(await accessor(gucs), [], "owner retired");
  const lease = (await db.query("SELECT l.id,l.unit_id FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id JOIN contacts c ON c.id=lp.contact_id WHERE c.user_id=$1 AND l.org_id=$2 LIMIT 1", [USERS.tenant2, A])).rows[0];
  const s2 = await authSession(USERS.tenant2);
  const rev2 = (await db.query(`INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,unit_id,lease_id,auth_method)
    VALUES($1,$2,'tenant',$3,'live',$4,$5,'email') RETURNING revision::text`, [s2.id, USERS.tenant2, A, lease.unit_id, lease.id])).rows[0].revision;
  assert.deepEqual(await accessor({ "request.jwt.claim.sub": USERS.tenant2, "app.session_id": s2.id, "app.context_revision": rev2 }), []);
});

test("mint: Email sign-in writes the only valid grant's context in the session transaction; several grants and no hint write none", async () => {
  const one = await signIn("xiaomei.wang@tenant.demo", DEMO_PASSWORD, false, meta);
  assert.ok(one.ok && "token" in one);
  const s1 = (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash((one as { token: string }).token)])).rows[0].id;
  assert.deepEqual(await contextRow(s1), { active_role: "tenant", org_id: A, environment: "live", member_id: null, unit_id: null, lease_id: null,
    auth_method: "email", owner_id: null, owner_generation: null, revision: 1, revoked: false });
  // USERS.tenant is a tenant in two companies: ambiguous, so no context (never a staff-first or first-row guess).
  const two = await signIn("yawen.zhang@tenant.demo", DEMO_PASSWORD, false, meta);
  assert.ok(two.ok && "token" in two);
  const s2 = (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash((two as { token: string }).token)])).rows[0].id;
  assert.equal(await contextRow(s2), null);
  // Staff: the manager holds A and B; a hint (an accepted invitation) picks one; a non-grant hint picks none.
  for (const [hint, expected] of [[{ role: "staff", orgId: B }, { org_id: B, member_id: memberB }], [{ role: "tenant", orgId: A }, null], [undefined, null]] as const) {
    const token = await createSession(USERS.manager, true, meta, hint ? { hint } : {});
    const sid = (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash(token)])).rows[0].id;
    const row = await contextRow(sid);
    assert.deepEqual(row && { org_id: row.org_id, member_id: row.member_id }, expected, JSON.stringify(hint));
    if (row) assert.deepEqual([row.active_role, row.unit_id, row.lease_id], ["staff", null, null], "staff carries no unit or lease");
  }
});

test("mint: session and context are atomic; a failing context write rolls the session back", async () => {
  const sessions = () => count("SELECT count(*)::int n FROM auth_sessions WHERE user_id=$1", [USERS.tenant2]);
  const before = await sessions();
  // A disposable-clone-only failing trigger (dropped below), so the context INSERT fails after the session INSERT.
  await db.query(`CREATE FUNCTION app.sa24_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'sa24 forced' USING ERRCODE='P0099'; END $$`);
  await db.query("CREATE TRIGGER sa24_test_fail BEFORE INSERT ON app.session_contexts FOR EACH ROW EXECUTE FUNCTION app.sa24_test_fail()");
  try {
    await assert.rejects(createSession(USERS.tenant2, false, meta), (e: unknown) => (e as { code?: string }).code === "P0099");
    assert.equal(await sessions(), before, "no orphan session");
    // Inside a caller's transaction (invite/LINE): the caller's rollback takes both.
    await assert.rejects(withClient(async c => {
      await c.query("BEGIN");
      try { await createSessionOn(c, USERS.tenant2, false, meta); await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK"); throw e; }
    }));
    assert.equal(await sessions(), before);
  } finally { await db.query("DROP TRIGGER sa24_test_fail ON app.session_contexts; DROP FUNCTION app.sa24_test_fail()"); }
  await createSession(USERS.tenant2, false, meta);
  assert.equal(await sessions(), before + 1);
  assert.equal(await count("SELECT count(*)::int n FROM app.session_contexts WHERE user_id=$1", [USERS.tenant2]), 1);
});

// Spec-Change: person-lock.ts. The person's own row is the first lock of every sign-in and every ending; the member row
// comes after it. The suspension's trigger holds the person, so the mint queues there (before: on the member row).
test("mint lock order: a staff mint waits on the person's row (before the member row), so a concurrent suspension cannot deadlock it", async () => {
  // The suspension's own UPDATE takes the principal in its trigger (S-a2.1), so the mint queues behind it and holds
  // nothing meanwhile; afterwards the suspended grant yields no context and the sign-in itself still succeeds.
  const suspender = new Client({ connectionString: clone!.url });
  await suspender.connect();
  try {
    await suspender.query("BEGIN");
    await suspender.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberB]);
    let settled = false;
    const minting = createSession(USERS.manager, false, { ...meta, ua: "b041-sa2-4-race" }, { hint: { role: "staff", orgId: B } }).finally(() => { settled = true; });
    let waiting: string | undefined;
    for (let i = 0; i < 300 && !settled && !waiting; i++) {
      waiting = (await db.query("SELECT query FROM pg_stat_activity WHERE wait_event_type='Lock' AND pid<>pg_backend_pid() AND pid<>$1",
        [(suspender as Client & { processID: number }).processID])).rows[0]?.query;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(settled, false, "the mint waits for the suspension");
    assert.match(waiting ?? "", /FROM auth\.users WHERE id = \$1::uuid FOR NO KEY UPDATE$/, "queued on the person's row before any session INSERT");
    await suspender.query("COMMIT");
    const token = await minting;
    const sid = (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash(token)])).rows[0].id;
    assert.equal(await contextRow(sid), null, "suspended grant: no context; the session is still minted");
  } finally { await suspender.query("ROLLBACK").catch(() => {}); await suspender.end(); }
});

test("mint: a LINE session gets a context only with the proof's active owner lineage (none while adoption is OFF)", async () => {
  const hash = hex();
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id`,
    [channel, hash, USERS.tenant2])).rows[0].id as string;
  const flow = async () => (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at)
    VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes') RETURNING id`, [hex(), channel])).rows[0].id as string;
  const mint = (lineage: { ownerId?: string; ownerGeneration?: string } = {}) => withClient(async c => {
    await c.query("BEGIN");
    try {
      const token = await createSessionOn(c, USERS.tenant2, false, meta, { lineage: { method: "line", identityId: identity, flowId: await flow(), ...lineage }, hint: { role: "tenant", orgId: A } });
      await c.query("COMMIT");
      return (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash(token)])).rows[0].id as string;
    } catch (e) { await c.query("ROLLBACK"); throw e; }
  });
  assert.equal(await contextRow(await mint()), null, "no owner: no LINE context, session still minted");
  const owner = (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id,generation)
    VALUES('line',$1,'v1',$2,$2,3) RETURNING id`, [hash, USERS.tenant2])).rows[0].id;
  // Spec-Change: DESIGN-r3 §3/§4/§10 B-041 S-a2.5: the context's owner lineage comes from the proof (the verified flow),
  // never from a lookup of the identity's current owner at mint time; an owner row without proof lineage fails closed.
  await assert.rejects(mint(), (e: unknown) => (e as { code?: string; message?: string }).code === "P0033");
  const row = await contextRow(await mint({ ownerId: owner, ownerGeneration: "3" }));
  assert.deepEqual([row?.auth_method, row?.owner_id, row?.owner_generation, row?.active_role, row?.org_id], ["line", owner, "3", "tenant", A]);
});

test("GUC projection: tx() and human svc set app.session_id/app.context_revision transaction-locally for the bearer's own session only", async () => {
  const s = await authSession(USERS.manager);
  const rev = await context(s.id, USERS.manager, "staff", A, memberA);
  const read = (c: { query: Client["query"] }) => c.query("SELECT current_setting('app.session_id',true) sid,current_setting('app.context_revision',true) rev").then(r => r.rows[0]);
  cookie = s.token;
  assert.deepEqual(await tx(USERS.manager, read, { orgId: A, environment: "live" }), { sid: s.id, rev: String(rev) });
  assert.deepEqual(await tx(USERS.manager, read, { orgId: A, environment: "live" }, { readOnly: true }), { sid: s.id, rev: String(rev) });
  // End to end as authenticated: the accessor resolves the projected context inside tx().
  assert.deepEqual(await tx(USERS.manager, c => c.query("SELECT active_role,org_id::text FROM app.b041_session_context()").then(r => r.rows), { orgId: A, environment: "live" }, { readOnly: true }),
    [{ active_role: "staff", org_id: A }]);
  // Another principal's transaction never inherits this bearer; system svc (no user) sets nothing.
  assert.deepEqual(await tx(USERS.admin, read, { orgId: A, environment: "live" }), { sid: "", rev: "" });
  assert.deepEqual(await withClient(c => svcOn(c, null, read)), { sid: null, rev: null });
  cookie = "";
  assert.deepEqual(await tx(USERS.manager, read, { orgId: A, environment: "live" }), { sid: null, rev: null });
  // Session without a context: the session id is projected, the revision stays empty.
  const bare = await authSession(USERS.manager); cookie = bare.token;
  assert.deepEqual(await tx(USERS.manager, read, { orgId: A, environment: "live" }), { sid: bare.id, rev: "" });
  // Pooled connection: neither COMMIT nor ROLLBACK leaves the setting for the next transaction on that client.
  cookie = s.token;
  await withClient(async c => {
    assert.deepEqual(await svcOn(c, USERS.manager, read), { sid: s.id, rev: String(rev) });
    assert.deepEqual(await read(c), { sid: "", rev: "" }, "after COMMIT");
    await assert.rejects(svcOn(c, USERS.manager, async inner => { assert.equal((await read(inner)).sid, s.id); throw new Error("abort"); }));
    assert.deepEqual(await read(c), { sid: "", rev: "" }, "after ROLLBACK");
    await c.query("BEGIN");
    assert.deepEqual(await read(c), { sid: "", rev: "" }, "next transaction on the same connection");
    await c.query("ROLLBACK");
  });
  // Revoked bearer: nothing projected.
  await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [s.id]);
  assert.deepEqual(await tx(USERS.manager, read, { orgId: A, environment: "live" }), { sid: "", rev: "" });
});

test("auth-result parity: every authorization decision is identical with and without the projected context", async () => {
  // Shadow mode: the context exists and is projected, but nothing consults it. For each persona compare a battery
  // of RLS helpers, RLS-visible row counts and the resolved session with (a) no context/projection and (b) a
  // context row plus projected GUCs, including a context that DISAGREES with the request scope.
  // Intentionally NOT at parity (scope amendment, Ron 「Accept it (Recommended)」, review r1 #2): a DIRECT-SQL
  // suspension of a membership now revokes the sessions whose minted staff context names it (the merged S-a2.1
  // trigger, MGT-154-AC5 / DESIGN-r3 §8.2), including a bearer that legacy resolution would have sent to another
  // company. The app suspension paths are unchanged (they already revoke all of the person's sessions). Both are
  // pinned by the "scope amendment" tests below; every other decision here must stay identical.
  const tables = ["organizations", "org_members", "properties", "units", "leases", "lease_parties", "contacts", "invoices", "payments",
    "maintenance_tickets", "audit_log", "files", "notifications", "messages", "owner_statements"];
  const battery = (c: { query: Client["query"] }) => Promise.all([
    c.query(`SELECT app.is_member($1) a_member, app.is_member($2) b_member, app.has_role($1,'{admin}') a_admin, app.has_role($2,'{manager}') b_manager,
      app.has_role($1,'{admin,manager,accountant,maintenance}') a_any`, [A, B]).then(r => r.rows[0]),
    ...tables.map(t => c.query(`SELECT '${t}' t, count(*)::int n FROM public.${t}`).then(r => r.rows[0])),
  ]);
  const personas: [string, string, string, string | null][] = [
    ["admin", USERS.admin, "staff", adminA], ["manager", USERS.manager, "staff", memberA],
    ["tenant", USERS.tenant, "tenant", null], ["tenant2", USERS.tenant2, "tenant", null], ["owner", USERS.owner, "owner", null]];
  for (const [label, user, role, member] of personas) {
    const s = await authSession(user);
    for (const scope of [{ orgId: A, environment: "live" as const }, { orgId: B, environment: "live" as const }]) {
      cookie = "";
      const baseline = await tx(user, battery, scope, { readOnly: true });
      const loadBase = await withClient(c => readSessionOn(c, { touch: false })).catch(() => null);
      cookie = s.token;
      const noContext = await tx(user, battery, scope, { readOnly: true });
      const loadNoContext = await withClient(c => readSessionOn(c, { touch: false }));
      await context(s.id, user, role, A, member);
      const withContext = await tx(user, battery, scope, { readOnly: true });
      const projected = await tx(user, c => c.query("SELECT current_setting('app.session_id',true) sid").then(r => r.rows[0].sid), scope);
      assert.equal(projected, s.id, `${label}: projection active`);
      const loadContext = await withClient(c => readSessionOn(c, { touch: false }));
      assert.deepEqual(noContext, baseline, `${label} ${scope.orgId}: bearer projection`);
      assert.deepEqual(withContext, baseline, `${label} ${scope.orgId}: context row + projection`);
      assert.deepEqual(loadContext.session, loadNoContext.session, `${label}: resolved session`);
      void loadBase;
      await db.query("DELETE FROM app.session_contexts WHERE session_id=$1", [s.id]);
    }
  }
});

async function bearerSession(token: string) {
  const previous = cookie; cookie = token;
  try { return (await withClient(c => readSessionOn(c, { touch: false }))).session; } finally { cookie = previous; }
}
async function adminSession(): Promise<Session> {
  const s = await authSession(USERS.admin);
  return { userId: USERS.admin, sessionId: s.id, role: "admin", orgId: A, liveOrgId: A, environment: "live", kind: "staff",
    locale: "en", calendar: "gregorian", leaseId: null, email: "fixture@example.invalid", name: "Fixture" };
}
const revoked = async (token: string) => (await db.query("SELECT revoked_at IS NOT NULL r FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash(token)])).rows[0].r as boolean;

test("scope amendment (a): one staff grant A, direct-SQL suspend A revokes the Email bearer; reactivation restores nothing", async () => {
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberB]); // the manager holds only A
  const token = await createSession(USERS.manager, false, meta);
  const sid = (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash(token)])).rows[0].id;
  assert.deepEqual([(await contextRow(sid))?.org_id, (await contextRow(sid))?.member_id], [A, memberA]);
  assert.equal((await bearerSession(token))?.orgId, A, "the bearer works before");
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  assert.equal(await revoked(token), true, "the A staff-context session is ended (accepted, MGT-154-AC5)");
  assert.equal((await contextRow(sid))?.revoked, true);
  await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberA]);
  assert.equal(await revoked(token), true, "reactivation restores no session");
  assert.equal(await bearerSession(token), null, "the old bearer stays rejected");
});

test("scope amendment (b): the app suspension path's result is unchanged from base (every session of the person ends)", async () => {
  const admin = await adminSession();
  const withContext = await createSession(USERS.tenant2, false, meta); // an unrelated person's session survives
  const managerHinted = await createSession(USERS.manager, false, meta, { hint: { role: "staff", orgId: A } });
  const managerBare = (await authSession(USERS.manager)).token; // no context (as every base session)
  assert.notEqual((await contextRow((await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash(managerHinted)])).rows[0].id)), null);
  cookie = "";
  await setMemberActive(admin, memberA, false, true);
  // Base behaviour: auth.ts revokes every session of the suspended person, with or without a context.
  assert.deepEqual([await revoked(managerHinted), await revoked(managerBare), await revoked(withContext)], [true, true, false]);
  await setMemberActive(admin, memberA, true);
  assert.deepEqual([await revoked(managerHinted), await revoked(managerBare)], [true, true], "reactivation restores nothing, as on base");
});

test("scope amendment (c): context on A, grant B added later, direct-SQL suspend A ends the bearer although legacy would resolve B", async () => {
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberB]);
  const token = await createSession(USERS.manager, false, meta);
  const sid = (await db.query("SELECT id FROM auth_sessions WHERE token_hash=$1", [sessionTokenHash(token)])).rows[0].id;
  assert.equal((await contextRow(sid))?.org_id, A);
  await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberB]); // grant B appears after the mint
  assert.ok(await bearerSession(token), "legacy resolution still admits the bearer while A is active");
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  // Accepted behaviour (scope amendment): the session is ended entirely; legacy staff-first resolution would have
  // moved this bearer to company B. A fresh sign-in is needed to reach B.
  assert.equal(await revoked(token), true);
  assert.equal(await bearerSession(token), null);
  const fresh = await createSession(USERS.manager, false, meta);
  assert.equal((await bearerSession(fresh))?.orgId, B, "a new session reaches the surviving grant");
});

function request(method: "GET" | "POST", token: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const path = method === "GET" ? "/api/account/contexts" : "/api/account/context";
  const h: Record<string, string> = { Origin: URL_BASE, ...headers };
  if (token) h.Cookie = `condola_session=${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  return new Request(`${URL_BASE}${path}`, { method, headers: h, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const logged: string[] = [];
const handlers = createAccountContextHandlers({ log: (tag, error) => { logged.push(`${tag}: ${error instanceof Error ? error.message : String(error)}`); } });
const writes = () => count(`SELECT (SELECT count(*) FROM app.session_contexts)+(SELECT count(*) FROM app.account_context_preferences)
  +(SELECT count(*) FROM audit_log)+(SELECT count(*) FROM auth_sessions)+(SELECT count(*) FROM auth_sessions WHERE revoked_at IS NOT NULL)
  +(SELECT coalesce(sum(extract(epoch FROM last_active_at)),0)::bigint FROM auth_sessions) AS n`);

test("OFF parity (DB): flag OFF, malformed or not allowlisted for the account answers 404 with no write, touch or audit", async () => {
  const s = await authSession(USERS.manager);
  await context(s.id, USERS.manager, "staff", A, memberA);
  for (const value of [{ enabled: false, allowed_org_ids: [A] }, { enabled: "true", allowed_org_ids: [A] }, { enabled: true, allowed_org_ids: "x" },
    { enabled: true, allowed_org_ids: [A, 7] }, { enabled: true, allowed_org_ids: [] }, { enabled: true, allowed_org_ids: [randomUUID()] }, null]) {
    await flag(value);
    const before = await writes();
    assert.equal((await handlers.GET(request("GET", s.token))).status, 404, JSON.stringify(value));
    const post = request("POST", s.token, { id: `staff:${B}`, revision: 1 });
    assert.equal((await handlers.POST(post)).status, 404, JSON.stringify(value));
    assert.equal(post.bodyUsed, false, "no body read");
    assert.equal(await writes(), before, "no write");
  }
});

test("ON: GET offers only the bearer's own currently valid grants in allowlisted companies; staff contexts carry no unit or lease", async () => {
  await flag({ enabled: true, allowed_org_ids: [A, B] });
  const s = await authSession(USERS.manager);
  const rev = await context(s.id, USERS.manager, "staff", A, memberA);
  const before = await writes();
  const res = await handlers.GET(request("GET", s.token));
  assert.equal(res.status, 200);
  const view = await res.json();
  assert.deepEqual(view.current, `staff:${A}`);
  assert.equal(view.revision, rev);
  assert.deepEqual(view.contexts.map((c: { id: string; current: boolean; staffRole: string }) => [c.id, c.current, c.staffRole]).sort(),
    [[`staff:${A}`, true, "manager"], [`staff:${B}`, false, "manager"]].sort());
  assert.equal(await writes(), before, "GET writes nothing (not even last_active_at)");
  // Only allowlisted companies; a suspended membership is no longer offered.
  await flag({ enabled: true, allowed_org_ids: [A] });
  assert.deepEqual((await (await handlers.GET(request("GET", s.token))).json()).contexts.map((c: { id: string }) => c.id), [`staff:${A}`]);
  await flag({ enabled: true, allowed_org_ids: [A, B] });
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberB]);
  assert.deepEqual((await (await handlers.GET(request("GET", s.token))).json()).contexts.map((c: { id: string }) => c.id), [`staff:${A}`]);
  // A cross-company tenant sees only their own tenant grants, never another principal's.
  const t = await authSession(USERS.tenant);
  const tv = await (await handlers.GET(request("GET", t.token))).json();
  assert.deepEqual(tv.contexts.map((c: { id: string }) => c.id).sort(), [`tenant:${A}`, `tenant:${B}`].sort());
  assert.deepEqual([tv.current, tv.revision], [null, 0]);
  assert.equal((await handlers.GET(request("GET", null))).status, 401);
  assert.equal((await handlers.GET(request("GET", randomUUID()))).status, 401);
});

test("ON: POST rotates into a new context session atomically (revoke old session/context, last-used, audit) and returns an allowlisted path", async () => {
  await flag({ enabled: true, allowed_org_ids: [A, B] });
  const s = await authSession(USERS.tenant, 24 * 30);
  const res = await handlers.POST(request("POST", s.token, { id: `tenant:${B}`, revision: 0 }));
  assert.equal(res.status, 200, logged.join("; "));
  assert.deepEqual(await res.json(), { next: "/t" });
  const set = res.headers.getSetCookie();
  const token = set.find(c => c.startsWith("condola_session="))!.split(";")[0].slice("condola_session=".length);
  assert.match(set.find(c => c.startsWith("condola_session="))!, /Max-Age=2592000/, "remember-me session stays remembered");
  assert.ok(set.some(c => c.startsWith(`condola_org=${B}`)) && set.some(c => c.startsWith("condola_portal_role=tenant")));
  const minted = (await db.query("SELECT id::text,expires_at FROM auth_sessions WHERE token_hash=$1 AND revoked_at IS NULL", [sessionTokenHash(token)])).rows[0];
  assert.ok(minted);
  assert.deepEqual(await contextRow(minted.id), { active_role: "tenant", org_id: B, environment: "live", member_id: null, unit_id: null, lease_id: null,
    auth_method: "email", owner_id: null, owner_generation: null, revision: 1, revoked: false });
  assert.equal(await count("SELECT count(*)::int n FROM auth_sessions WHERE id=$1 AND revoked_at IS NOT NULL", [s.id]), 1, "superseded session revoked");
  assert.deepEqual((await db.query("SELECT active_role,org_id::text FROM app.account_context_preferences WHERE user_id=$1", [USERS.tenant])).rows, [{ active_role: "tenant", org_id: B }]);
  const audit = (await db.query(`SELECT org_id,actor_user_id::text,event_type,active_role,context_revision::int,session_id::text,auth_method,new_row,context_targets
    FROM audit_log WHERE event_type='context_switch'`)).rows;
  assert.deepEqual(audit, [{ org_id: null, actor_user_id: USERS.tenant, event_type: "context_switch", active_role: "account", context_revision: 1, session_id: minted.id,
    auth_method: "email", new_row: { event: "context_switch", from: null, to: { role: "tenant", orgId: B }, outcome: "switched" },
    context_targets: { from_session_id: s.id, from_revision: null, to_session_id: minted.id } }]);
  // The old tab's token is dead; the new one switches on, revoking its own context with revision+1.
  assert.equal((await handlers.POST(request("POST", s.token, { id: `tenant:${A}`, revision: 1 }))).status, 401);
  const next = await handlers.POST(request("POST", token, { id: `tenant:${A}`, revision: 1 }));
  assert.equal(next.status, 200);
  assert.deepEqual([(await contextRow(minted.id))?.revoked, (await contextRow(minted.id))?.revision], [true, 2]);
});

test("ON: POST refuses a foreign, revoked, stale, non-allowlisted, MFA-required or LINE-lineage choice with no partial write", async () => {
  await flag({ enabled: true, allowed_org_ids: [A, B] });
  const s = await authSession(USERS.manager);
  const rev = await context(s.id, USERS.manager, "staff", A, memberA);
  const cases: [string, () => Promise<unknown>, unknown, number][] = [
    ["not a grant of this principal (another user's company role)", async () => {}, { id: `tenant:${A}`, revision: rev }, 404],
    ["unknown company", async () => {}, { id: `staff:${randomUUID()}`, revision: rev }, 404],
    ["revoked choice (membership suspended after GET)", () => db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberB]), { id: `staff:${B}`, revision: rev }, 404],
    ["stale revision", async () => {}, { id: `staff:${B}`, revision: rev + 1 }, 409],
    ["no-context revision 0 while a context exists", async () => {}, { id: `staff:${B}`, revision: 0 }, 409],
    ["company not allowlisted", () => flag({ enabled: true, allowed_org_ids: [A] }), { id: `staff:${B}`, revision: rev }, 404],
    ["2FA required without MFA", () => db.query(`UPDATE organizations SET settings=settings||'{"require_2fa":"true"}' WHERE id=$1`, [B]), { id: `staff:${B}`, revision: rev }, 403],
    // Spec-Change: DESIGN-r3 §4 "MFA lineage" / §10 MFA/session, B-041 S-a2.5: app.line_session_lineage_guard now refuses
    // a LINE projection on a session with an Email context (the mixed state this case used to build), so the LINE
    // refusal is proven on a legacy LINE session (projection, no context; revision 0) instead. Same 409.
    ["LINE-derived session", async () => {
      const hash = hex();
      const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id`, [channel, hash, USERS.manager])).rows[0].id;
      const flowId = (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at)
        VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes') RETURNING id`, [hex(), channel])).rows[0].id;
      const line = await authSession(USERS.manager);
      await db.query("INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id) VALUES($1,$2,$3)", [line.id, identity, flowId]);
      bearer = line.token;
    }, { id: `staff:${B}`, revision: 0 }, 409],
  ];
  let bearer = s.token;
  for (const [label, arrange, body, status] of cases) {
    bearer = s.token;
    await db.query("BEGIN");
    await arrange();
    await db.query("COMMIT");
    const before = await writes();
    const res = await handlers.POST(request("POST", bearer, body));
    assert.equal(res.status, status, label);
    assert.equal(res.headers.getSetCookie().length, 0, `${label}: no cookie`);
    assert.equal(await writes(), before, `${label}: no partial write or audit`);
    await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberB]);
    await db.query("UPDATE organizations SET settings=settings - 'require_2fa' WHERE id=$1", [B]);
    await flag({ enabled: true, allowed_org_ids: [A, B] });
  }
  // Request-shape refusals happen after the gate and before any write.
  for (const [label, req, status] of [
    ["cross-origin", request("POST", s.token, { id: `staff:${B}`, revision: rev }, { Origin: "http://evil.example" }), 403],
    ["extra key", request("POST", s.token, { id: `staff:${B}`, revision: rev, next: "/evil" }), 400],
    ["bad id", request("POST", s.token, { id: `admin:${B}`, revision: rev }), 400],
    ["not JSON", new Request(`${URL_BASE}/api/account/context`, { method: "POST", headers: { Origin: URL_BASE, Cookie: `condola_session=${s.token}`, "Content-Type": "text/plain" }, body: "x" }), 415],
  ] as const) {
    const before = await writes();
    assert.equal((await handlers.POST(req)).status, status, label);
    assert.equal(await writes(), before, label);
  }
});
