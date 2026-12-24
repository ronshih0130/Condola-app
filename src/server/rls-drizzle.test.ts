import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Client, type QueryConfig } from "pg";
import { withEffectiveAuthority } from "./b017-custom-role-governance";
import { FlowError } from "./errors";
import { txForSession } from "./org-guard";
import { eq, organizations, sql, withRls, type RlsTx } from "./rls-drizzle";
import { transactionSettings } from "./tx-settings";
import type { Session } from "./types";

const orgId = randomUUID();
const session: Session = {
  userId: randomUUID(), sessionId: randomUUID(), kind: "staff", role: "manager",
  orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian",
  name: "Test manager", email: "manager@example.test", leaseId: null,
};

// Inject at pg's I/O boundary so the real tx, authority and Drizzle code all run.
function fakePg(t: TestContext, read = async () => [{ allowed: true }]) {
  const clients: Client[] = [];
  const closed: Client[] = [];
  const calls: { client: Client; input: string | QueryConfig; text: string; values?: unknown[] }[] = [];
  t.mock.method(Client.prototype, "connect", async function (this: Client) { clients.push(this); });
  t.mock.method(Client.prototype, "end", async function (this: Client) { closed.push(this); });
  t.mock.method(Client.prototype, "query", async function (this: Client, input: string | QueryConfig, values?: unknown[]) {
    const text = typeof input === "string" ? input : input.text;
    calls.push({ client: this, input, text, values });
    if (typeof input !== "string") {
      if ("rowMode" in input && input.rowMode === "array") return { rows: [["Asia/Taipei"]] };
      return { rows: await read() };
    }
    if (text === "SHOW transaction_read_only") return { rows: [{ transaction_read_only: "on" }] };
    if (text === "SELECT current_user AS role") return { rows: [{ role: "authenticated" }] };
    if (text.includes("b017_resolve")) return { rows: [{ authority: { nativeRole: "manager", keys: [] } }] };
    return { rows: [] };
  });
  return {
    clients, closed, calls, statements: () => calls.map(c => c.text),
    reset() {
      clients.length = 0;
      closed.length = 0;
      calls.length = 0;
    },
  };
}

// Use the existing raw transaction on the same pg recorder as the reference.
async function rawPrefix(pg: ReturnType<typeof fakePg>) {
  await txForSession(session, async () => {}, { isolation: "repeatable read", readOnly: true });
  const statements = pg.statements();
  assert.equal(statements.at(-1), "COMMIT");
  pg.reset();
  return statements.slice(0, -1);
}

test("0C: both query forms use the original scoped pg client, without a name field", async t => {
  const pg = fakePg(t);
  const prefix = await rawPrefix(pg);
  const rows = await withRls(session, "props.edit", async tx => {
    assert.deepEqual(Object.keys(tx).sort(), ["execute", "select"]);
    const check = await tx.execute(sql`SELECT app.is_member(${orgId}::uuid) AS allowed`);
    assert.deepEqual(check.rows, [{ allowed: true }]);
    const query = tx.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId));
    assert.equal(typeof (query as { prepare?: unknown }).prepare, "undefined");
    assert.equal(typeof (tx as { prepare?: unknown }).prepare, "undefined");
    return await query;
  });
  assert.deepEqual(rows, [{ timezone: "Asia/Taipei" }]);
  assert.equal(pg.clients.length, 1);
  assert.equal(pg.closed.length, 1);
  assert.equal(pg.closed[0], pg.clients[0]);
  for (const { client, input } of pg.calls) {
    assert.equal(client, pg.clients[0]);
    if (typeof input !== "string") assert.equal("name" in input, false);
  }
  assert.deepEqual(prefix.slice(0, -1), [
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    "SELECT set_config('request.jwt.claim.sub', $1, true)",
    // Spec-Change: PLT-55 / G4: every own transaction says our LINE switch too (src/server/tx-settings.ts).
    `SELECT set_config('request.jwt.claim.role', 'authenticated', true), ${transactionSettings()}, set_config('app.active_org_id', $1, true), set_config('app.env', $2, true)`,
  ]);
  assert.deepEqual(pg.statements(), [
    ...prefix,
    "SELECT app.is_member($1::uuid) AS allowed",
    'select "timezone" from "organizations" where "organizations"."id" = $1',
    "COMMIT",
  ]);
  assert.deepEqual(pg.calls.map(c => c.values), [
    undefined, [session.userId], [orgId, "live"], undefined, [orgId], [orgId], undefined,
  ]);
});

