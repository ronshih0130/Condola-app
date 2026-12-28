import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// PLT-34; B-041 S-a2.2; design r3 §3 (one lock and DB ownership enforcement), §5
// (session context), §8.2, §9 (S-a2 gates), §10 (ownership/lifecycle proofs).
// INERT primitives: nothing existing calls them. S-a1 table fixtures are written
// directly as the test DB owner, as b041-sa1-foundation does. No outbound.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const U = USERS.manager, OTHER = USERS.accountant, A = ORG_ID, B = ORG2_ID;
let memberA = "", otherMemberA = "", leaseA = { id: "", unit: "" }, otherUnitA = "", unitB = "";
const hex = () => randomBytes(32).toString("hex");
const SEED = 41;
const keyText = (provider: string, hash: string) => `b041-line-owner/v1/${provider.length}:${provider}/${hash.length}:${hash}`;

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
  const member = async (org: string, user: string) => (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [org, user])).rows[0].id as string;
  memberA = await member(A, U); otherMemberA = await member(A, OTHER);
  const lease = (await db.query("SELECT id,unit_id FROM leases WHERE org_id=$1 ORDER BY id LIMIT 1", [A])).rows[0];
  leaseA = { id: lease.id, unit: lease.unit_id };
  otherUnitA = (await db.query("SELECT id FROM units WHERE org_id=$1 AND id<>$2 ORDER BY id LIMIT 1", [A, leaseA.unit])).rows[0].id;
  unitB = (await db.query("SELECT id FROM units WHERE org_id=$1 ORDER BY id LIMIT 1", [B])).rows[0].id;
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => {
  // B-041 S-a2.5 fixtures give LINE projections an owner lineage (owner FK RESTRICT): clear them first.
  await db.query("DELETE FROM app.session_contexts; DELETE FROM app.staff_line_bindings; DELETE FROM app.b033_line_sessions WHERE b041_owner_id IS NOT NULL; DELETE FROM app.line_identity_owners");
  await db.query("UPDATE org_members SET status='active' WHERE id=ANY($1::uuid[])", [[memberA, otherMemberA]]);
});

