import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { SESSION_COOKIE, acceptTeamInvite, setMemberActive, setMemberRole } from "./auth";
import { resolveCustomRoleSession } from "./b017-custom-role-governance";
import { DEMO_PASSWORD } from "./demo-password";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// PLT-34 MGT-154-AC5; B-041 S-a2.1; design r3 §8.2 (r3.1 amendment), §6, §10
// (member removal). PR-100 Q1 (a) / Q2 (a). No flags, no outbound.
// Disposable clone, cookie mock and session/raw helpers follow
// b017-custom-role-governance.integration.test.ts; S-a1 table fixtures are
// inserted directly as the test DB owner, as b041-sa1-foundation does.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let admin: Session;
let cookie = "";
const U = USERS.manager;
const A = ORG_ID, B = ORG2_ID;
let memberA = "", memberB = "", email = "", channel = "";
const meta = { ua: "b041-sa2", ip: "127.0.0.1" };
mock.method(nextHeaders, "cookies", async () => ({ get(name: string) {
  if (name === SESSION_COOKIE) return { value: cookie };
  if (name === "condola_env") return { value: "live" };
  return undefined;
} }));
mock.method(nextHeaders, "headers", async () => new Headers({ "x-pathname": "/m/team" }));

const hex = () => randomBytes(32).toString("hex");
type Fixture = { owner: string; flowA: string; flowB: string; sA: string; sB: string; sT: string; sP: string };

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
  email = (await db.query("SELECT email::text FROM auth.users WHERE id=$1", [U])).rows[0].email;
  memberA = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, U])).rows[0].id;
  // The same person is also staff in a second company.
  memberB = (await db.query(`INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')
    ON CONFLICT(org_id,user_id) DO UPDATE SET status='active' RETURNING id`, [B, U])).rows[0].id;
});
test.after(async () => { await db?.end(); await clone?.cleanup(); mock.restoreAll(); });
test.beforeEach(async () => {
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([A, B]);
  await flag(false);
  await db.query("DELETE FROM app.session_contexts; DELETE FROM app.staff_line_bindings");
  await db.query("DELETE FROM app.b033_line_flows WHERE staff_member_id IS NOT NULL; DELETE FROM app.line_identity_owners");
  await db.query(`UPDATE org_members SET status='active',role='manager' WHERE user_id=$1 AND org_id=ANY($2::uuid[])`, [U, [A, B]]);
  await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [U]);
  admin = await session(USERS.admin, "admin");
  cookie = "";
});

