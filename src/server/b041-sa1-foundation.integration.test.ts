import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, USERS } from "./ids";

// PLT-34; B-041 S-a1; design r3 §8.1, PR-100 a/a. No feature activation.
// Same disposable clone + seeded owner-client DML fixture path as B-033 foundation.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let db: Client;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
const tables = ["line_identity_owners", "staff_line_bindings", "session_contexts", "account_context_preferences"];
/** B-041 S-a2.4 writes these two (session mint, account switch); the shadow-mode writers are proven in b041-sa2-4-session-context. */
const WRITTEN_SINCE_SA24 = new Set(["session_contexts", "account_context_preferences"]);
const lineage = ["b041_auth_method", "b041_owner_id", "b041_owner_generation"];
const columns: Record<string, string[]> = {
  "app.b033_line_identities": ["owner_id", "provider_namespace"],
  "app.b033_line_flows": ["staff_org_id", "staff_member_id", "staff_binding_generation", ...lineage],
  "app.b033_line_sessions": lineage,
  "public.auth_challenges": [...lineage, "b041_flow_id"],
  "public.audit_log": ["active_role", "context_revision", "session_id", "auth_method", "auth_owner_id", "context_targets"],
};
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
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => { await db.query("BEGIN"); });
test.afterEach(async () => { await db.query("ROLLBACK"); });

async function rejects(sql: string, values: unknown[], code: string, constraint?: string) {
  await db.query("SAVEPOINT invalid_row");
  try {
    await assert.rejects(db.query(sql, values), (e: unknown) => {
      const error = e as { code?: string; constraint?: string };
      assert.equal(error.code, code, sql);
      if (constraint) assert.equal(error.constraint, constraint, sql);
      return true;
    });
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT invalid_row");
    await db.query("RELEASE SAVEPOINT invalid_row");
  }
}

async function fixture() {
  const channel = (await db.query("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0].id;
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona)
    VALUES($1,$2,$3,'tenant') RETURNING id`, [channel, "a".repeat(64), USERS.tenant])).rows[0].id;
  const flow = (await db.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at)
    VALUES($1,'login',$2,'tenant',$1,$1,now()+interval '5 minutes') RETURNING id`, ["b".repeat(64), channel])).rows[0].id;
  const session = (await db.query(`INSERT INTO public.auth_sessions(user_id,token_hash,expires_at)
    VALUES($1,$2,now()+interval '1 hour') RETURNING id`, [USERS.tenant, randomUUID()])).rows[0].id;
  await db.query("INSERT INTO app.b033_line_sessions(session_id,identity_id,flow_id) VALUES($1,$2,$3)", [session, identity, flow]);
  const challenge = (await db.query(`INSERT INTO public.auth_challenges(user_id,purpose,expires_at)
    VALUES($1,'2fa',now()+interval '5 minutes') RETURNING id`, [USERS.tenant])).rows[0].id;
  const audit = (await db.query(`INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action)
    VALUES($1,$2,'tenant','auth_sessions',$3,'insert') RETURNING id`, [ORG_ID, USERS.tenant, session])).rows[0].id;
  return { identity, flow, session, challenge, audit };
}

test("PLT-34 S-a1: empty private RLS foundation; only the S-a2 B041 functions and triggers", async () => {
  for (const name of tables) {
    const table = `app.${name}`;
    assert.deepEqual((await db.query("SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass($1)", [table])).rows,
      [{ relrowsecurity: true }], table);
    // Spec-Change: DESIGN-r3 §5 B-041 S-a2.4 adds the writers of session_contexts (every session mint) and
    // account_context_preferences (the account switch); the S-a1 "no writer" emptiness holds for the other two.
    if (!WRITTEN_SINCE_SA24.has(name)) assert.equal((await db.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n, 0, table);
    assert.equal((await db.query("SELECT count(*)::int n FROM pg_policy WHERE polrelid=$1::regclass", [table])).rows[0].n, 0);
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        assert.equal((await db.query("SELECT has_table_privilege($1,$2,$3) allowed", [role, table, privilege])).rows[0].allowed, false, `${table} ${role} ${privilege}`);
      }
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "REFERENCES"]) {
        assert.equal((await db.query("SELECT has_any_column_privilege($1,$2,$3) allowed", [role, table, privilege])).rows[0].allowed, false);
      }
    }
  }
  // Spec-Change: 20-build/receipts/b041/DESIGN-r3.md §8.2 (r3.1): S-a2.1 adds the lock/cleanup pair;
  // Spec-Change: DESIGN-r3 §3/§5/§8.2 B-041 S-a2.2 adds the two write guards (lock_line_owner and
  // require_active_line_owner carry no b041 prefix; their catalog test is in b041-sa2-2-primitives).
  // Spec-Change: DESIGN-r3 §5 B-041 S-a2.4 adds the three read-only accessors b041_account_grants,
  // b041_bearer_projection and b041_session_context (catalog test in b041-sa2-4-session-context.integration.test.ts).
  for (const [catalog, name, expected] of [["pg_proc", "proname", ["b041_account_grants", "b041_bearer_projection", "b041_lock_principal", "b041_member_status_cleanup", "b041_session_context", "b041_session_context_guard", "b041_staff_binding_guard"]],
    ["pg_trigger", "tgname", ["b041_member_status_cleanup", "b041_session_context_guard", "b041_staff_binding_guard"]]] as const) {
    assert.deepEqual((await db.query(`SELECT ${name}::text AS n FROM ${catalog} WHERE ${name} LIKE '%b041%' ORDER BY 1`)).rows.map(r => r.n), expected);
  }
});