test("0C: callback failure rolls back, rethrows the same FlowError and revokes the handle", async t => {
  const pg = fakePg(t);
  const failure = new FlowError("errors.forbidden");
  let saved!: RlsTx;
  await assert.rejects(withRls(session, "props.view", async tx => {
    saved = tx;
    await tx.execute(sql`SELECT 1`);
    throw failure;
  }), error => error === failure);
  assert.throws(() => saved.execute(sql`SELECT 2`), /closed/);
  assert.deepEqual(pg.statements().slice(-2), ["SELECT 1", "ROLLBACK"]);
  assert.equal(pg.closed.length, 1);
});

test("0C: captured methods and partially built selects cannot issue SQL after commit", async t => {
  const pg = fakePg(t);
  const prefix = await rawPrefix(pg);
  let saved!: RlsTx;
  let delayed!: () => Promise<unknown>;
  await withRls(session, "props.view", async tx => {
    saved = tx;
    delayed = tx.select().from(organizations).execute;
    await assert.rejects(withRls(session, "props.view", async () => 1), /Nested/);
  });
  assert.throws(() => saved.select(), /closed/);
  assert.throws(() => saved.execute(sql`SELECT 1`), /closed/);
  assert.throws(delayed, /closed/);
  assert.equal(pg.clients.length, 1);
  assert.deepEqual(pg.statements(), [...prefix, "COMMIT"]);
});

test("0C: serializes overlapping reads and drains started work before commit", async t => {
  const order: string[] = [];
  const pg = fakePg(t, async () => {
    order.push("start");
    await new Promise(resolve => setImmediate(resolve));
    order.push("end");
    return [];
  });
  await withRls(session, "props.view", async tx => {
    void tx.execute(sql`SELECT 1`);
    void tx.execute(sql`SELECT 2`);
  });
  assert.deepEqual(order, ["start", "end", "start", "end"]);
  assert.deepEqual(pg.statements().slice(-3), ["SELECT 1", "SELECT 2", "COMMIT"]);
});

test("0C: callback failure drains the active read and cancels queued reads before rollback", async t => {
  const pg = fakePg(t, async () => {
    await new Promise(resolve => setImmediate(resolve));
    return [];
  });
  const prefix = await rawPrefix(pg);
  const failure = new FlowError("errors.forbidden");
  await assert.rejects(withRls(session, "props.view", async tx => {
    void tx.execute(sql`SELECT 1`);
    void tx.execute(sql`SELECT 2`);
    throw failure;
  }), error => error === failure);
  assert.deepEqual(pg.statements(), [...prefix, "SELECT 1", "ROLLBACK"]);
  assert.equal(pg.closed.length, 1);
});

test("0C: a nested lazy result is rejected before commit", async t => {
  const pg = fakePg(t);
  const prefix = await rawPrefix(pg);
  await assert.rejects(withRls(session, "props.view", async tx => ({
    leaked: [tx.select().from(organizations)],
  })), error => {
    assert.ok(error instanceof FlowError);
    assert.equal(error.key, "errors.generic");
    assert.deepEqual(error.cause, { reason: "unmaterialized_result" });
    return true;
  });
  assert.deepEqual(pg.statements(), [...prefix, "ROLLBACK"]);
});

test("0C: unwraps pg errors before local catches and db.ts mapping, without replay", async t => {
  const denied = Object.assign(new Error("permission denied"), { code: "42501" });
  const pg = fakePg(t, async () => { throw denied; });
  let local: unknown;
  await assert.rejects(withRls(session, "props.view", async tx => {
    try { await tx.execute(sql`SELECT 1`); }
    catch (error) { local = error; throw error; }
  }), { key: "errors.forbidden", cause: { code: "42501" } });
  assert.equal(local, denied);
  assert.deepEqual(pg.statements().slice(-2), ["SELECT 1", "ROLLBACK"]);
  assert.equal(pg.clients.length, 1);
});