async function flag(on: boolean) {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text,$3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [on, A, B]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('custom_roles',$1::boolean) WHERE id=ANY($2::uuid[])`, [on, [A, B]]);
}
async function authSession(userId: string, connection = db) {
  const id = randomUUID(), token = randomUUID();
  await connection.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [id, userId, sessionTokenHash(token)]);
  return { id, token };
}
async function session(userId: string, role: Session["role"], orgId = A): Promise<Session> {
  const { id, token } = await authSession(userId); cookie = token;
  return { userId, sessionId: id, role, orgId, liveOrgId: orgId, environment: "live", kind: "staff", locale: "en", calendar: "gregorian", leaseId: null, email: "fixture@example.invalid", name: "Fixture" };
}
async function raw(sql: string, args: unknown[], connection = db) {
  await connection.query("BEGIN");
  try { const result = await connection.query(sql, args); await connection.query("COMMIT"); return result; }
  catch (e) { await connection.query("ROLLBACK"); throw e; }
}
async function flow(org: string, member: string) {
  return (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,staff_org_id,staff_member_id,staff_binding_generation)
    VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes',$3,$4,1) RETURNING id`, [hex(), channel, org, member])).rows[0].id as string;
}
async function binding(org: string, member: string, owner: string) {
  await db.query("INSERT INTO app.staff_line_bindings(org_id,member_id,user_id,owner_id) VALUES($1,$2,$3,$4)", [org, member, U, owner]);
}
async function context(sessionId: string, role: "staff" | "tenant", org: string, member: string | null) {
  await db.query(`INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,member_id,auth_method)
    VALUES($1,$2,$3,$4,'live',$5,'email')`, [sessionId, U, role, org, member]);
}
/** U: A and B staff bindings, open A/B staff flows, A staff / B staff / A tenant contexts and one context-less session. */
async function fixture(): Promise<Fixture> {
  const owner = (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id)
    VALUES('line',$1,'v1',$2,$2) RETURNING id`, [hex(), U])).rows[0].id as string;
  await binding(A, memberA, owner); await binding(B, memberB, owner);
  const flowA = await flow(A, memberA), flowB = await flow(B, memberB);
  const sA = (await authSession(U)).id, sB = (await authSession(U)).id, sT = (await authSession(U)).id, sP = (await authSession(U)).id;
  await context(sA, "staff", A, memberA); await context(sB, "staff", B, memberB); await context(sT, "tenant", A, null);
  return { owner, flowA, flowB, sA, sB, sT, sP };
}
async function state(f: Fixture) {
  const bindings = (await db.query("SELECT org_id::text FROM app.staff_line_bindings WHERE user_id=$1 ORDER BY org_id", [U])).rows.map(r => r.org_id);
  const flows = Object.fromEntries((await db.query("SELECT id::text,consumed_at IS NOT NULL consumed FROM app.b033_line_flows WHERE id=ANY($1::uuid[])", [[f.flowA, f.flowB]])).rows
    .map(r => [r.id === f.flowA ? "A" : "B", r.consumed]));
  const ids = { sA: f.sA, sB: f.sB, sT: f.sT, sP: f.sP };
  const contexts: Record<string, { revoked: boolean; revision: number }> = {};
  for (const r of (await db.query("SELECT session_id::text,revoked_at IS NOT NULL revoked,revision::int FROM app.session_contexts WHERE user_id=$1", [U])).rows) {
    contexts[Object.entries(ids).find(([, id]) => id === r.session_id)![0]] = { revoked: r.revoked, revision: r.revision };
  }
  const sessions: Record<string, boolean> = {};
  for (const r of (await db.query("SELECT id::text,revoked_at IS NOT NULL revoked FROM auth_sessions WHERE id=ANY($1::uuid[])", [Object.values(ids)])).rows) {
    sessions[Object.entries(ids).find(([, id]) => id === r.id)![0]] = r.revoked;
  }
  const status = (await db.query("SELECT status::text FROM org_members WHERE id=$1", [memberA])).rows[0].status;
  const audits = (await db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='deactivate' AND new_row->>'memberId'=$1", [memberA])).rows[0].n;
  return { status, bindings, flows, contexts, sessions, audits };
}
const untouched = () => ({ bindings: [A, B].sort(), flows: { A: false, B: false },
  contexts: { sA: { revoked: false, revision: 1 }, sB: { revoked: false, revision: 1 }, sT: { revoked: false, revision: 1 } } });
/** Only company A's staff binding, staff flow and staff context are cleaned. */
function assertScopedCleanup(s: Awaited<ReturnType<typeof state>>) {
  assert.deepEqual(s.bindings, [B]);
  assert.deepEqual(s.flows, { A: true, B: false });
  assert.deepEqual(s.contexts, { sA: { revoked: true, revision: 2 }, sB: { revoked: false, revision: 1 }, sT: { revoked: false, revision: 1 } });
  assert.equal(s.sessions.sA, true);
}
async function withHolder<T>(lock: "update" | "keyshare", fn: (holder: Client) => Promise<T>) {
  const holder = new Client({ connectionString: clone!.url }); await holder.connect();
  try {
    await holder.query("BEGIN");
    if (lock === "update") await holder.query("SELECT 1 FROM auth.users WHERE id=$1 FOR UPDATE", [U]);
    else await authSession(U, holder); // FK insert holds KEY SHARE on the auth.users row.
    return await fn(holder);
  } finally { await holder.query("ROLLBACK").catch(() => undefined); await holder.end(); }
}
async function quick<T>(label: string, fn: () => Promise<T>) {
  const started = Date.now(); const result = await fn();
  assert.ok(Date.now() - started < 2000, `${label} waited ${Date.now() - started}ms on the principal lock`);
  return result;
}
async function waitingOnPrincipal() {
  for (let i = 0; i < 200; i++) {
    const waiting = (await db.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid AND NOT l.granted
      WHERE a.datname=current_database() AND a.pid<>pg_backend_pid() AND a.wait_event_type='Lock' AND a.query LIKE '%b041_lock_principal%') waiting`)).rows[0].waiting;
    if (waiting) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}