test("PLT-34 S-a1: added legacy columns are nullable, default-free and legacy inserts retain NULL", async () => {
  const f = await fixture();
  const keys = [f.identity, f.flow, f.session, f.challenge, f.audit];
  for (const [index, [table, names]] of Object.entries(columns).entries()) {
    const rows = (await db.query(`SELECT attname,attnotnull,atthasdef FROM pg_attribute
      WHERE attrelid=$1::regclass AND attname=ANY($2::text[]) AND NOT attisdropped ORDER BY attname`, [table, names])).rows;
    assert.deepEqual(rows, [...names].sort().map(attname => ({ attname, attnotnull: false, atthasdef: false })), table);
    const key = table === "app.b033_line_sessions" ? "session_id" : "id";
    assert.deepEqual((await db.query(`SELECT ${names.join(",")} FROM ${table} WHERE ${key}=$1`, [keys[index]])).rows,
      [Object.fromEntries(names.map(name => [name, null]))], table);
  }
  // Spec-Change: DESIGN-r3 §5 B-041 S-a2.4 (session_contexts / account_context_preferences now have writers).
  for (const table of tables.filter(name => !WRITTEN_SINCE_SA24.has(name))) assert.equal((await db.query(`SELECT count(*)::int n FROM app.${table}`)).rows[0].n, 0);
});

