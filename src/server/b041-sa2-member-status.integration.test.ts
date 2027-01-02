import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { SESSION_COOKIE, acceptTeamInvite, setMemberActive, setMemberRole } from "./auth";
import { governCustomRole, resolveCustomRoleSession } from "./b017-custom-role-governance";
import { listTeamWithOffboarding } from "./b073-team";
import { updateTicket } from "./domain";
import { opsRepairWrite } from "./b057-repairs";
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
type Fixture = { owner: string; flowA: string; flowB: string; sA: string; sB: string; sT: string; sO: string; sV: string; sP: string };
const SESSIONS = ["sA", "sB", "sT", "sO", "sV", "sP"] as const;
/** Expected auth_sessions revocation for every fixture session. */
const revoked = (...keys: (typeof SESSIONS)[number][]) => Object.fromEntries(SESSIONS.map(k => [k, keys.includes(k)]));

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
  await clearFixtures();
  await db.query(`UPDATE org_members SET status='active',role='manager' WHERE user_id=$1 AND org_id=ANY($2::uuid[])`, [U, [A, B]]);
  await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [U]);
  admin = await session(USERS.admin, "admin");
  cookie = "";
});

async function clearFixtures() {
  await db.query("DELETE FROM app.session_contexts; DELETE FROM app.staff_line_bindings");
  await db.query("DELETE FROM app.b033_line_flows WHERE staff_member_id IS NOT NULL; DELETE FROM app.line_identity_owners");
}
/** Fresh fixtures with company A's membership active again. */
async function refixture() {
  await flag(false); await clearFixtures();
  await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberA]);
  return fixture();
}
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
async function context(sessionId: string, role: "staff" | "tenant" | "owner" | "vendor", org: string, member: string | null) {
  await db.query(`INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,member_id,auth_method)
    VALUES($1,$2,$3,$4,'live',$5,'email')`, [sessionId, U, role, org, member]);
}
/** U: A and B staff bindings, open A/B staff flows, A staff / B staff / A tenant / A owner / A vendor contexts and one context-less session. */
async function fixture(): Promise<Fixture> {
  const owner = (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id)
    VALUES('line',$1,'v1',$2,$2) RETURNING id`, [hex(), U])).rows[0].id as string;
  await binding(A, memberA, owner); await binding(B, memberB, owner);
  const flowA = await flow(A, memberA), flowB = await flow(B, memberB);
  const ids: string[] = [];
  for (let i = 0; i < SESSIONS.length; i++) ids.push((await authSession(U)).id);
  const f = { owner, flowA, flowB, ...Object.fromEntries(SESSIONS.map((k, i) => [k, ids[i]])) } as Fixture;
  await context(f.sA, "staff", A, memberA); await context(f.sB, "staff", B, memberB); await context(f.sT, "tenant", A, null);
  await context(f.sO, "owner", A, null); await context(f.sV, "vendor", A, null);
  return f;
}
async function state(f: Fixture) {
  const bindings = (await db.query("SELECT org_id::text FROM app.staff_line_bindings WHERE user_id=$1 ORDER BY org_id", [U])).rows.map(r => r.org_id);
  const flows = Object.fromEntries((await db.query("SELECT id::text,consumed_at IS NOT NULL consumed FROM app.b033_line_flows WHERE id=ANY($1::uuid[])", [[f.flowA, f.flowB]])).rows
    .map(r => [r.id === f.flowA ? "A" : "B", r.consumed]));
  const ids = Object.fromEntries(SESSIONS.map(k => [k, f[k]]));
  const contexts: Record<string, { revoked: boolean; revision: number }> = {};
  // Spec-Change: DESIGN-r3 §5 B-041 S-a2.4: invite acceptance now mints its NEW session with a fresh staff context, so
  // the no-restore comparison reads only the fixture sessions' contexts (a new session is not a restored one).
  for (const r of (await db.query("SELECT session_id::text,revoked_at IS NOT NULL revoked,revision::int FROM app.session_contexts WHERE user_id=$1 AND session_id=ANY($2::uuid[])", [U, Object.values(ids)])).rows) {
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
const live = { revoked: false, revision: 1 };
const untouched = () => ({ bindings: [A, B].sort(), flows: { A: false, B: false },
  contexts: { sA: live, sB: live, sT: live, sO: live, sV: live } });
/** Only company A's staff binding, staff flow and staff context are cleaned; B staff and A tenant/owner/vendor contexts survive. */
function assertScopedCleanup(s: Awaited<ReturnType<typeof state>>) {
  assert.deepEqual(s.bindings, [B]);
  assert.deepEqual(s.flows, { A: true, B: false });
  assert.deepEqual(s.contexts, { sA: { revoked: true, revision: 2 }, sB: live, sT: live, sO: live, sV: live });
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
/** A real server lock wait (ungranted pg_locks row) blocked by the given backend. */
async function waitingOn(blocker: Client, settled: () => boolean = () => false) {
  const pid = (blocker as Client & { processID: number }).processID;
  for (let i = 0; i < 300; i++) {
    if (settled()) return false;
    const waiting = (await db.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid AND NOT l.granted
      WHERE a.datname=current_database() AND a.pid<>pg_backend_pid() AND $1=ANY(pg_blocking_pids(a.pid))) waiting`, [pid])).rows[0].waiting;
    if (waiting) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}