async function invite() {
  const token = randomUUID();
  await db.query(`INSERT INTO invitations(org_id,kind,role,email,code_hash,expires_at,invited_by)
    VALUES($1,'team_member','manager',$2,$3,now()+interval '1 day',$4)`, [A, email, createHash("sha256").update(token).digest("hex"), USERS.admin]);
  return token;
}
async function withInvites<T>(fn: () => Promise<T>) {
  const previous = process.env.TEAM_INVITES_ORG_ALLOWLIST; process.env.TEAM_INVITES_ORG_ALLOWLIST = A;
  try { return await fn(); } finally { if (previous === undefined) delete process.env.TEAM_INVITES_ORG_ALLOWLIST; else process.env.TEAM_INVITES_ORG_ALLOWLIST = previous; }
}
const generic = (e: unknown) => e instanceof FlowError && e.key === "errors.generic";

test("B-041 S-a2.1 catalog: two pinned definer functions, no client EXECUTE, one WHEN-guarded BEFORE UPDATE OF status trigger", async () => {
  const functions = (await db.query(`SELECT p.proname,p.prosecdef,p.proconfig,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE x.grantee=0 AND x.privilege_type='EXECUTE') public_exec,
      has_function_privilege('anon',p.oid,'EXECUTE') anon_exec,has_function_privilege('authenticated',p.oid,'EXECUTE') auth_exec,
      has_function_privilege('service_role',p.oid,'EXECUTE') service_exec
    FROM pg_proc p WHERE p.proname LIKE '%b041%' ORDER BY p.proname`)).rows;
  assert.deepEqual(functions.map(f => f.proname), ["b041_lock_principal", "b041_member_status_cleanup"]);
  for (const f of functions) {
    assert.equal(f.prosecdef, true, f.proname);
    assert.ok(f.proconfig.some((c: string) => /^search_path=pg_catalog, ?pg_temp$/.test(c)), f.proname);
    assert.ok(f.proconfig.includes("lock_timeout=3s"), f.proname);
    assert.deepEqual([f.public_exec, f.anon_exec, f.auth_exec], [false, false, false], f.proname);
  }
  assert.deepEqual(functions.map(f => f.service_exec), [true, false]);
  const triggers = (await db.query(`SELECT t.tgname,t.tgrelid::regclass::text rel,t.tgtype::int,t.tgenabled,t.tgqual IS NOT NULL guarded,
      t.tgattr::int2[] attrs,(SELECT array_agg(attnum) FROM pg_attribute WHERE attrelid=t.tgrelid AND attname='status') status_attr,
      t.tgfoid::regproc::text fn,pg_get_triggerdef(t.oid) def
    FROM pg_trigger t WHERE NOT t.tgisinternal AND (t.tgname LIKE '%b041%' OR t.tgfoid::regproc::text LIKE '%b041%')`)).rows;
  assert.equal(triggers.length, 1);
  const [t] = triggers;
  assert.deepEqual([t.tgname, t.rel, t.fn, t.tgenabled], ["b041_member_status_cleanup", "org_members", "app.b041_member_status_cleanup", "O"]);
  assert.equal(t.tgtype, 1 | 2 | 16, "ROW + BEFORE + UPDATE only");
  assert.equal(t.guarded, true); assert.deepEqual(t.attrs, t.status_attr);
  for (const part of ["BEFORE UPDATE OF status ON public.org_members FOR EACH ROW WHEN", "old.status IS DISTINCT FROM new.status", "'suspended'", "'removed'"]) {
    assert.ok(t.def.includes(part), `${part} in ${t.def}`);
  }
  // Same-timing row triggers fire in name order.
  const order = async (timing: number) => (await db.query(`SELECT tgname FROM pg_trigger WHERE tgrelid='public.org_members'::regclass AND NOT tgisinternal
    AND (tgtype & 1)=1 AND (tgtype & 2)=$1 AND (tgtype & 16)=16 ORDER BY tgname`, [timing])).rows.map(r => r.tgname);
  assert.deepEqual(await order(2), ["b017_member_admission", "b041_member_status_cleanup", "trg_org_members_updated_at", "unit_line_staff_tenant_guard"]);
  assert.deepEqual(await order(0), ["b017_member_guard", "trg_org_members_audit"]);
});

test("r3.1 invite acceptance: a suspended colleague's Email invite succeeds while a session insert holds KEY SHARE on the user row", async () => {
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  const token = await invite();
  await withInvites(() => withHolder("keyshare", async () => {
    const acceptor = new Client({ connectionString: clone!.url }); await acceptor.connect();
    try {
      await acceptor.query("SET statement_timeout='2s'");
      const accepted = await acceptTeamInvite(acceptor, token, "Fixture", DEMO_PASSWORD, meta, email);
      assert.equal(accepted.ok, true);
    } finally { await acceptor.end(); }
  }));
  assert.equal((await db.query("SELECT status::text FROM org_members WHERE id=$1", [memberA])).rows[0].status, "active");
});