test("PLT-34 S-a1: every lineage/member/projection tuple rejects partial values; audit checks preserve independent snapshots", async () => {
  // Spec-Change: DESIGN-r3 §3/§4/§10 B-041 S-a2.5. The challenge and LINE-session lineage guards (BEFORE row
  // triggers) run ahead of CHECK/FK enforcement, so this DDL-shape proof disables them inside its rolled-back
  // transaction, as for the S-a2.2 guards below. The guards are proven in b041-sa2-5-lineage.integration.test.ts.
  await db.query("ALTER TABLE public.auth_challenges DISABLE TRIGGER auth_challenge_lineage_guard");
  await db.query("ALTER TABLE app.b033_line_sessions DISABLE TRIGGER line_session_lineage_guard");
  const f = await fixture();
  const dangling = randomUUID();
  for (const [table, key, id] of [
    ["app.b033_line_flows", "id", f.flow], ["app.b033_line_sessions", "session_id", f.session], ["public.auth_challenges", "id", f.challenge],
  ]) {
    for (const set of ["b041_auth_method='line'", `b041_owner_id='${dangling}'`, "b041_owner_generation=1",
      `b041_auth_method='line',b041_owner_id='${dangling}'`, "b041_auth_method='line',b041_owner_generation=1",
      `b041_owner_id='${dangling}',b041_owner_generation=1`]) {
      await rejects(`UPDATE ${table} SET ${set} WHERE ${key}=$1`, [id], "23514", "b041_lineage_tuple");
    }
    await rejects(`UPDATE ${table} SET b041_auth_method='unknown' WHERE ${key}=$1`, [id], "23514");
    await rejects(`UPDATE ${table} SET b041_auth_method='line',b041_owner_id=$2,b041_owner_generation=0 WHERE ${key}=$1`, [id, dangling], "23514");
    for (const method of ["email", "google"]) await db.query(`UPDATE ${table} SET b041_auth_method=$2 WHERE ${key}=$1`, [id, method]);
    await db.query(`UPDATE ${table} SET b041_auth_method=NULL WHERE ${key}=$1`, [id]);
    await rejects(`UPDATE ${table} SET b041_auth_method='line',b041_owner_id=$2,b041_owner_generation=1 WHERE ${key}=$1`, [id, dangling], "23503");
  }
  for (const set of ["provider_namespace='line'", `owner_id='${dangling}'`])
    await rejects(`UPDATE app.b033_line_identities SET ${set} WHERE id=$1`, [f.identity], "23514", "b041_projection_owner_tuple");
  await rejects("UPDATE app.b033_line_identities SET owner_id=$2,provider_namespace='line' WHERE id=$1", [f.identity, dangling], "23503", "b041_projection_owner_fk");
  const parts = [`staff_org_id='${ORG_ID}'`, `staff_member_id='${dangling}'`, "staff_binding_generation=1"];
  for (let mask = 1; mask < 7; mask++) {
    await rejects(`UPDATE app.b033_line_flows SET ${parts.filter((_, i) => mask & (1 << i)).join(",")} WHERE id=$1`, [f.flow], "23514", "b041_flow_member_tuple");
  }
  await rejects("UPDATE app.b033_line_flows SET staff_org_id=$2,staff_member_id=$3,staff_binding_generation=1 WHERE id=$1", [f.flow, ORG_ID, dangling], "23503", "b041_flow_member_fk");
  await rejects("UPDATE app.b033_line_flows SET staff_org_id=$2,staff_member_id=$3,staff_binding_generation=0 WHERE id=$1", [f.flow, ORG_ID, dangling], "23514");
  await rejects("UPDATE public.auth_challenges SET b041_flow_id=$2 WHERE id=$1", [f.challenge, dangling], "23503");
  await db.query("UPDATE public.auth_challenges SET b041_flow_id=$2 WHERE id=$1", [f.challenge, f.flow]);
  // audit_log is append-only: test by INSERT, never bypass its update guard.
  for (const [column, value] of [["active_role", "unknown"], ["context_revision", 0], ["auth_method", "unknown"], ["context_targets", "[]"]]) {
    await rejects(`INSERT INTO public.audit_log(org_id,actor_user_id,table_name,row_id,action,${column}) VALUES($1,$2,'auth_sessions',$3,'insert',$4)`,
      [ORG_ID, USERS.tenant, f.session, value], "23514");
  }
  await db.query(`INSERT INTO public.audit_log(org_id,actor_user_id,table_name,row_id,action,active_role,context_revision,session_id,auth_method,auth_owner_id,context_targets)
    VALUES($1,$2,'auth_sessions',$3,'insert','account',1,$4,'line',$4,'{}')`, [ORG_ID, USERS.tenant, f.session, dangling]);
});