/** The given backend is itself in a real lock wait (blocked by another backend). */
async function blocked(waiter: Client, settled: () => boolean) {
  const pid = (waiter as Client & { processID: number }).processID;
  for (let i = 0; i < 300; i++) {
    if (settled()) return false;
    if ((await db.query("SELECT cardinality(pg_blocking_pids($1))>0 blocked", [pid])).rows[0].blocked) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}
/** Barrier: pause the first server query matching pattern right after it completes (its locks held). */
function pauseAfter(pattern: RegExp) {
  let reached!: () => void, open!: () => void;
  const atBarrier = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { open = resolve; });
  let armed = true;
  const original = Client.prototype.query;
  const tracker = mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const first = args[0], sql = typeof first === "string" ? first : String((first as { text?: unknown } | null)?.text ?? "");
    const result = Reflect.apply(original, this, args) as Promise<unknown>;
    if (!armed || this === db || !pattern.test(sql)) return result;
    armed = false;
    return result.then(async value => { reached(); await gate; return value; }, async error => { reached(); await gate; throw error; });
  });
  return { atBarrier, release: () => open(), restore: () => tracker.mock.restore() };
}
const codeOf = (e: unknown) => (e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code;
async function connect() { const c = new Client({ connectionString: clone!.url }); await c.connect(); return c; }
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

test("B-041 S-a2.1 catalog: pinned definer functions, no client EXECUTE, one WHEN-guarded BEFORE UPDATE OF status trigger on org_members", async () => {
  const functions = (await db.query(`SELECT p.proname,p.prosecdef,p.proconfig,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE x.grantee=0 AND x.privilege_type='EXECUTE') public_exec,
      has_function_privilege('anon',p.oid,'EXECUTE') anon_exec,has_function_privilege('authenticated',p.oid,'EXECUTE') auth_exec,
      has_function_privilege('service_role',p.oid,'EXECUTE') service_exec
    FROM pg_proc p WHERE p.proname LIKE '%b041%' AND p.proname NOT IN ('b041_account_grants','b041_bearer_projection','b041_session_context') ORDER BY p.proname`)).rows;
  // Spec-Change: DESIGN-r3 §5 B-041 S-a2.4 adds three read-only accessors (no locks, so no lock_timeout; authenticated
  // EXECUTE on two of them by design); their own catalog test is in b041-sa2-4-session-context.integration.test.ts.
  // Spec-Change: DESIGN-r3 §3/§5/§8.2 B-041 S-a2.2 adds the two write-guard trigger functions.
  assert.deepEqual(functions.map(f => f.proname), ["b041_lock_principal", "b041_member_status_cleanup", "b041_session_context_guard", "b041_staff_binding_guard"]);
  for (const f of functions) {
    assert.equal(f.prosecdef, true, f.proname);
    assert.ok(f.proconfig.some((c: string) => /^search_path=pg_catalog, ?pg_temp$/.test(c)), f.proname);
    assert.ok(f.proconfig.includes("lock_timeout=3s"), f.proname);
    assert.deepEqual([f.public_exec, f.anon_exec, f.auth_exec], [false, false, false], f.proname);
  }
  assert.deepEqual(functions.map(f => f.service_exec), [true, false, false, false]);
  const triggers = (await db.query(`SELECT t.tgname,t.tgrelid::regclass::text rel,t.tgtype::int,t.tgenabled,t.tgqual IS NOT NULL guarded,
      t.tgattr::int2[] attrs,(SELECT array_agg(attnum) FROM pg_attribute WHERE attrelid=t.tgrelid AND attname='status') status_attr,
      t.tgfoid::regproc::text fn,pg_get_triggerdef(t.oid) def
    FROM pg_trigger t WHERE NOT t.tgisinternal AND (t.tgname LIKE '%b041%' OR t.tgfoid::regproc::text LIKE '%b041%') ORDER BY t.tgname`)).rows;
  // Spec-Change: B-041 S-a2.2 adds guards on app.staff_line_bindings / app.session_contexts; org_members keeps exactly one.
  assert.deepEqual(triggers.map(x => [x.tgname, x.rel]), [["b041_member_status_cleanup", "org_members"],
    ["b041_session_context_guard", "app.session_contexts"], ["b041_staff_binding_guard", "app.staff_line_bindings"]]);
  triggers.splice(1);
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
  // Spec-Change: B-137 P0 option A (Ron 2.a, hub #383) adds the AFTER b137_member_exit_purge recipient purge.
  // Spec-Change: PLT-82-AC18 adds the AFTER trigger staff_line_member_left, which takes a leaving member's own LINE link away.
  assert.deepEqual(await order(0), ["b017_member_guard", "b137_member_exit_purge", "staff_line_member_left", "trg_org_members_audit"]);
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

test("MGT-154-AC5 scoped cleanup: a direct status write cleans only company A's binding, staff flows and staff-context sessions; B staff and A tenant/owner/vendor contexts survive", async () => {
  const f = await fixture();
  assert.deepEqual((({ bindings, flows, contexts }) => ({ bindings, flows, contexts }))(await state(f)), untouched());
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  const s = await state(f);
  assert.equal(s.status, "suspended");
  assertScopedCleanup(s);
  // A direct writer has no user-wide revoke: B staff, A tenant/owner/vendor and context-less sessions survive.
  assert.deepEqual(s.sessions, revoked("sA"));
  assert.equal((await db.query("SELECT count(*)::int n FROM app.line_identity_owners WHERE id=$1", [f.owner])).rows[0].n, 1);
});

test("MGT-154-AC5 paths: native, B-017 and removed all clean up; the interim user-wide revoke is unchanged until S-a2.9", async () => {
  const cases: [string, () => Promise<unknown>, boolean][] = [
    ["native", async () => { await flag(false); await setMemberActive(admin, memberA, false, true); }, true],
    ["B-017", async () => { await flag(true); assert.ok((await resolveCustomRoleSession(admin)).customRole); await setMemberActive(admin, memberA, false, true); }, true],
    ["removed", () => db.query("UPDATE org_members SET status='removed' WHERE id=$1", [memberA]), false],
  ];
  for (const [name, run, userWide] of cases) {
    const f = await refixture();
    const before = (await state(f)).audits;
    await run();
    const s = await state(f);
    assert.equal(s.status, name === "removed" ? "removed" : "suspended", name);
    assertScopedCleanup(s);
    // Interim (until S-a2.9): governed callers still revoke every U session; contexts other than A staff stay unrevoked.
    assert.deepEqual(s.sessions, userWide ? revoked(...SESSIONS) : revoked("sA"), name);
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
    const f = await refixture();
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
    assert.equal(await waitingOn(holder), true, "suspension waits on the KEY SHARE holder in pg_locks");
    await holder.query("COMMIT");
    await pending;
  });
  let s = await state(f);
  assert.equal(s.status, "suspended"); assertScopedCleanup(s); assert.equal(s.audits, audited + 1);

  f = await refixture();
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
  assert.deepEqual(s.sessions, revoked());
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
  assert.deepEqual(s.sessions, revoked());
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
  // Spec-Change: B-041 S-a2.2 guard refuses a new binding for a suspended member; simulate a
  // pre-guard stale row by disabling the guard for this one insert only.
  await assert.rejects(binding(A, memberA, f.owner), (e: unknown) => (e as { code?: string }).code === "42501");
  await db.query("BEGIN");
  try {
    await db.query("ALTER TABLE app.staff_line_bindings DISABLE TRIGGER b041_staff_binding_guard");
    await binding(A, memberA, f.owner); // stale binding written while suspended
    await db.query("ALTER TABLE app.staff_line_bindings ENABLE TRIGGER b041_staff_binding_guard");
    await db.query("COMMIT");
  } catch (e) { await db.query("ROLLBACK"); throw e; }
  await raw("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  assert.deepEqual((await state(f)).bindings, [A, B].sort(), "r3.1: no transition, no trigger");
  await raw("UPDATE org_members SET status='removed' WHERE id=$1", [memberA]);
  assert.deepEqual((await state(f)).bindings, [B]);
});

test("lock wait: B-017 suspension past a 3s principal holder gives one mapped error and no partial state", async () => {
  const f = await fixture();
  await flag(true);
  assert.ok((await resolveCustomRoleSession(admin)).customRole, "B-017 path is active");
  const before = await state(f);
  const errors: unknown[] = [];
  await withHolder("keyshare", async () => {
    const started = Date.now();
    await setMemberActive(admin, memberA, false, true).catch(e => { errors.push(e); });
    assert.ok(Date.now() - started >= 2900, "bounded wait of about 3s");
  });
  // governanceError keeps its 55P03 -> forbidden mapping.
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof FlowError && errors[0].key === "errors.forbidden", String(errors[0]));
  const s = await state(f);
  assert.deepEqual(s, before);
  assert.equal(s.status, "active");
  assert.deepEqual(s.sessions, revoked());
});

// One lock order for status transitions: member row, then principal (the trigger's).
// Barrier regression for the review's cycle: the governed caller pauses holding its
// first lock while a direct writer starts; neither side may deadlock (40P01).
for (const path of ["native", "B-017"] as const) {
  test(`lock order: governed ${path} suspension paused on its first lock vs a direct status writer never deadlocks`, async t => {
    const f = await fixture();
    if (path === "B-017") { await flag(true); assert.ok((await resolveCustomRoleSession(admin)).customRole, "B-017 path is active"); }
    const before = await state(f);
    // First lock of the governed suspension transaction (principal on fcee8caf; member/org row after the fix).
    const barrier = pauseAfter(path === "native"
      ? /b041_lock_principal|FROM org_members WHERE org_id = \$1 AND id = \$2 FOR UPDATE/
      : /b041_lock_principal|FROM organizations WHERE id = \$1 FOR UPDATE/);
    const writer = await connect();
    let governed: unknown, written: unknown, writerSettled = false;
    try {
      const pending = setMemberActive(admin, memberA, false, true).then(() => "ok", (e: unknown) => e);
      await barrier.atBarrier;
      await writer.query("BEGIN");
      const writing = writer.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA])
        .then(() => "ok", (e: unknown) => e).finally(() => { writerSettled = true; });
      // Writer waits behind the governed caller (true) or fails fast (settled).
      const writerBlocked = await blocked(writer, () => writerSettled);
      assert.ok(writerBlocked || writerSettled, "direct writer neither blocked nor settled");
      if (writerSettled) {
        written = await writing;
        assert.equal(codeOf(written), "55P03", String(written));
        await writer.query("ROLLBACK");
        assert.deepEqual(await state(f), before, "a failed direct writer leaves no partial state");
      }
      barrier.release();
      governed = await pending;
      if (written === undefined) {
        written = await writing;
        await writer.query(written === "ok" ? "COMMIT" : "ROLLBACK");
      }
    } finally { barrier.release(); barrier.restore(); await writer.query("ROLLBACK").catch(() => undefined); await writer.end(); }
    t.diagnostic(`governed=${String(governed)} writer=${written === "ok" ? "waited then ok" : String(codeOf(written))}`);
    const codes = [governed, written].filter(o => o !== "ok").map(codeOf);
    assert.ok(!codes.includes("40P01"), `deadlock (40P01): governed=${String(governed)} writer=${String(written)}`);
    assert.equal(governed, "ok", String(governed));
    assert.ok(written === "ok" || codeOf(written) === "55P03", String(written));
    const s = await state(f);
    assert.equal(s.status, "suspended"); assertScopedCleanup(s); assert.equal(s.audits, before.audits + 1);
  });

  test(`lock order: a direct status writer holding member and principal, then governed ${path} suspension waits and completes`, async () => {
    const f = await fixture();
    if (path === "B-017") { await flag(true); assert.ok((await resolveCustomRoleSession(admin)).customRole, "B-017 path is active"); }
    const before = await state(f);
    const writer = await connect();
    let governed: unknown;
    try {
      await writer.query("BEGIN");
      await writer.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
      let settled = false;
      const pending = setMemberActive(admin, memberA, false, true).then(() => "ok", (e: unknown) => e).finally(() => { settled = true; });
      assert.equal(await waitingOn(writer, () => settled), true, "governed suspension waits behind the direct writer");
      await writer.query("COMMIT");
      governed = await pending;
    } finally { await writer.query("ROLLBACK").catch(() => undefined); await writer.end(); }
    assert.notEqual(codeOf(governed), "40P01", String(governed));
    assert.equal(governed, "ok", String(governed));
    const s = await state(f);
    assert.equal(s.status, "suspended"); assertScopedCleanup(s); assert.equal(s.audits, before.audits + 1);
  });
}

