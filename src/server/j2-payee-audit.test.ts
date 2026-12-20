import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { m176Call } from "./mgt176-payee";
import type { Session } from "./types";

test("J2 Worker returns unavailable after audit failure without logging account data", async t => {
  const id = randomUUID();
  const session: Session = {
    kind: "tenant", role: null, sessionId: id, userId: id, orgId: id, liveOrgId: id,
    environment: "live", locale: "en", calendar: "gregorian", email: "", name: "Synthetic", leaseId: id,
  };
  const syntheticNumber = "0000012345";
  const error = Object.assign(new Error("Synthetic audit failure " + syntheticNumber), {
    code: "P0001", detail: syntheticNumber,
  });
  const queries: string[] = [];
  const log = t.mock.method(console, "error", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const info = t.mock.method(console, "log", () => {});
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", (async (sql: string) => {
    queries.push(sql);
    if (sql.includes("app.m176_gateway(")) throw error;
    return { rows: [] };
  }) as Client["query"]);
  assert.deepEqual(await m176Call(session, "tenant", "", id), { status: "unavailable" });
  assert.ok(queries.some(sql => sql.includes("app.m176_gateway(")));
  assert.ok(queries.includes("ROLLBACK"));
  assert.ok(!queries.includes("COMMIT"));
  for (const logger of [log, warn, info]) {
    assert.ok(!JSON.stringify(logger.mock.calls.map(call => call.arguments)).includes(syntheticNumber),
      "Worker logs omit account data");
  }
});