test("PLT-34 S-a1: new-table CHECKs and every foundation FK enforce the designed shape", async () => {
  // Spec-Change: DESIGN-r3 §3/§5 B-041 S-a2.2. BEFORE row guards run ahead of CHECK/FK
  // enforcement, so this DDL-shape proof disables them inside its rolled-back
  // transaction. The guards are proven in b041-sa2-2-primitives.integration.test.ts.
  await db.query("ALTER TABLE app.staff_line_bindings DISABLE TRIGGER b041_staff_binding_guard");
  await db.query("ALTER TABLE app.session_contexts DISABLE TRIGGER b041_session_context_guard");
  // Spec-Change: DESIGN-r3 §3/§4/§10 B-041 S-a2.5: likewise the challenge and LINE-session lineage guards.
  await db.query("ALTER TABLE public.auth_challenges DISABLE TRIGGER auth_challenge_lineage_guard");
  await db.query("ALTER TABLE app.b033_line_sessions DISABLE TRIGGER line_session_lineage_guard");
  const f = await fixture();
  const member = (await db.query("SELECT id FROM public.org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, USERS.admin])).rows[0].id;
  const owner = (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id)
    VALUES('line',$1,'v1',$2,$2) RETURNING id`, ["a".repeat(64), USERS.tenant])).rows[0].id;
  await db.query(`INSERT INTO app.staff_line_bindings(org_id,member_id,user_id,owner_id) VALUES($1,$2,$3,$4)`, [ORG_ID, member, USERS.tenant, owner]);
  // Member/user equality belongs to S-a2, not an invented S-a1 constraint.
  await db.query(`INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,member_id,auth_method,owner_id,owner_generation)
    VALUES($1,$2,'staff',$3,'live',$4,'line',$5,1)`, [f.session, USERS.tenant, ORG_ID, member, owner]);
  await db.query("INSERT INTO app.account_context_preferences(user_id,active_role,org_id) VALUES($1,'tenant',$2)", [USERS.tenant, ORG_ID]);
  await db.query("UPDATE app.b033_line_identities SET owner_id=$2,provider_namespace='line' WHERE id=$1", [f.identity, owner]);
  await db.query("UPDATE app.b033_line_flows SET staff_org_id=$2,staff_member_id=$3,staff_binding_generation=1 WHERE id=$1", [f.flow, ORG_ID, member]);
  for (const [table, key, id] of [["app.b033_line_flows", "id", f.flow], ["app.b033_line_sessions", "session_id", f.session], ["public.auth_challenges", "id", f.challenge]]) {
    await db.query(`UPDATE ${table} SET b041_auth_method='line',b041_owner_id=$2,b041_owner_generation=1 WHERE ${key}=$1`, [id, owner]);
  }
  const checks: [string, string, unknown, string[]][] = [
    ["line_identity_owners", "id", owner, ["provider_namespace=''", "provider_user_hash='bad'", "hash_version=''", "state='bad'", "generation=0",
      `live_user_id='${USERS.admin}'`, "live_user_id=NULL", "retired_at=now()", "released_at=now()", "state='retired'", "state='released',retired_at=now()"]],
    ["staff_line_bindings", "member_id", member, ["state='bad'", "generation=0", "replacement_token_hash='bad'", `replacement_token_hash='${"c".repeat(64)}'`,
      "replacement_expires_at=now()", "notice_opt_in=true"]],
    ["session_contexts", "session_id", f.session, ["active_role='bad'", "environment='bad'", "revision=0", "auth_method='bad'", "owner_generation=0",
      "custom_role_revision=0", "member_id=NULL", "active_role='tenant'", "owner_id=NULL", "owner_generation=NULL", "auth_method='email'"]],
    ["account_context_preferences", "user_id", USERS.tenant, ["active_role='bad'"]],
  ];
  for (const [table, key, id, mutations] of checks) for (const set of mutations) {
    await rejects(`UPDATE app.${table} SET ${set} WHERE ${key}=$1`, [id], "23514");
  }
  // Exercise every FK on the four new tables, using catalog names rather than
  // guessing PostgreSQL's generated (possibly truncated) constraint names.
  const fks = (await db.query(`SELECT c.conname,c.conrelid::regclass::text AS relation,
      array_agg(a.attname::text ORDER BY k.ord) AS columns
    FROM pg_constraint c CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
    JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum
    WHERE c.contype='f' AND c.conrelid=ANY($1::regclass[])
    GROUP BY c.oid`, [tables.map(t => `app.${t}`)])).rows as { conname: string; relation: string; columns: string[] }[];
  assert.equal(fks.length, 14, "all 14 new-table foreign keys are exercised");
  for (const fk of fks) {
    const table = fk.relation.replace(/^app\./, "");
    const row = checks.find(item => item[0] === table)!;
    const [column] = fk.columns;
    const missing = randomUUID();
    // Keep CHECKs satisfied so the failure must come from this particular FK.
    let set = `${column}=$2`;
    let targetId = row[2];
    if (table === "line_identity_owners") {
      targetId = (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,live_user_id)
        VALUES('isolated',$1,'v1',$2,$2) RETURNING id`, ["e".repeat(64), USERS.tenant])).rows[0].id;
      set += ",principal_snapshot=$2";
    }
    if (table === "staff_line_bindings" && column === "user_id") {
      const historical = (await db.query(`INSERT INTO app.line_identity_owners(provider_namespace,provider_user_hash,hash_version,principal_snapshot,state,retired_at)
        VALUES('historical',$1,'v1',$2,'retired',now()) RETURNING id`, ["f".repeat(64), missing])).rows[0].id;
      set += `,owner_id='${historical}'`;
    }
    // org_id participates in both direct and member FKs. A nonexistent org may
    // hit either; use NULL member for a tenant context when testing the direct FK.
    if (table === "session_contexts" && fk.columns.length === 1 && column === "org_id") set += ",active_role='tenant',member_id=NULL";
    if (fk.columns.length === 2 && fk.columns[1] === "member_id") set = "member_id=$2";
    await rejects(`UPDATE app.${table} SET ${set} WHERE ${row[1]}=$1`, [targetId, missing], "23503",
      table === "staff_line_bindings" && column === "org_id" ? undefined : fk.conname);
  }
  // Successful optional values and state shapes; retirement preserves history.
  await db.query("UPDATE app.staff_line_bindings SET replacement_token_hash=$1,replacement_expires_at=now()+interval '7 days',consent_at=now(),notice_opt_in=true", ["d".repeat(64)]);
  await db.query("UPDATE app.session_contexts SET active_role='tenant',member_id=NULL,auth_method='email',owner_id=NULL,owner_generation=NULL,custom_role_revision=1");
  await db.query("UPDATE app.line_identity_owners SET state='retired',retired_at=now()");
  await db.query("UPDATE app.line_identity_owners SET state='released',released_at=now(),live_user_id=NULL");
});
