import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { generateAccountStamp } from "./b065-account-stamp";
import type { StampView, StampWriteResult } from "./b065-stamp";
import { svc, svcOn, tx } from "./db";
import { FlowError } from "./errors";

// VEN-18-AC6: a save failure must remain a 503 without exposing stamp inputs.
const view: StampView = {
  state: "none", status: "needs_stamp", inputsFit: true, inputsSha256: "a".repeat(64),
  inputs: { name: "Synthetic", tax_id: null, representative: null, address: null, phone_e164: null },
  current: null, consents: [],
};
const identifiers = { constraint: "private_constraint", table: "private_table", column: "private_column" };
const pgError = {
  code: "42883", message: "SECRET-PARAM-xyz", detail: "Key (x)=(secret)",
  ...identifiers,
  hint: "private hint", where: "private context", query: "SELECT private_query($1)", params: ["private input"],
};

async function saveStamp(save: () => Promise<StampWriteResult>, stampView = view) {
  const result = await generateAccountStamp({ orgId: "synthetic", view: stampView }, "test-request", {
    admit: async () => null, denied: () => false, invalidGeneration: () => false,
    generate: async () => ({ svg: "", inputsSha256: "a".repeat(64), fontId: "test", generatorVersion: "test", fallbackCodepoints: [] }),
    save,
  });
  assert.deepEqual(result, { http: 503, status: "busy" });
}

function failingSvc(error: unknown, rollbackError: unknown) {
  const client = { query: async (sql: string) => {
    if (sql === "ROLLBACK") throw rollbackError;
  } } as Client;
  return svcOn(client, null, async () => { throw error; });
}

function assertRedacted(logs: unknown[][]) {
  assert.doesNotMatch(JSON.stringify(logs), /SECRET-PARAM|Key \(|secret|private |detail|hint|where|query|params|SELECT/);
  // Only DB logs have the fixed message and validated identifiers, checked exactly below.
  const routes = logs.filter(([event]) => typeof event !== "string");
  assert.doesNotMatch(JSON.stringify(routes), /private|message|constraint/);
}

class DatabaseError extends Error {}
class ConnectionTerminatedError extends Error {}
class x extends Error {}

test("VEN-18: svc and tx retain the same validated 23505 fields and separate rollback failure", async t => {
  const log = t.mock.method(console, "error", () => {});
  const error = Object.assign(new DatabaseError(), pgError, {
    code: "23505", constraint: "contacts_org_tenant_email_uniq", table: "contacts", column: "email",
    message: "duplicate key value violates unique constraint contacts_org_tenant_email_uniq SECRET-PARAM-xyz",
  });
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string) => {
    if (sql === "ROLLBACK") throw new ConnectionTerminatedError("private rollback");
  });
  const fail = async () => { throw error; };
  const checkFlowError = (mapped: unknown) => {
    assert.ok(mapped instanceof FlowError);
    assert.deepEqual(JSON.parse(JSON.stringify(mapped)), {
      key: "errors.tenantExists", cause: { code: "23505", constraint: "contacts_org_tenant_email_uniq" },
    });
    return true;
  };

  await assert.rejects(svc(null, fail), checkFlowError);
  const serviceLogs = log.mock.calls.map(call => call.arguments);
  log.mock.resetCalls();
  await assert.rejects(tx("synthetic", fail, { pin: false }), checkFlowError);
  assertRedacted(serviceLogs);
  assert.deepEqual(serviceLogs, [
    ["rollback failed", {
      key: "errors.generic", message: "database error", sqlstate: null, errClass: "ConnectionTerminatedError",
    }],
    ["database failed", {
      code: "23505", constraint: "contacts_org_tenant_email_uniq", key: "errors.tenantExists",
      table: "contacts", column: "email", message: "database error", sqlstate: "23505", errClass: "DatabaseError",
    }],
  ]);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), serviceLogs);
});

const generic = { key: "errors.generic", message: "database error" };