async function rejects(sql: string, args: unknown[], code: string, connection = db) {
  await connection.query("BEGIN");
  try {
    await assert.rejects(connection.query(sql, args), (e: unknown) => { assert.equal((e as { code?: string }).code, code, `${sql} ${String(e)}`); return true; });
  } finally { await connection.query("ROLLBACK"); }
}
async function owner(user: string, state: "active" | "retired" = "active", provider = "line") {
  return (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id,state,retired_at)
    VALUES($1,$2,'v1',$3,$3,$4,CASE WHEN $4='retired' THEN now() END) RETURNING id,provider_user_hash hash`, [provider, hex(), user, state])).rows[0] as { id: string; hash: string };
}
async function authSession(user: string, revoked = false) {
  return (await db.query(`INSERT INTO auth_sessions(user_id,token_hash,expires_at,revoked_at) VALUES($1,$2,now()+interval '1 day',CASE WHEN $3 THEN now() END) RETURNING id`,
    [user, randomUUID(), revoked])).rows[0].id as string;
}
/**
 * Spec-Change: DESIGN-r3 §3/§4/§10 B-041 S-a2.5: a LINE context now needs its session's LINE projection at the same
 * owner lineage (app.b041_session_context_guard). A session with that projection, for the positive LINE row below.
 */
async function lineSession(user: string, o: { id: string; hash: string }, generation = 1) {
  const session = await authSession(user);
  const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona)
    VALUES($1,$2,$3,'tenant') RETURNING id`, [channel, o.hash, user])).rows[0].id;
  const flow = (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at)
    VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes') RETURNING id`, [hex(), channel])).rows[0].id;
  await db.query(`INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id,b041_auth_method,b041_owner_id,b041_owner_generation)
    VALUES($1,$2,$3,'line',$4,$5)`, [session, identity, flow, o.id, generation]);
  return session;
}
const contextSql = `INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,member_id,unit_id,lease_id,auth_method,owner_id,owner_generation)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`;
type Ctx = { session?: string; user?: string; role?: string; org?: string; env?: string; member?: string | null; unit?: string | null; lease?: string | null; method?: string; owner?: string | null; generation?: number | null };
async function contextArgs(c: Ctx) {
  return [c.session ?? await authSession(c.user ?? U), c.user ?? U, c.role ?? "staff", c.org ?? A, c.env ?? "live",
    c.member === undefined ? memberA : c.member, c.unit ?? null, c.lease ?? null, c.method ?? "email", c.owner ?? null, c.generation ?? null];
}
async function connect() { const c = new Client({ connectionString: clone!.url }); await c.connect(); return c; }
async function blocked(waiter: Client, settled: () => boolean) {
  const pid = (waiter as Client & { processID: number }).processID;
  for (let i = 0; i < 300; i++) {
    if (settled()) return false;
    if ((await db.query("SELECT cardinality(pg_blocking_pids($1))>0 b", [pid])).rows[0].b) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

test("B-041 S-a2.2 catalog: pinned definer primitives, service-only EXECUTE, guard triggers, seeded OFF flags, no callers", async () => {
  const functions = (await db.query(`SELECT p.proname,p.prosecdef,p.proconfig,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE x.grantee=0 AND x.privilege_type='EXECUTE') public_exec,
      has_function_privilege('anon',p.oid,'EXECUTE') anon_exec,has_function_privilege('authenticated',p.oid,'EXECUTE') auth_exec,
      has_function_privilege('service_role',p.oid,'EXECUTE') service_exec
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='app' AND p.proname IN ('lock_line_owner','line_owner_lock_key','require_active_line_owner','b041_staff_binding_guard','b041_session_context_guard') ORDER BY p.proname`)).rows;
  assert.deepEqual(functions.map(f => [f.proname, f.service_exec]), [
    ["b041_session_context_guard", false], ["b041_staff_binding_guard", false], ["line_owner_lock_key", true], ["lock_line_owner", true], ["require_active_line_owner", true]]);
  for (const f of functions) {
    assert.equal(f.prosecdef, true, f.proname);
    assert.ok(f.proconfig.some((c: string) => /^search_path=pg_catalog, ?pg_temp$/.test(c)), f.proname);
    // The pure key function takes no lock; every locking function bounds its waits.
    if (f.proname !== "line_owner_lock_key") assert.ok(f.proconfig.includes("lock_timeout=3s"), f.proname);
    assert.deepEqual([f.public_exec, f.anon_exec, f.auth_exec], [false, false, false], f.proname);
  }
  const triggers = (await db.query(`SELECT tgname,tgrelid::regclass::text rel,tgtype::int,tgenabled,tgfoid::regproc::text fn FROM pg_trigger
    WHERE NOT tgisinternal AND tgrelid IN ('app.staff_line_bindings'::regclass,'app.session_contexts'::regclass) ORDER BY tgname`)).rows;
  assert.deepEqual(triggers, [
    { tgname: "b041_session_context_guard", rel: "app.session_contexts", tgtype: 1 | 2 | 4 | 16, tgenabled: "O", fn: "app.b041_session_context_guard" },
    { tgname: "b041_staff_binding_guard", rel: "app.staff_line_bindings", tgtype: 1 | 2 | 4 | 16, tgenabled: "O", fn: "app.b041_staff_binding_guard" }]);
  assert.deepEqual((await db.query("SELECT key,value FROM platform_settings WHERE key LIKE 'multi_login_%' ORDER BY key")).rows, [
    { key: "multi_login_context", value: { enabled: false, allowed_org_ids: [] } }, { key: "multi_login_methods", value: { enabled: false, allowed_org_ids: [] } }]);
  // S-a2.2 was inert; S-a2.3 adds exactly the callers pinned below.
  const users = (await db.query(`SELECT p.proname,
      p.prosrc LIKE '%require_active_line_owner%' calls_require,p.prosrc LIKE '%lock_line_owner(%' calls_lock,p.prosrc LIKE '%line_owner_lock_key(%' calls_key
    FROM pg_proc p WHERE (p.prosrc LIKE '%require_active_line_owner%' OR p.prosrc LIKE '%lock_line_owner(%' OR p.prosrc LIKE '%line_owner_lock_key(%') ORDER BY 1`)).rows;
  // Spec-Change: B-041 S-a2.3 (DESIGN-r3 §3/§8.2) wires the existing LINE writers to the canonical lock and,
  // through app.line_owner_gate only, to require_active_line_owner.
  // Spec-Change: B-041 S-a2.5 (DESIGN-r3 §3/§4/§10): the two lineage guards take the canonical lock (INSERT waits,
  // the line-session guard's UPDATE uses the NOWAIT key form); their own catalog test is in b041-sa2-5-lineage.
  assert.deepEqual(users, [
    { proname: "auth_challenge_lineage_guard", calls_require: false, calls_lock: true, calls_key: false },
    { proname: "b033_liff_remember", calls_require: false, calls_lock: true, calls_key: false },
    { proname: "b033_link", calls_require: false, calls_lock: true, calls_key: false },
    { proname: "b041_staff_binding_guard", calls_require: false, calls_lock: true, calls_key: true },
    { proname: "b101_match", calls_require: false, calls_lock: true, calls_key: false },
    { proname: "b101_review", calls_require: false, calls_lock: true, calls_key: false },
    // B-137 option A: recipient capture uses the same canonical owner lock.
    { proname: "b137_recipient_save", calls_require: false, calls_lock: true, calls_key: false },
    // Spec-Change: PLT-55 — the friendship answer is written under the same canonical owner lock.
    { proname: "line_friend_write", calls_require: false, calls_lock: true, calls_key: false },
    { proname: "line_link_owner_guard", calls_require: false, calls_lock: true, calls_key: true },
    { proname: "line_owner_gate", calls_require: true, calls_lock: false, calls_key: false },
    { proname: "line_session_lineage_guard", calls_require: false, calls_lock: true, calls_key: true },
    { proname: "lock_line_owner", calls_require: false, calls_lock: false, calls_key: true },
    { proname: "require_active_line_owner", calls_require: false, calls_lock: true, calls_key: false },
    // Spec-Change: VEN-33-AC7, cancelling a vendor's connection takes the same lock before it ends the connection and its sessions.
    { proname: "ven33_cancel", calls_require: false, calls_lock: true, calls_key: false }]);
  const root = new URL("../..", import.meta.url).pathname;
  const files = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
  const callers = files("src").filter(p => !/\.test\.tsx?$/.test(p) && /lock_line_owner|require_active_line_owner|staff_line_bindings|session_contexts/.test(readFileSync(join(root, p), "utf8"))).sort();
  // Spec-Change: B-041 S-a2.3: ordinary LINE sign-in and the two vendor LINE server paths take the canonical lock.
  // Spec-Change: B-041 S-a2.4 (DESIGN-r3 §5): the session-mint context writer and the account switch endpoints read
  // or write app.session_contexts (the tx()/svc projection reads it only through app.b041_bearer_projection).
  // Spec-Change: B-041 S-a2.5 (DESIGN-r3 §4 "MFA lineage", §10): MFA completion takes the canonical provider lock for a
  // LINE challenge (auth.ts completeSecondFactor).
  // PLT-59 AC0/AC8: takes the same lock_line_owner serialization as login-link.ts and reads staff_line_bindings read-only for the CoS guard; writes no B-041 table.
  assert.deepEqual(callers, ["src/server/auth.ts", "src/server/b041-account-context.ts", "src/server/b041-session-context.ts",
    "src/server/line/invite-join.ts", "src/server/line/login-link.ts", "src/server/line/vendor-job-routes.ts", "src/server/line/vendor-scope.ts", "src/server/line/webhook.ts"]);
});

test("lock_line_owner: versioned length-delimited key with seed 41 is stable, distinct per provider/hash, and serializes holders", async () => {
  const h1 = hex(), h2 = hex();
  const pairs: [string, string][] = [["line", h1], ["line", h2], ["line2", h1], ["l", h1]];
  const c1 = await connect(), c2 = await connect();
  try {
    await c1.query("BEGIN");
    const keys: string[] = [];
    for (const [provider, hash] of pairs) {
      await c1.query("SELECT app.lock_line_owner($1,$2)", [provider, hash]);
      await c1.query("SELECT app.lock_line_owner($1,$2)", [provider, hash]); // re-entrant, same key
      const pinned = (await db.query("SELECT hashtextextended($1,$2)::text k,app.line_owner_lock_key($3,$4)::text f", [keyText(provider, hash), SEED, provider, hash])).rows[0];
      assert.equal(pinned.f, pinned.k, "key function matches the pinned v1 formula");
      keys.push(pinned.k);
    }
    // Sorted here and not by the database: where its language rules skip the minus sign, the same numbers come in another order.
    const held = (await db.query(`SELECT ((classid::bigint<<32)|objid::bigint)::text k FROM pg_locks
      WHERE locktype='advisory' AND objsubid=1 AND pid=$1`, [(c1 as Client & { processID: number }).processID])).rows.map(r => r.k).sort();
    assert.deepEqual(held, [...keys].sort(), "one advisory lock per provider/hash, at the pinned v1 key");
    assert.equal(new Set(keys).size, pairs.length, "distinct per provider/hash");
    for (const key of keys) assert.equal((await c2.query("SELECT pg_try_advisory_xact_lock($1::bigint) got", [key])).rows[0].got, false);
    // A different identity is independent; the same one waits (bounded 3s inside the helper).
    await c2.query("BEGIN");
    await c2.query("SELECT app.lock_line_owner('line',$1)", [hex()]);
    await assert.rejects(c2.query("SELECT app.lock_line_owner('line',$1)", [h1]), (e: unknown) => (e as { code?: string }).code === "55P03");
    await c2.query("ROLLBACK");
  } finally { await c1.query("ROLLBACK"); await c1.end(); await c2.end(); }
  for (const [provider, hash] of [["", h1], ["line", "A".repeat(64)], ["line", "a".repeat(63)], [null, h1], ["line", null]] as const) {
    await rejects("SELECT app.lock_line_owner($1,$2)", [provider, hash], "22023");
    await rejects("SELECT app.line_owner_lock_key($1,$2)", [provider, hash], "22023");
  }
});

test("require_active_line_owner: exact principal, active state and proof generation; one opaque P0033 otherwise", async () => {
  const live = await owner(U), retired = await owner(U, "retired");
  assert.equal((await db.query("SELECT app.require_active_line_owner('line',$1,$2,1) id", [live.hash, U])).rows[0].id, live.id);
  // service_role EXECUTE is pinned by the catalog test (has_function_privilege); no role switch here.
  for (const [hash, user, generation] of [[live.hash, OTHER, 1], [live.hash, U, 2], [live.hash, U, null], [live.hash, null, 1], [retired.hash, U, 1], [hex(), U, 1]] as const) {
    await rejects("SELECT app.require_active_line_owner('line',$1,$2,$3)", [hash, user, generation], "P0033");
  }
  await rejects("SELECT app.require_active_line_owner('other',$1,$2,1)", [live.hash, U], "P0033");
});

test("staff binding guard: wrong org, wrong user, inactive member, mismatched or retired owner and scope change are rejected; valid rows pass", async () => {
  const o = await owner(U), otherOwner = await owner(OTHER), retired = await owner(U, "retired");
  const insert = "INSERT INTO app.staff_line_bindings(org_id,member_id,user_id,owner_id) VALUES($1,$2,$3,$4)";
  await rejects(insert, [B, memberA, U, o.id], "42501");                 // wrong org for the member
  await rejects(insert, [A, otherMemberA, U, o.id], "42501");            // member belongs to another user
  await rejects(insert, [A, memberA, U, otherOwner.id], "P0033");        // owner of a different principal
  await rejects(insert, [A, memberA, U, retired.id], "P0033");           // retired owner
  await rejects(insert, [A, memberA, U, randomUUID()], "P0033");         // missing owner
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  await rejects(insert, [A, memberA, U, o.id], "42501");                 // inactive member
  await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberA]);
  await db.query(insert, [A, memberA, U, o.id]);                         // valid
  await db.query("UPDATE app.staff_line_bindings SET state='replacement_pending',generation=2 WHERE member_id=$1", [memberA]);
  await rejects("UPDATE app.staff_line_bindings SET member_id=$2 WHERE member_id=$1", [memberA, otherMemberA], "42501");
  await rejects("UPDATE app.staff_line_bindings SET owner_id=$2 WHERE member_id=$1", [memberA, retired.id], "P0033");
  await db.query("UPDATE app.line_identity_owners SET state='retired',retired_at=now() WHERE id=$1", [o.id]);
  await rejects("UPDATE app.staff_line_bindings SET state='linked' WHERE member_id=$1", [memberA], "P0033");
  assert.deepEqual((await db.query("SELECT state,generation::int FROM app.staff_line_bindings WHERE member_id=$1", [memberA])).rows, [{ state: "replacement_pending", generation: 2 }]);
});