test("r3.1 no lock: B-017 role-only change, a no-op status=status write and suspended->suspended take no principal lock", async () => {
  await flag(true);
  assert.ok((await resolveCustomRoleSession(admin)).customRole, "B-017 path is active");
  await withHolder("update", async () => {
    await quick("B-017 role change", () => setMemberRole(admin, memberA, "accountant"));
    await quick("status=status", () => db.query("UPDATE org_members SET status=status WHERE id=$1", [memberA]));
  });
  assert.equal((await db.query("SELECT role::text FROM org_members WHERE id=$1", [memberA])).rows[0].role, "accountant");
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  await withHolder("update", () => quick("suspended->suspended", () => db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA])));
});

test("r3.1 reactivation: native and B-017 reactivation take no principal lock", async () => {
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  await withHolder("update", () => quick("native reactivation", () => setMemberActive(admin, memberA, true)));
  assert.equal((await db.query("SELECT status::text FROM org_members WHERE id=$1", [memberA])).rows[0].status, "active");
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  await flag(true);
  assert.ok((await resolveCustomRoleSession(admin)).customRole, "B-017 path is active");
  await withHolder("update", () => quick("B-017 reactivation", () => setMemberActive(admin, memberA, true)));
  assert.equal((await db.query("SELECT status::text FROM org_members WHERE id=$1", [memberA])).rows[0].status, "active");
});

test("MGT-154-AC5 scoped cleanup: a direct status write cleans only company A's binding, staff flows and staff-context sessions", async () => {
  const f = await fixture();
  assert.deepEqual((({ bindings, flows, contexts }) => ({ bindings, flows, contexts }))(await state(f)), untouched());
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  const s = await state(f);
  assert.equal(s.status, "suspended");
  assertScopedCleanup(s);
  // A direct writer has no user-wide revoke: B staff, A tenant and context-less sessions survive.
  assert.deepEqual(s.sessions, { sA: true, sB: false, sT: false, sP: false });
  assert.equal((await db.query("SELECT count(*)::int n FROM app.line_identity_owners WHERE id=$1", [f.owner])).rows[0].n, 1);
});

test("MGT-154-AC5 paths: native, B-017 and removed all clean up; the interim user-wide revoke is unchanged until S-a2.9", async () => {
  const cases: [string, () => Promise<unknown>, boolean][] = [
    ["native", async () => { await flag(false); await setMemberActive(admin, memberA, false, true); }, true],
    ["B-017", async () => { await flag(true); assert.ok((await resolveCustomRoleSession(admin)).customRole); await setMemberActive(admin, memberA, false, true); }, true],
    ["removed", () => db.query("UPDATE org_members SET status='removed' WHERE id=$1", [memberA]), false],
  ];
  for (const [name, run, userWide] of cases) {
    await flag(false);
    await db.query("DELETE FROM app.session_contexts; DELETE FROM app.staff_line_bindings");
    await db.query("DELETE FROM app.b033_line_flows WHERE staff_member_id IS NOT NULL; DELETE FROM app.line_identity_owners");
    await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberA]);
    const f = await fixture();
    const before = (await state(f)).audits;
    await run();
    const s = await state(f);
    assert.equal(s.status, name === "removed" ? "removed" : "suspended", name);
    assertScopedCleanup(s);
    // Interim (until S-a2.9): governed callers still revoke every U session; contexts other than A staff stay unrevoked.
    assert.deepEqual(s.sessions, userWide ? { sA: true, sB: true, sT: true, sP: true } : { sA: true, sB: false, sT: false, sP: false }, name);
    assert.equal(s.audits, before + (name === "removed" ? 0 : 1), name);
    if (name === "native") {
      // The deactivate audit row commits in the suspension's own transaction.
      const xids = (await db.query(`SELECT (SELECT xmin::text FROM org_members WHERE id=$1) member,
        (SELECT xmin::text FROM audit_log WHERE event_type='deactivate' AND new_row->>'memberId'=$2 ORDER BY id DESC LIMIT 1) audit`, [memberA, memberA])).rows[0];
      assert.equal(xids.audit, xids.member);
    }
  }
});