for (const [label, error, sqlstate, metadata] of [
  ["direct", pgError, "42883", { code: "42883", ...identifiers }],
  ["wrapped", new Error("private wrapper", { cause: pgError }), "42883", {}],
  ["short", { ...pgError, code: "4288" }, null, identifiers],
  ["lowercase", { cause: { ...pgError, code: "ab123" } }, null, {}],
  ["numeric", { ...pgError, code: 42883 }, null, identifiers],
  ["preferred direct", { code: "23505", cause: pgError }, "23505", { code: "23505" }],
  ["fallback", { code: "invalid", cause: pgError }, "42883", {}],
] as const) {
  const errClass = error instanceof Error ? "Error" : "other";
  test(`VEN-18 stamp route validates SQLSTATE for a ${label} code`, async t => {
    const log = t.mock.method(console, "error", () => {});
    await saveStamp(async () => { throw error; });
    const logs = log.mock.calls.map(call => call.arguments);
    assertRedacted(logs);
    assert.deepEqual(logs, [[{
      event: "b065_stamp_route", stage: "save", cls: error instanceof Error ? "Error" : "UnknownError", status: 503, sqlstate, errClass,
    }]]);
  });

  test(`svc preserves validated metadata for a ${label} database or rollback code`, async t => {
    const log = t.mock.method(console, "error", () => {});
    await assert.rejects(failingSvc(error, error), { key: "errors.generic" });
    const logs = log.mock.calls.map(call => call.arguments);
    assertRedacted(logs);
    const fields = { ...generic, ...metadata, sqlstate, errClass };
    assert.deepEqual(logs, [["rollback failed", fields], ["database failed", fields]]);
  });
}

test("VEN-18: stamp route and svc allow only error constructor names, including a cause without SQLSTATE", async t => {
  const log = t.mock.method(console, "error", () => {});
  for (const [error, errClass, cls] of [
    [new Error("private message"), "Error", "Error"],
    [new ConnectionTerminatedError("private connection"), "ConnectionTerminatedError", "Error"],
    [new x("private short name"), "other", "Error"],
    [{ constructor: undefined }, "other", "UnknownError"],
    [{ name: "TypeError", constructor: { name: "TypeError" } }, "other", "UnknownError"],
    [{ cause: new ConnectionTerminatedError("private cause") }, "ConnectionTerminatedError", "UnknownError"],
  ] as const) {
    log.mock.resetCalls();
    await assert.rejects(failingSvc(error, error), { key: "errors.generic" });
    await saveStamp(async () => { throw error; });
    const logs = log.mock.calls.map(call => call.arguments);
    assertRedacted(logs);
    const fields = { ...generic, sqlstate: null, errClass };
    assert.deepEqual(logs, [
      ["rollback failed", fields],
      ["database failed", fields],
      [{ event: "b065_stamp_route", stage: "save", cls, status: 503, sqlstate: null, errClass }],
    ]);
  }
});

test("VEN-18 stamp save reports the original svc error independently of rollback", async t => {
  const log = t.mock.method(console, "error", () => {});
  await saveStamp(() => failingSvc(pgError, Object.assign(new TypeError(), pgError, { code: "25P02" })));
  const logs = log.mock.calls.map(call => call.arguments);
  assertRedacted(logs);
  assert.deepEqual(logs, [
    ["rollback failed", { ...generic, ...identifiers, code: "25P02", sqlstate: "25P02", errClass: "TypeError" }],
    ["database failed", { ...generic, ...identifiers, code: "42883", sqlstate: "42883", errClass: "other" }],
    [{ event: "b065_stamp_route", stage: "save", cls: "Error", status: 503, sqlstate: "42883", errClass: "FlowError" }],
  ]);
});

test("VEN-18 stamp route logs null SQLSTATE for failures without an exception", async t => {
  const log = t.mock.method(console, "error", () => {});
  await saveStamp(async () => ({ status: "busy" }));
  await saveStamp(async () => assert.fail("invalid stored art must not be saved"), { ...view, state: "generated" });
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    [{ event: "b065_stamp_route", stage: "save", cls: "busy", status: 503, sqlstate: null, errClass: "other" }],
    [{ event: "b065_stamp_route", stage: "presentation", cls: "stored_art_invalid", status: 503, sqlstate: null, errClass: "other" }],
  ]);
});