// MGT-134 / B-073 R5-OFF (Ron 2026-12-04 final): one maintenance target;
// billing owner blocks until separately resolved. Exercise both existing status writers.
for (const governed of [false, true]) {
  test(`MGT-134 offboarding (${governed ? "B-017" : "native"}): neither, repairs only, billing only, both, denial and atomicity`, async () => {
    const recipient = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, USERS.maintenance])).rows[0].id as string;
    const owner = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, USERS.admin])).rows[0].id as string;
    const property = (await db.query("SELECT id FROM properties WHERE org_id=$1 AND archived_at IS NULL LIMIT 1", [A])).rows[0].id as string;
    const ticket = randomUUID(), closed = randomUUID();
    const err = (key: string) => (e: unknown) => e instanceof FlowError && e.key === key;
    const status = async () => (await db.query("SELECT status::text FROM org_members WHERE id=$1", [memberA])).rows[0].status;
    const assignment = async (id = ticket) => (await db.query("SELECT assigned_member_id::text FROM maintenance_tickets WHERE id=$1", [id])).rows[0].assigned_member_id;
    try {
      // Same role, active, but foreign org: organization scope must independently reject it.
      await db.query("UPDATE org_members SET (role) = ROW('maintenance') WHERE id=$1", [memberB]);
      await flag(governed);
      // Neither: no selection required; reactivate does not restore any work.
      await setMemberActive(admin, memberA, false, true);
      assert.equal(await status(), "suspended");
      await setMemberActive(admin, memberA, true);
      assert.equal(await status(), "active");
      await db.query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,title,status,assigned_member_id)
        VALUES($1,$3,89001,$4,'Offboarding fixture','assigned',$5),($2,$3,89002,$4,'History fixture','closed',$5)`,
      [ticket, closed, A, property, memberA]);
      const openJob = (await db.query(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at)
        VALUES($1,$2,'Synthetic vendor','+886912000111','Mon',$3,now()+interval '7 days') RETURNING id`, [A, ticket, hex()])).rows[0].id;
      const listed = await listTeamWithOffboarding(admin);
      assert.equal(listed.find(row => row.member_id === memberA)?.open_repairs, 1);
      assert.ok(listed.every(row => row.member_id !== memberB));
      // Cross-organization leaver and target, anonymous, missing target and wrong role all deny.
      await assert.rejects(setMemberActive(null as unknown as Session, memberA, false, true, recipient), err("errors.forbidden"));
      await assert.rejects(listTeamWithOffboarding(null as unknown as Session), err("errors.forbidden"));
      await assert.rejects(setMemberActive(admin, memberB, false, true, recipient), err("errors.notFound"));
      await assert.rejects(setMemberActive(admin, memberA, false, true, memberB), err("errors.notFound"));
      await assert.rejects(setMemberActive(admin, memberA, false, true, owner), err("errors.notFound"));
      await assert.rejects(setMemberActive(admin, memberA, false, true), err("errors.required"));
      await assert.rejects(setMemberActive(admin, memberA, false, true, memberA), err("errors.required"));
      await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [recipient]);
      try { await assert.rejects(setMemberActive(admin, memberA, false, true, recipient), err("errors.notFound")); }
      finally { await db.query("UPDATE org_members SET status='active' WHERE id=$1", [recipient]); }
      // Spec-Change: MGT-134 guard repair: prove the same database-level anonymous UPDATE denial
      // via effective column privileges (includes table-level and inherited grants), not a role switch.
      assert.equal((await db.query("SELECT has_column_privilege('anon','public.maintenance_tickets','assigned_member_id','UPDATE') AS allowed")).rows[0].allowed, false);
      assert.equal((await db.query("SELECT has_column_privilege('anon','public.org_members','status','UPDATE') AS allowed")).rows[0].allowed, false);
      assert.equal(await status(), "active");
      assert.equal(await assignment(), memberA);
      // A downstream status write failure must undo the already attempted reassignment.
      await db.query(`CREATE FUNCTION public.b073_test_status_fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'B073 test status failure'; END $$`);
      await db.query(`CREATE TRIGGER b073_test_status_fail BEFORE UPDATE OF status ON public.org_members
        FOR EACH ROW WHEN (NEW.status='suspended') EXECUTE FUNCTION public.b073_test_status_fail()`);
      try { await assert.rejects(setMemberActive(admin, memberA, false, true, recipient)); }
      finally { await db.query("DROP TRIGGER b073_test_status_fail ON public.org_members; DROP FUNCTION public.b073_test_status_fail()"); }
      assert.equal(await status(), "active");
      assert.equal(await assignment(), memberA);
      // Both mutations must have the same transaction id; historical closed work stays put.
      await setMemberActive(admin, memberA, false, true, recipient);
      assert.equal(await status(), "suspended");
      assert.equal(await assignment(), recipient);
      assert.equal(await assignment(closed), memberA);
      assert.deepEqual((await db.query("SELECT active, revoked_at FROM repair_vendor_jobs WHERE id=$1", [openJob])).rows[0], { active: true, revoked_at: null });
      // Spec-Change: MGT-134 guard repair: same facts and expectations through the extracted v3 reader.
      assert.equal((await listTeamWithOffboarding(admin)).find(row => row.member_id === memberA)?.open_repairs, 0);
      assert.ok((await listTeamWithOffboarding(admin)).find(row => row.member_id === recipient)!.open_repairs! >= 1);
      const xids = (await db.query(`SELECT (SELECT xmin::text FROM org_members WHERE id=$1) AS member,
        (SELECT xmin::text FROM maintenance_tickets WHERE id=$2) AS ticket`, [memberA, ticket])).rows[0];
      assert.equal(xids.member, xids.ticket);
      await setMemberActive(admin, memberA, true);
      assert.equal(await assignment(), recipient);
      // Establish billing ownership in the disposable fixture before enabling governance.
      await flag(false);
      await db.query("UPDATE org_members SET is_billing_owner=false WHERE id=$1", [owner]);
      await db.query("UPDATE org_members SET is_billing_owner=true,role='admin' WHERE id=$1", [memberA]);
      await flag(governed);
      await assert.rejects(setMemberActive(admin, memberA, false, true), err("errors.forbidden"));
      assert.equal(await status(), "active");
      await db.query("UPDATE maintenance_tickets SET assigned_member_id=$1 WHERE id=$2", [memberA, ticket]);
      await assert.rejects(setMemberActive(admin, memberA, false, true, recipient), err("errors.offboardingBillingAndRepairs"));
      assert.equal(await status(), "active");
      assert.equal(await assignment(), memberA);
      assert.equal((await db.query("SELECT is_billing_owner FROM org_members WHERE id=$1", [memberA])).rows[0].is_billing_owner, true);
    } finally {
      await flag(false);
      await db.query("DELETE FROM repair_vendor_jobs WHERE org_id=$1 AND ticket_id=$2", [A, ticket]);
      await db.query("DELETE FROM maintenance_tickets WHERE id=ANY($1::uuid[])", [[ticket, closed]]);
      await db.query("UPDATE org_members SET is_billing_owner=false,role='manager',status='active' WHERE id=$1", [memberA]);
      await db.query("UPDATE org_members SET is_billing_owner=true WHERE id=$1", [owner]);
      await db.query("UPDATE org_members SET (role) = ROW('manager') WHERE id=$1", [memberB]);
    }
  });
}

