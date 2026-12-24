import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock, type TestContext } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { SESSION_COOKIE_NAME, tx, type TxScope } from "./db";
import { FlowError } from "./errors";
import { sessionTokenHash } from "./session";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { lineSwitchOn } from "./tx-settings";

// PLT-34 / B-041 S-a2.4. Run via scripts/red-on-base-db.sh on a migrated disposable DB.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const user = randomUUID(), org = randomUUID(), sandbox = randomUUID(), missing = randomUUID();
const otherUser = randomUUID(), otherOrg = randomUUID();
const session = randomUUID(), active = randomUUID(), revoked = randomUUID();
const options = { isolation: "repeatable read", readOnly: true } as const;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let cookie: string | undefined;
mock.method(nextHeaders, "cookies", async () => ({
  get: (name: string) => name === SESSION_COOKIE_NAME && cookie ? { value: cookie } : undefined,
}));

test.before(async () => {
  clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  await db.connect();
  try {
    for (const [id, orgId] of [[user, org], [otherUser, otherOrg]]) {
      await db.query("INSERT INTO auth.users(id,email) VALUES($1,$2)", [id, `${id}@example.test`]);
      await db.query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,$2,'TW','TWD')", [orgId, orgId]);
      await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [orgId, id]);
    }
    await db.query(`INSERT INTO organizations(id,name,country_code,default_currency,environment,live_org_id)
      VALUES($1,'Tx sandbox','TW','TWD','sandbox',$2)`, [sandbox, org]);
    await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at,revoked_at)
      VALUES($1,$2,$3,now()+interval '1 hour',NULL), ($4,$2,$5,now()+interval '1 hour',now())`,
      [session, user, sessionTokenHash(active), randomUUID(), sessionTokenHash(revoked)]);
    await db.query(`INSERT INTO app.session_contexts
      (session_id,user_id,active_role,org_id,environment,member_id,auth_method,revision)
      VALUES($1,$2,'staff',$3,'live',(SELECT id FROM org_members WHERE org_id=$3 AND user_id=$2),'email',7)`,
      [session, user, org]);
  } finally {
    await db.end();
  }
});
test.after(async () => {
  mock.restoreAll();
  await clone?.cleanup();
});

const gucs = [
  "request.jwt.claim.sub", "request.jwt.claim.role", "app.b120_env_v2", "app.line_switch",
  "app.active_org_id", "app.env", "app.session_id", "app.context_revision",
];
type State = { actor: string; login: boolean; isolation: string; ro: string; gucs: Record<string, string | null> };
async function state(client: Client) {
  return (await client.query<State>(`SELECT current_user AS actor, current_user = session_user AS login,
    current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS ro,
    (SELECT json_object_agg(k, current_setting(k, true)) FROM unnest($1::text[]) AS settings(k)) AS gucs`,
    [gucs])).rows[0];
}

// Defer only the physical close. All statements, including the final COMMIT
// or ROLLBACK, run through pg on the connection opened by tx().
function observeClose(t: TestContext) {
  const end: () => Promise<void> = Client.prototype.end;
  const queries = t.mock.method(Client.prototype, "query");
  const closes = t.mock.method(Client.prototype, "end", async () => {});
  t.after(async () => {
    for (const call of closes.mock.calls) await end.call(call.this);
  });
  return async (outcome: "COMMIT" | "ROLLBACK", used?: Client) => {
    assert.equal(closes.mock.callCount(), 1);
    const closed = closes.mock.calls[0].this;
    const calls = queries.mock.calls;
    assert.ok(closed instanceof Client && (!used || closed === used));
    assert.ok(calls.every(call => call.this === closed));
    assert.equal(calls.at(-1)?.arguments[0], outcome);
    const precedingSql = calls.at(-2)?.arguments[0];
    const after = await state(closed);
    assert.equal(after.login, true);
    for (const key of gucs) assert.ok(after.gucs[key] === null || after.gucs[key] === "", `${key} leaked after ${outcome}`);
    return precedingSql;
  };
}

// Exact pre-merge settings on a fresh connection: a missing cookie leaves
// the projection unset (NULL), a revoked one sets both fields to empty text.
const scopes: [string, TxScope | undefined, string | null, string | null][] = [
  ["given env wins", { orgId: org, environment: "sandbox" }, org, "sandbox"],
  ["lookup", { orgId: sandbox.toUpperCase() }, sandbox.toUpperCase(), "sandbox"],
  ["missing row", { orgId: missing }, missing, "live"],
  ["unpinned", { pin: false }, null, null],
  ["fallback", undefined, org, "live"],
];
for (const [branch, scope, expectedOrg, env] of scopes) {
  for (const [mode, token, sid, revision] of [
    ["bearer", active, session, "7"], ["absent", undefined, null, null], ["revoked", revoked, "", ""],
  ] as const) {
    for (const outcome of ["COMMIT", "ROLLBACK"] as const) {
      test(`tx wrapper: ${branch}, ${mode} — settings and reset on ${outcome}`, async t => {
        cookie = token;
        const checkReset = observeClose(t);
        let used: Client | undefined, inside: State | undefined;
        const failure = new FlowError("errors.forbidden");
        const work = tx(user, async client => {
          used = client;
          inside = await state(client);
          if (outcome === "ROLLBACK") throw failure;
        }, scope, options);
        if (outcome === "ROLLBACK") await assert.rejects(work, error => error === failure);
        else await work;
        assert.ok(used);
        assert.deepEqual(inside, {
          actor: "authenticated", login: false, isolation: "repeatable read", ro: "on",
          gucs: {
            "request.jwt.claim.sub": user, "request.jwt.claim.role": "authenticated",
            "app.b120_env_v2": String(process.env.BRAND_V2 === "true"),
            // Spec-Change: PLT-55 / G4: every own transaction says our LINE switch too (src/server/tx-settings.ts).
            "app.line_switch": lineSwitchOn() ? "on" : "off",
            "app.active_org_id": expectedOrg, "app.env": env,
            "app.session_id": sid, "app.context_revision": revision,
          },
        });
        await checkReset(outcome, used);
      });
    }
  }
}

test("tx wrapper: invalid UUID in the merged environment lookup rolls back before work", async t => {
  cookie = active;
  const checkReset = observeClose(t);
  const work = t.mock.fn(async () => {});
  await assert.rejects(tx(user, work, { orgId: "invalid-org" }, options), { cause: { code: "22P02" } });
  assert.equal(work.mock.callCount(), 0);
  const failedSql = await checkReset("ROLLBACK");
  assert.match(String(failedSql), /app\.active_org_id.*FROM organizations[\s\S]*app\.b041_bearer_projection/);
});

test("tx wrapper: with a supplied environment the org id stays plain text, valid UUID or not", async () => {
  cookie = active;
  for (const environment of ["live", "sandbox"] as const) {
    const inside = await tx(user, state, { orgId: "invalid-org", environment }, options);
    assert.deepEqual([inside.actor, inside.gucs["app.active_org_id"], inside.gucs["app.env"], inside.gucs["app.session_id"]],
      ["authenticated", "invalid-org", environment, session]);
  }
});

test("tx wrapper: the environment lookup runs for a non-member but never lets them read the org", async () => {
  cookie = active;
  for (const [caller, orgId, environment] of [[otherUser, sandbox, "sandbox"], [user, otherOrg, "live"]] as const) {
    const [inside, visible] = await tx(caller, async client => [await state(client),
      (await client.query("SELECT id FROM organizations WHERE id=$1", [orgId])).rowCount] as const, { orgId }, options);
    assert.equal(inside.actor, "authenticated");
    assert.equal(inside.gucs["app.env"], environment);
    assert.equal(visible, 0);
  }
});

test("tx wrapper: another principal cannot project the session or read its org, anon cannot project", async () => {
  cookie = active;
  const result = await tx(otherUser, async client => (await client.query(`SELECT
    current_setting('app.session_id', true) AS sid, current_setting('app.context_revision', true) AS revision,
    EXISTS(SELECT 1 FROM organizations WHERE id=$1) AS visible,
    has_function_privilege('anon','app.b041_bearer_projection(text)','EXECUTE') AS anon`, [org])).rows,
    { orgId: org, environment: "live" }, options);
  assert.deepEqual(result, [{ sid: "", revision: "", visible: false, anon: false }]);
});