test("staff binding guard order: member row then principal; a concurrent suspension waits for it and then cleans the binding", async () => {
  const o = await owner(U);
  const holder = await connect(), writer = await connect(), suspender = await connect();
  try {
    // The guard waits on the principal (member row already share-locked).
    await holder.query("BEGIN"); await holder.query("SELECT 1 FROM auth.users WHERE id=$1 FOR UPDATE", [U]);
    await writer.query("BEGIN");
    let settled = false;
    const inserting = writer.query("INSERT INTO app.staff_line_bindings(org_id,member_id,user_id,owner_id) VALUES($1,$2,$3,$4)", [A, memberA, U, o.id])
      .finally(() => { settled = true; });
    assert.equal(await blocked(writer, () => settled), true, "binding guard waits on the principal lock");
    // While it waits on the principal it already holds the member row (member first).
    await rejects("SELECT 1 FROM org_members WHERE id=$1 FOR UPDATE NOWAIT", [memberA], "55P03", suspender);
    await holder.query("ROLLBACK");
    await inserting;
    // Suspension (member row, then principal) waits for the binding writer's member share lock.
    let suspended = false;
    const suspending = suspender.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]).finally(() => { suspended = true; });
    assert.equal(await blocked(suspender, () => suspended), true, "suspension waits for the binding writer");
    await writer.query("COMMIT");
    await suspending;
    assert.equal((await db.query("SELECT count(*)::int n FROM app.staff_line_bindings WHERE member_id=$1", [memberA])).rows[0].n, 0);
  } finally {
    for (const c of [holder, writer, suspender]) { await c.query("ROLLBACK").catch(() => undefined); await c.end(); }
  }
});