// MGT-134: actual B-017 role assignment and PostgreSQL/RLS list read, not a stub.
test("MGT-134 B-017 team-only admin cannot see counts or hand over open repairs", async () => {
  const secondary = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, USERS.accountant])).rows[0].id;
  const recipient = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, USERS.maintenance])).rows[0].id;
  const property = (await db.query("SELECT id FROM properties WHERE org_id=$1 AND archived_at IS NULL LIMIT 1", [A])).rows[0].id;
  const ticket = randomUUID();
  try {
    await db.query("UPDATE org_members SET (role) = ROW('admin') WHERE id=$1", [secondary]);
    await db.query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,title,status,assigned_member_id)
      VALUES($1,$2,89003,$3,'Restricted handover fixture','assigned',$4)`, [ticket, A, property, memberA]);
    await flag(true);
    const create = async (grants: string[]) => {
      const r = await governCustomRole(admin, { operation: "create", grants, requestId: randomUUID() });
      assert.ok(r.roleId);
      await governCustomRole(admin, { operation: "assign", roleId: r.roleId, memberId: secondary, requestId: randomUUID() });
    };
    await create(["team.manage", "settings.edit", "tickets.update"]);
    const actor = await session(USERS.accountant, "admin");
    // Spec-Change: MGT-134 guard repair: same expectation through the extracted v3 reader.
    assert.equal((await listTeamWithOffboarding(actor)).find(row => row.member_id === memberA)?.open_repairs, 1);
    admin = await session(USERS.admin, "admin");
    await create(["team.manage", "settings.edit"]);
    const limited = await session(USERS.accountant, "admin");
    assert.deepEqual((await resolveCustomRoleSession(limited)).customRole?.keys?.slice().sort(), ["settings.edit", "team.manage"]);
    const rows = await listTeamWithOffboarding(limited);
    assert.equal(rows.find(row => row.member_id === memberA)?.open_repairs, 0);
    assert.ok(rows.every(row => row.open_repairs === 0));
    await assert.rejects(setMemberActive(limited, memberA, false, true, recipient), (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden");
    assert.equal((await db.query("SELECT status FROM org_members WHERE id=$1", [memberA])).rows[0].status, "active");
    assert.equal((await db.query("SELECT assigned_member_id FROM maintenance_tickets WHERE id=$1", [ticket])).rows[0].assigned_member_id, memberA);
  } finally {
    admin = await session(USERS.admin, "admin");
    await governCustomRole(admin, { operation: "unassign", memberId: secondary, requestId: randomUUID() });
    await flag(false);
    await db.query("DELETE FROM maintenance_tickets WHERE id=$1", [ticket]);
    await db.query("UPDATE org_members SET (role) = ROW('accountant') WHERE id=$1", [secondary]);
  }
});

test("MGT-134 active but trial-paused recipient is rejected", async () => {
  const recipient = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, USERS.maintenance])).rows[0].id;
  const property = (await db.query("SELECT id FROM properties WHERE org_id=$1 AND archived_at IS NULL LIMIT 1", [A])).rows[0].id;
  const ticket = randomUUID();
  const previous = (await db.query("SELECT value FROM platform_settings WHERE key='pricing_trial'")).rows[0].value;
  try {
    await db.query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,title,status,assigned_member_id)
      VALUES($1,$2,89004,$3,'Paused target fixture','assigned',$4)`, [ticket, A, property, memberA]);
    await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'", [A]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"pricing_trial":true}' WHERE id=$1`, [A]);
    await db.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at)
      VALUES($1,'standard','settings',now()-interval '30 days',now()-interval '1 hour')`, [A]);
    assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) AS paused", [A, USERS.maintenance])).rows[0].paused, true);
    await assert.rejects(setMemberActive(admin, memberA, false, true, recipient), (e: unknown) => e instanceof FlowError && e.key === "errors.notFound");
    assert.equal((await db.query("SELECT status FROM org_members WHERE id=$1", [memberA])).rows[0].status, "active");
    assert.equal((await db.query("SELECT assigned_member_id FROM maintenance_tickets WHERE id=$1", [ticket])).rows[0].assigned_member_id, memberA);
  } finally {
    await db.query("DELETE FROM app.b056_org_trials WHERE org_id=$1", [A]);
    await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='pricing_trial'", [JSON.stringify(previous)]);
    await db.query("UPDATE organizations SET feature_flags=feature_flags-'pricing_trial' WHERE id=$1", [A]);
    await db.query("DELETE FROM maintenance_tickets WHERE id=$1", [ticket]);
  }
});