test("MGT-154-AC5 no restore: native, B-017 and invite reactivation restore no binding, flow or context", async () => {
  const reactivations: [string, () => Promise<unknown>][] = [
    ["native", async () => { await flag(false); await setMemberActive(admin, memberA, true); }],
    ["B-017", async () => { await flag(true); assert.ok((await resolveCustomRoleSession(admin)).customRole); await setMemberActive(admin, memberA, true); }],
    ["invite", async () => { await flag(false); const token = await invite();
      assert.equal((await withInvites(() => acceptTeamInvite(db, token, "Fixture", DEMO_PASSWORD, meta, email))).ok, true); }],
  ];
  for (const [name, reactivate] of reactivations) {
    await flag(false);
    await db.query("DELETE FROM app.session_contexts; DELETE FROM app.staff_line_bindings");
    await db.query("DELETE FROM app.b033_line_flows WHERE staff_member_id IS NOT NULL; DELETE FROM app.line_identity_owners");
    await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberA]);
    const f = await fixture();
    await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
    const suspended = await state(f);
    await reactivate();
    const s = await state(f);
    assert.equal(s.status, "active", name);
    assert.deepEqual([s.bindings, s.flows, s.contexts], [suspended.bindings, suspended.flows, suspended.contexts], name);
    assertScopedCleanup(s);
  }
});

test("lock wait: native suspension waits for a KEY SHARE holder, then succeeds; past 3s it fails once with no partial state", async () => {
  let f = await fixture();
  const audited = (await state(f)).audits;
  await withHolder("keyshare", async holder => {
    const pending = setMemberActive(admin, memberA, false, true);
    assert.equal(await waitingOnPrincipal(), true, "suspension waits on the principal lock in pg_locks");
    await holder.query("COMMIT");
    await pending;
  });
  let s = await state(f);
  assert.equal(s.status, "suspended"); assertScopedCleanup(s); assert.equal(s.audits, audited + 1);

  await db.query("DELETE FROM app.session_contexts; DELETE FROM app.staff_line_bindings");
  await db.query("DELETE FROM app.b033_line_flows WHERE staff_member_id IS NOT NULL; DELETE FROM app.line_identity_owners");
  await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberA]);
  f = await fixture();
  const before = await state(f);
  const errors: unknown[] = [];
  await withHolder("keyshare", async () => {
    const started = Date.now();
    await setMemberActive(admin, memberA, false, true).catch(e => { errors.push(e); });
    assert.ok(Date.now() - started >= 2900, "bounded wait of about 3s");
  });
  assert.equal(errors.length, 1); assert.ok(generic(errors[0]), String(errors[0]));
  assert.equal(((errors[0] as FlowError).cause as { code?: string }).code, "55P03");
  s = await state(f);
  assert.deepEqual(s, before);
  assert.equal(s.status, "active");
  assert.deepEqual(s.sessions, { sA: false, sB: false, sT: false, sP: false });
});

test("audit failure rolls back the native suspension and its cleanup", async () => {
  const f = await fixture();
  const before = await state(f);
  await db.query(`CREATE FUNCTION public.sa21_test_audit_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'sa21 audit failure'; END $$`);
  await db.query(`CREATE TRIGGER sa21_test_audit_fail BEFORE INSERT ON public.audit_log FOR EACH ROW
    WHEN (NEW.event_type='deactivate') EXECUTE FUNCTION public.sa21_test_audit_fail()`);
  try {
    await assert.rejects(setMemberActive(admin, memberA, false, true), generic);
  } finally {
    await db.query("DROP TRIGGER sa21_test_audit_fail ON public.audit_log; DROP FUNCTION public.sa21_test_audit_fail()");
  }
  const s = await state(f);
  assert.deepEqual(s, before);
  assert.equal(s.status, "active");
  assert.deepEqual(s.sessions, { sA: false, sB: false, sT: false, sP: false });
});

test("rollback: rolling back a direct writer restores the binding and context", async () => {
  const f = await fixture();
  const before = await state(f);
  await db.query("BEGIN");
  try {
    await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
    assertScopedCleanup(await state(f));
  } finally { await db.query("ROLLBACK"); }
  assert.deepEqual(await state(f), before);
});

test("r3.1 repeated suspension: suspended->removed cleans a binding written while suspended; suspended->suspended does not", async () => {
  const f = await fixture();
  await raw("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  assertScopedCleanup(await state(f));
  await binding(A, memberA, f.owner); // stale binding written while suspended
  await raw("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  assert.deepEqual((await state(f)).bindings, [A, B].sort(), "r3.1: no transition, no trigger");
  await raw("UPDATE org_members SET status='removed' WHERE id=$1", [memberA]);
  assert.deepEqual((await state(f)).bindings, [B]);
});