test("session context guard: inconsistent rows are rejected; consistent staff/tenant/owner/vendor/LINE rows and revocation pass", async () => {
  const o = await owner(U), otherOwner = await owner(OTHER);
  const bad: [string, Ctx, string][] = [
    ["session of another user", { session: await authSession(OTHER) }, "42501"],
    ["revoked session", { session: await authSession(U, true) }, "42501"],
    ["environment mismatch", { env: "sandbox" }, "42501"],
    ["staff member of another user", { member: otherMemberA }, "42501"],
    ["staff with a unit", { unit: leaseA.unit }, "42501"],
    ["vendor with a lease", { role: "vendor", member: null, lease: leaseA.id }, "42501"],
    ["unit from another org", { role: "tenant", member: null, unit: unitB }, "42501"],
    ["lease not on the unit", { role: "tenant", member: null, unit: otherUnitA, lease: leaseA.id }, "42501"],
    ["lease from another org", { role: "tenant", member: null, org: B, lease: leaseA.id }, "42501"],
    ["LINE owner of another principal", { method: "line", owner: otherOwner.id, generation: 1 }, "P0033"],
    ["LINE stale owner generation", { method: "line", owner: o.id, generation: 2 }, "P0033"],
  ];
  for (const [label, c, code] of bad) {
    await db.query("BEGIN");
    try {
      await assert.rejects(db.query(contextSql, await contextArgs(c)), (e: unknown) => { assert.equal((e as { code?: string }).code, code, label); return true; });
    } finally { await db.query("ROLLBACK"); }
  }
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]);
  await rejects(contextSql, await contextArgs({}), "42501"); // inactive staff member
  await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberA]);
  const staff = await authSession(U);
  for (const c of [{ session: staff }, { role: "tenant", member: null, unit: leaseA.unit, lease: leaseA.id }, { role: "owner", member: null, unit: otherUnitA },
    { role: "vendor", member: null }, { method: "line", owner: o.id, generation: 1, session: await lineSession(U, o) }, { role: "tenant", member: null, org: B }] as Ctx[]) {
    await db.query(contextSql, await contextArgs(c));
  }
  assert.equal((await db.query("SELECT count(*)::int n FROM app.session_contexts")).rows[0].n, 6);
  for (const set of ["org_id='" + B + "'", "active_role='tenant',member_id=NULL", "environment='sandbox'", "user_id='" + OTHER + "'", "auth_method='google'"]) {
    await rejects(`UPDATE app.session_contexts SET ${set},revision=revision+1 WHERE session_id=$1`, [staff], "42501");
  }
  await rejects("UPDATE app.session_contexts SET effective_role='admin' WHERE session_id=$1", [staff], "42501"); // revision must increase
  await db.query("UPDATE app.session_contexts SET effective_role='admin',revision=revision+1 WHERE session_id=$1", [staff]);
  await db.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]); // S-a2.1 trigger revokes the staff contexts
  assert.deepEqual((await db.query("SELECT revoked_at IS NOT NULL revoked,revision::int FROM app.session_contexts WHERE session_id=$1", [staff])).rows,
    [{ revoked: true, revision: 3 }]);
  await rejects("UPDATE app.session_contexts SET revoked_at=NULL,revision=revision+1 WHERE session_id=$1", [staff], "42501"); // revoked is final
  await db.query("UPDATE org_members SET status='active' WHERE id=$1", [memberA]);
  await rejects("UPDATE app.session_contexts SET revoked_at=NULL,revision=revision+1 WHERE session_id=$1", [staff], "42501");
});

