import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { SESSION_COOKIE_NAME } from "./db";
import { FlowError } from "./errors";
import { asApiRole } from "./esign/line-source-guard.test";
import { txForSession } from "./org-guard";
import { organizations, sql, withRls } from "./rls-drizzle";
import { sessionTokenHash } from "./session";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

function manager(): Session {
  const userId = randomUUID(), orgId = randomUUID();
  return {
    userId, orgId, liveOrgId: orgId, sessionId: randomUUID(),
    name: "Synthetic manager", email: `${userId}@example.test`, kind: "staff", role: "manager",
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
  };
}

// Committed owner fixtures as in org-isolation, plus a B-041 staff context.
async function seedManager(db: Client, session: Session, timezone: string) {
  const { userId, orgId, sessionId, email } = session;
  const cookie = randomUUID();
  await db.query("INSERT INTO auth.users(id,email) VALUES($1,$2)", [userId, email]);
  await db.query(`INSERT INTO organizations(id,name,country_code,default_currency,timezone)
    VALUES($1,$2,'TW','TWD',$3)`, [orgId, orgId, timezone]);
  const member = await db.query(`INSERT INTO org_members(org_id,user_id,role,status)
    VALUES($1,$2,'manager','active') RETURNING id`, [orgId, userId]);
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
    VALUES($1,$2,$3,now()+interval '1 hour')`, [sessionId, userId, sessionTokenHash(cookie)]);
  const context = await db.query<{ revision: string }>(`INSERT INTO app.session_contexts
    (session_id,user_id,active_role,org_id,environment,member_id,auth_method)
    VALUES($1,$2,'staff',$3,'live',$4,'email') RETURNING revision::text`,
    [sessionId, userId, orgId, member.rows[0].id]);
  return { session, cookie, timezone, revision: context.rows[0].revision };
}

test("0C: missing identity or scope is refused before opening a connection", async t => {
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected connect"); });
  const unscoped = { ...manager(), orgId: "" };
  const forbidden = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
  assert.throws(() => txForSession(unscoped, async () => 1), forbidden);
  for (const invalid of [null, unscoped, { ...manager(), userId: "" }, { ...manager(), sessionId: "" }]) {
    await assert.rejects(withRls(invalid as Session, "props.view", async () => 1), forbidden);
  }
  assert.equal(connect.mock.callCount(), 0);
});

test("0C: RLS isolates two managers, matches raw tx reads and denies anon", async t => {
  disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  const owner = new Client({ connectionString: process.env.DATABASE_URL });
  const a = manager(), b = manager();
  await owner.connect();
  try {
    const fixtures = [await seedManager(owner, a, "Asia/Taipei"), await seedManager(owner, b, "Asia/Tokyo")];
    const members = await owner.query(`SELECT 1 FROM org_members WHERE status='active' AND role='manager'
      AND ((org_id=$1 AND user_id=$2) OR (org_id=$3 AND user_id=$4))`, [a.orgId, a.userId, b.orgId, b.userId]);
    assert.equal(members.rowCount, 2);

    let cookie = "";
    t.mock.method(nextHeaders, "cookies", async () => ({
      get: (name: string) => name === SESSION_COOKIE_NAME ? { value: cookie } : undefined,
    }));
    // Test-only access to the actual connection. Never expose it on RlsTx.
    const connects = t.mock.method(Client.prototype, "connect");
    function currentClient() {
      const client = connects.mock.calls.at(-1)?.this;
      assert.ok(client instanceof Client);
      return client;
    }
    // Probe the direct connection after COMMIT/ROLLBACK, just before db.ts closes it.
    const end: () => Promise<void> = Client.prototype.end;
    const cleaned = new Set<Client>();
    t.mock.method(Client.prototype, "end", async function (this: Client) {
      if (this === owner) return end.call(this);
      try {
        const reset = await this.query(`SELECT current_user = session_user AS restored,
          NOT EXISTS (
            SELECT 1 FROM unnest(ARRAY['request.jwt.claim.sub','request.jwt.claim.role',
              'app.active_org_id','app.env','app.session_id','app.context_revision','app.b120_env_v2','app.line_switch']) AS s(setting)
            WHERE nullif(current_setting(s.setting, true), '') IS NOT NULL
          ) AS cleared`);
        assert.deepEqual(reset.rows, [{ restored: true, cleared: true }]);
        cleaned.add(this);
      } finally {
        await end.call(this);
      }
    });
    for (const fixture of fixtures) {
      const { session, timezone, revision } = fixture;
      cookie = fixture.cookie;
      // Deliberately no org predicate on either proof read. Both orgs exist.
      const raw = await txForSession(session, async client => {
        assert.deepEqual((await client.query("SELECT current_user AS role")).rows, [{ role: "authenticated" }]);
        return (await client.query("SELECT id, timezone FROM organizations")).rows;
      }, { isolation: "repeatable read", readOnly: true });
      assert.deepEqual(raw, [{ id: session.orgId, timezone }]);

      const actual = await withRls(session, "props.view", async tx => {
        const probe = await currentClient().query("SELECT pg_backend_pid() AS pid, txid_current()::text AS xid");
        const identity = await tx.execute(sql`SELECT pg_backend_pid() AS pid, txid_current()::text AS xid,
          current_user AS role, auth.uid() AS uid, current_setting('request.jwt.claim.role') AS claim,
          current_setting('app.active_org_id') AS org, current_setting('app.env') AS env,
          current_setting('app.session_id') AS sid, current_setting('app.context_revision') AS revision,
          current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS ro`);
        assert.deepEqual(identity.rows, [{
          ...probe.rows[0], role: "authenticated", uid: session.userId, claim: "authenticated",
          org: session.orgId, env: session.environment, sid: session.sessionId, revision,
          isolation: "repeatable read", ro: "on",
        }]);
        return await tx.select().from(organizations);
      });
      assert.deepEqual(actual, raw);
      assert.ok(cleaned.has(currentClient()), "commit cleared the wrapped client");
    }

    // Reproduce PR-026 on the same private adapter, with a test-only role change.
    const denied = { key: "errors.forbidden", cause: { code: "42501" } };
    let rawAnonChecked = false;
    await assert.rejects(txForSession(b, async client => {
      await asApiRole(client, "anon");
      assert.deepEqual((await client.query("SELECT current_user AS role")).rows, [{ role: "anon" }]);
      rawAnonChecked = true;
      await client.query("SELECT 1 FROM public.auth_sessions LIMIT 1");
    }, { readOnly: true }), denied);
    assert.ok(rawAnonChecked);
    let drizzleAnonChecked = false;
    await assert.rejects(withRls(b, "props.view", async tx => {
      await asApiRole(currentClient(), "anon");
      assert.deepEqual((await tx.execute(sql`SELECT current_user AS role`)).rows, [{ role: "anon" }]);
      drizzleAnonChecked = true;
      await tx.execute(sql`SELECT 1 FROM public.auth_sessions LIMIT 1`);
    }), denied);
    assert.ok(drizzleAnonChecked);
    assert.ok(cleaned.has(currentClient()), "rollback cleared the wrapped client");
  } finally {
    try {
      await owner.query("DELETE FROM auth_sessions WHERE id IN ($1,$2)", [a.sessionId, b.sessionId]);
      await owner.query("DELETE FROM org_members WHERE org_id IN ($1,$2)", [a.orgId, b.orgId]);
      await owner.query("DELETE FROM organizations WHERE id IN ($1,$2)", [a.orgId, b.orgId]);
      await owner.query("DELETE FROM auth.users WHERE id IN ($1,$2)", [a.userId, b.userId]);
    } finally {
      await owner.end();
    }
  }
});