// MGT-134: while the deactivation owns the assignment fence and waits on an
// existing ticket, neither repair writer may establish a new assignment to the leaver.
test("MGT-134 assignment and deactivation serialize in both repair writers", async () => {
  const recipient = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [A, USERS.maintenance])).rows[0].id;
  const property = (await db.query("SELECT id FROM properties WHERE org_id=$1 AND archived_at IS NULL LIMIT 1", [A])).rows[0].id;
  const existing = randomUUID(), incoming = randomUUID();
  const blocker = await connect();
  let pending: Promise<unknown> | undefined;
  const denial = (e: unknown) => e instanceof FlowError && (e.key === "errors.forbidden" || e.key === "errors.notFound");
  try {
    await db.query("UPDATE org_members SET (role) = ROW('maintenance') WHERE id=$1", [memberA]);
    await db.query(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,title,status,assigned_member_id)
      VALUES($1,$3,89005,$4,'Existing work','assigned',$5),($2,$3,89006,$4,'Incoming work','open',NULL)`, [existing, incoming, A, property, memberA]);
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM maintenance_tickets WHERE id=$1 FOR UPDATE", [existing]);
    let settled = false;
    pending = setMemberActive(admin, memberA, false, true, recipient).then(() => "ok", e => e).finally(() => { settled = true; });
    assert.equal(await waitingOn(blocker, () => settled), true);
    await assert.rejects(updateTicket(admin, incoming, { assigneeMemberId: memberA }), denial);
    await assert.rejects(opsRepairWrite(admin, incoming, { mode: "dispatch", target: "assigned", memberId: memberA }), denial);
    await blocker.query("COMMIT");
    assert.equal(await pending, "ok");
    await assert.rejects(updateTicket(admin, incoming, { assigneeMemberId: memberA }), denial);
    await assert.rejects(opsRepairWrite(admin, incoming, { mode: "dispatch", target: "assigned", memberId: memberA }), denial);
    assert.equal((await db.query("SELECT assigned_member_id FROM maintenance_tickets WHERE id=$1", [existing])).rows[0].assigned_member_id, recipient);
    assert.equal((await db.query("SELECT assigned_member_id FROM maintenance_tickets WHERE id=$1", [incoming])).rows[0].assigned_member_id, null);
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    await pending;
    await blocker.end();
    await db.query("DELETE FROM maintenance_tickets WHERE id=ANY($1::uuid[])", [[existing, incoming]]);
    await db.query("UPDATE org_members SET status='active',role='manager' WHERE id=$1", [memberA]);
  }
});