// Row-held rule (Codex S-a2.2 r1 BLOCKING): an UPDATE locks its binding/context row before the
// guard runs, while suspension goes member -> principal -> binding/context row. The guard must
// not wait on the member: on 2ae1e3e5 this cycle deadlocks (40P01); now the UPDATE fails at once
// with 55P03, leaves nothing behind, and the suspension completes.
for (const target of ["binding generation", "context revision"] as const) {
  test(`row-held rule: ${target} UPDATE against a suspension holding the member row never deadlocks`, async t => {
    const o = await owner(U);
    const staff = await authSession(U);
    if (target === "binding generation") await db.query("INSERT INTO app.staff_line_bindings(org_id,member_id,user_id,owner_id) VALUES($1,$2,$3,$4)", [A, memberA, U, o.id]);
    else await db.query(contextSql, await contextArgs({ session: staff }));
    const suspender = await connect(), writer = await connect();
    let wrote: unknown, suspended: unknown, writerSettled = false, elapsed = 0;
    try {
      await suspender.query("BEGIN");
      await suspender.query("SELECT 1 FROM org_members WHERE id=$1 FOR UPDATE", [memberA]);
      await writer.query("BEGIN");
      const started = Date.now();
      const writing = (target === "binding generation"
        ? writer.query("UPDATE app.staff_line_bindings SET generation=generation+1 WHERE member_id=$1", [memberA])
        : writer.query("UPDATE app.session_contexts SET revision=revision+1 WHERE session_id=$1", [staff]))
        .then(() => "ok", (e: unknown) => e).finally(() => { writerSettled = true; elapsed = Date.now() - started; });
      await blocked(writer, () => writerSettled); // 2ae1e3e5: the guard waits on the member row
      const suspending = suspender.query("UPDATE org_members SET status='suspended' WHERE id=$1", [memberA]).then(() => "ok", (e: unknown) => e);
      wrote = await writing;
      await writer.query("ROLLBACK");
      suspended = await suspending;
      await suspender.query(suspended === "ok" ? "COMMIT" : "ROLLBACK");
    } finally {
      for (const c of [suspender, writer]) { await c.query("ROLLBACK").catch(() => undefined); await c.end(); }
    }
    const code = (e: unknown) => e === "ok" ? "ok" : (e as { code?: string }).code;
    t.diagnostic(`writer=${String(code(wrote))} after ${elapsed}ms, suspension=${String(code(suspended))}`);
    assert.ok(code(wrote) !== "40P01" && code(suspended) !== "40P01", `deadlock (40P01): writer=${String(wrote)} suspension=${String(suspended)}`);
    assert.equal(code(wrote), "55P03", String(wrote));
    assert.ok(elapsed < 1000, `writer failed promptly (${elapsed}ms), not after a lock timeout`);
    assert.equal(suspended, "ok", String(suspended));
    assert.equal((await db.query("SELECT status::text FROM org_members WHERE id=$1", [memberA])).rows[0].status, "suspended");
    // No partial state: the failed writer's change is gone and the cleanup ran exactly once.
    assert.equal((await db.query("SELECT count(*)::int n FROM app.staff_line_bindings WHERE member_id=$1", [memberA])).rows[0].n, 0);
    if (target === "context revision") {
      assert.deepEqual((await db.query("SELECT revoked_at IS NOT NULL revoked,revision::int FROM app.session_contexts WHERE session_id=$1", [staff])).rows,
        [{ revoked: true, revision: 2 }]);
    }
  });
}