test("0C: a cause-less DrizzleQueryError exposes only a fixed error message to the callback", async t => {
  // Drizzle wraps an undefined rejection in DrizzleQueryError with no cause.
  const pg = fakePg(t, async () => { throw undefined; });
  let local: unknown;
  await assert.rejects(withRls(session, "props.view", async tx => {
    try { await tx.execute(sql`SELECT ${"synthetic-parameter"}`); }
    catch (error) { local = error; throw error; }
  }), { key: "errors.generic", cause: {} });
  assert.ok(local instanceof Error);
  assert.equal(local.constructor, Error);
  assert.equal(local.message, "Drizzle read failed");
  assert.equal(local.cause, undefined);
  assert.equal("params" in local, false);
  assert.equal("query" in local, false);
  assert.deepEqual(pg.statements().slice(-2), ["SELECT $1", "ROLLBACK"]);
});

test("0C: effective authority can veto a completed read before commit", async t => {
  const pg = fakePg(t);
  const customRole = { ...session, keys: [], photos: false, audit: false, nativeRole: session.role };
  const actor = { ...session, customRole };
  await assert.rejects(txForSession(actor, client =>
    withEffectiveAuthority(client, actor, "props.view", () => client.query("SELECT 1")),
  { isolation: "repeatable read", readOnly: true }), { key: "errors.forbidden" });
  const raw = pg.statements();
  assert.equal(raw.at(-1), "ROLLBACK");
  pg.reset();
  await assert.rejects(withRls(actor, "props.view", async tx =>
    tx.execute(sql`SELECT 1`)), { key: "errors.forbidden" });
  assert.deepEqual(pg.statements(), raw);
});

test("0C: tenant and sandbox sessions use their own pins and independent clients", async t => {
  const pg = fakePg(t);
  const tenant: Session = { ...session, kind: "tenant", role: null };
  const sandbox: Session = { ...session, environment: "sandbox", orgId: randomUUID() };
  for (const actor of [tenant, sandbox]) {
    await withRls(actor, "props.view", async tx => {
      await tx.execute(sql`SELECT 1`);
    });
  }
  assert.equal(pg.clients.length, 2);
  assert.notEqual(pg.clients[0], pg.clients[1]);
  assert.deepEqual(pg.calls.filter(c => /'app\.(active_org_id|env)'/.test(c.text)).map(c => c.values),
    [[tenant.orgId, "live"], [sandbox.orgId, "sandbox"]]);
});

test("0C: control statements and session changes cannot reach pg through execute", async t => {
  const pg = fakePg(t);
  const prefix = await rawPrefix(pg);
  for (const statement of [
    sql`COMMIT`,
    sql`SELECT 1; BEGIN`,
    sql`SELECT set_config('app.env','live',true)`,
  ]) {
    const start = pg.calls.length;
    await assert.rejects(withRls(session, "props.view", async tx => tx.execute(statement)), error => {
      assert.ok(error instanceof FlowError);
      assert.equal(error.key, "errors.generic");
      assert.deepEqual(error.cause, { reason: "invalid_read_sql" });
      return true;
    });
    assert.ok(pg.calls.slice(start).every(call => typeof call.input === "string"));
    assert.deepEqual(pg.statements().slice(start), [...prefix, "ROLLBACK"]);
  }
});

test("0C: Unicode-escaped identifiers and strings are refused before the client sees them", async t => {
  const pg = fakePg(t);
  const prefix = await rawPrefix(pg);
  for (const statement of [
    sql`SELECT U&"set\\005fconfig"('request.jwt.claim.sub','x',true)`,
    sql`SELECT u&"set\\005fconfig"('request.jwt.claim.sub','x',true)`,
    sql`SELECT U&'\\0061'`,
    sql`SELECT u&'\\0061'`,
  ]) {
    const start = pg.calls.length;
    await assert.rejects(withRls(session, "props.view", async tx => tx.execute(statement)), {
      key: "errors.generic", cause: { reason: "invalid_read_sql" },
    });
    assert.ok(pg.calls.slice(start).every(call => typeof call.input === "string"));
    assert.deepEqual(pg.statements().slice(start), [...prefix, "ROLLBACK"]);
  }
});

test("0C: a failed unawaited read forces rollback and cancels queued SQL", async t => {
  const pg = fakePg(t, async () => { throw Object.assign(new Error("conflict"), {
    code: "23505", constraint: "synthetic_unique",
  }); });
  await assert.rejects(withRls(session, "props.view", async tx => {
    void tx.execute(sql`SELECT 1`);
    void tx.execute(sql`SELECT 2`);
  }), { cause: { code: "23505", constraint: "synthetic_unique" } });
  assert.deepEqual(pg.statements().slice(-2), ["SELECT 1", "ROLLBACK"]);
});
