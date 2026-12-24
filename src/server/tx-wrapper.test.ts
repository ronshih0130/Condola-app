import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test, { mock, type TestContext } from "node:test";
import nextHeaders from "next/headers";
import { Client } from "pg";
import { SESSION_COOKIE_NAME, tx, type TxScope } from "./db";
import { FlowError } from "./errors";
import { ENV_COOKIE, ORG_COOKIE } from "./org-scope";
import { transactionSettings } from "./tx-settings";

// PLT-34 / B-041 S-a2.4. Record the real wrapper at pg's I/O boundary.
type Call = [string, unknown[]?];
const user = randomUUID(), org = randomUUID(), sandbox = randomUUID();
const cookie = randomUUID();
const hash = createHash("sha256").update(cookie).digest("hex");
const role = "SET LOCAL ROLE authenticated";
// Spec-Change: PLT-55 / G4: every own transaction says our LINE switch too (src/server/tx-settings.ts).
const claims = `SELECT set_config('request.jwt.claim.role', 'authenticated', true), ${transactionSettings()}`;
const projection = `set_config('app.session_id', coalesce(max(p.session_id::text), ''), true),
            set_config('app.context_revision', coalesce(max(p.revision::text), ''), true)`;
const lookup = "coalesce((SELECT environment::text FROM organizations WHERE id = $2), 'live')";
const membership = `SELECT m.org_id::text, m.role::text AS role,
            coalesce(o.feature_flags->'custom_roles'='true'::jsonb AND
              (SELECT value->'enabled'='true'::jsonb AND value->'allowed_org_ids' @> jsonb_build_array(o.id::text)
               FROM platform_settings WHERE key='custom_roles'),false) AS custom_roles_enabled,
            NOT coalesce((SELECT value = 'true'::jsonb FROM platform_settings WHERE key = 'go_live_lock'), false) AS live_enabled,
            (
              o.live_started_at IS NOT NULL
              OR EXISTS (SELECT 1 FROM properties p WHERE p.org_id = o.id)
              OR EXISTS (SELECT 1 FROM leases l WHERE l.org_id = o.id)
            ) AS has_live_data
       FROM org_members m
       JOIN organizations o ON o.id = m.org_id
      WHERE m.user_id = $1 AND m.status = 'active' AND o.environment = 'live'
        AND NOT app.b056_member_paused(m.org_id, m.user_id)
      ORDER BY CASE WHEN m.org_id::text = $2 THEN 0 ELSE 1 END, m.created_at
      LIMIT 1`;
const sandboxLookup = "SELECT id::text FROM organizations WHERE live_org_id = $1 AND environment = 'sandbox'";

// The dynamic import in db.ts caches the cookies export across tests.
const cookies = new Map([[ORG_COOKIE, org], [ENV_COOKIE, "sandbox"]]);
mock.method(nextHeaders, "cookies", async () => ({
  get: (name: string) => ({ value: cookies.get(name) }),
}));
test.after(() => mock.restoreAll());

function record(t: TestContext, hasCookie: boolean, failAt?: string) {
  const calls: Call[] = [];
  if (hasCookie) cookies.set(SESSION_COOKIE_NAME, cookie);
  else cookies.delete(SESSION_COOKIE_NAME);
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string, values?: unknown[]) => {
    calls.push(values ? [sql, values] : [sql]);
    if (failAt && sql.includes(failAt)) throw new FlowError("errors.forbidden");
    if (sql === membership) return { rows: [{ org_id: org, role: "manager" }] };
    if (sql === sandboxLookup) return { rows: [{ id: sandbox }] };
    return { rows: [] };
  });
  return calls;
}