test("row-held rule: a writer that takes member then principal before its UPDATE succeeds; the guard only re-enters", async () => {
  const o = await owner(U);
  const staff = await authSession(U);
  await db.query("INSERT INTO app.staff_line_bindings(org_id,member_id,user_id,owner_id) VALUES($1,$2,$3,$4)", [A, memberA, U, o.id]);
  await db.query(contextSql, await contextArgs({ session: staff }));
  await db.query("BEGIN");
  try {
    await db.query("SELECT app.lock_line_owner('line',$1)", [o.hash]);
    await db.query("SELECT 1 FROM org_members WHERE id=$1 FOR UPDATE", [memberA]);
    await db.query("SELECT app.b041_lock_principal($1)", [U]);
    await db.query("UPDATE app.staff_line_bindings SET generation=generation+1 WHERE member_id=$1", [memberA]);
    await db.query("UPDATE app.session_contexts SET revision=revision+1 WHERE session_id=$1", [staff]);
    await db.query("COMMIT");
  } catch (e) { await db.query("ROLLBACK"); throw e; }
  assert.equal((await db.query("SELECT generation::int g FROM app.staff_line_bindings WHERE member_id=$1", [memberA])).rows[0].g, 2);
  assert.equal((await db.query("SELECT revision::int r FROM app.session_contexts WHERE session_id=$1", [staff])).rows[0].r, 2);
});