const scopes: [string, TxScope | undefined][] = [
  ["given env", { orgId: org, environment: "sandbox" }],
  ["lookup env", { orgId: org }],
  ["unpinned", { pin: false }],
  ["fallback", undefined],
];
for (const [branch, scope] of scopes) {
  for (const [mode, userId, hasCookie] of [
    ["bearer", user, true], ["no bearer", user, false], ["non-UUID with bearer", "seed", true],
  ] as const) {
    test(`tx wrapper: ${branch}, ${mode} — exact statements and round trips`, async t => {
      const calls = record(t, hasCookie);
      const project = mode === "bearer";
      const expected: Call[] = [
        ["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"],
        ["SELECT set_config('request.jwt.claim.sub', $1, true)", [userId]],
      ];
      if (scope && "orgId" in scope) {
        const pins = `${claims}, set_config('app.active_org_id', $1, true), set_config('app.env', ${scope.environment ? "$2" : lookup}, true)`;
        const args = [org, scope.environment ?? org];
        expected.push(project
          ? [`${pins}, ${projection} FROM app.b041_bearer_projection($3) p`, [...args, hash]]
          : [pins, args]);
      } else {
        if (project) expected.push([`SELECT ${projection}
       FROM app.b041_bearer_projection($1) p`, [hash]]);
        expected.push([claims]);
        if (!scope) expected.push(
          [membership, [userId, org]], [sandboxLookup, [org]],
          ["SELECT set_config('app.active_org_id', $1, true)", [sandbox]],
          ["SELECT set_config('app.env', $1, true)", ["sandbox"]],
        );
      }
      expected.push([role], ["COMMIT"]);
      const beforeWork = await tx(userId, async () => calls.length, scope, { isolation: "repeatable read", readOnly: true });
      const count = !scope ? 9 + Number(project) : "pin" in scope ? 5 + Number(project) : 5;
      assert.equal(calls.length, count, "wrapper round trips");
      assert.equal(beforeWork, count - 1);
      assert.deepEqual(calls, expected);
    });
  }
}

test("tx statement limit: without the option nothing changes; with it only the first claim carries the number", async t => {
  const run = async (options: Parameters<typeof tx>[3]) => {
    const calls = record(t, true);
    await tx(user, async () => {}, { orgId: org }, options);
    t.mock.restoreAll();
    return calls;
  };
  const plain = await run({ readOnly: true });
  assert.deepEqual(plain[1], ["SELECT set_config('request.jwt.claim.sub', $1, true)", [user]]);
  assert.ok(!plain.some(([sql]) => sql.includes("statement_timeout")));
  assert.deepEqual(await run({ readOnly: true, statementLimitMs: undefined }), plain);
  for (const ms of [100, 2_000, 30_000]) {
    const limited = await run({ readOnly: true, statementLimitMs: ms });
    assert.deepEqual(limited[1], ["SELECT set_config('request.jwt.claim.sub', $1, true), set_config('statement_timeout', $2::int::text, true)", [user, ms]]);
    assert.deepEqual(limited.toSpliced(1, 1), plain.toSpliced(1, 1), "every other statement is the same");
  }
});
test("tx statement limit: anything but whole milliseconds in the range is refused before a connection is opened", async t => {
  const calls = record(t, true), connect = t.mock.method(Client.prototype, "connect", async () => {}), work = t.mock.fn(async () => {});
  for (const bad of [0, -1, 99, 30_001, 2.5, NaN, Infinity, "2000", "2s", "0', true), set_config('x", null, {}, [2_000]] as unknown[])
    await assert.rejects(tx(user, work, { orgId: org }, { statementLimitMs: bad as number }), RangeError, String(bad));
  assert.deepEqual([calls.length, connect.mock.callCount(), work.mock.callCount()], [0, 0, 0]);
});

for (const failure of ["app.b041_bearer_projection", role]) {
  test(`tx wrapper: ${failure} failure rolls back before work`, async t => {
    const calls = record(t, true, failure);
    const work = t.mock.fn(async () => {});
    await assert.rejects(tx(user, work, { orgId: org }, { isolation: "serializable" }), { key: "errors.forbidden" });
    assert.equal(work.mock.callCount(), 0);
    assert.equal(calls[0][0], "BEGIN ISOLATION LEVEL SERIALIZABLE");
    assert.ok(calls.at(-2)?.[0].includes(failure));
    assert.deepEqual(calls.at(-1), ["ROLLBACK"]);
    assert.equal(calls.length, failure === role ? 5 : 4);
  });
}
