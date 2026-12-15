// CoS 12/09 (center owner-direct fix): after enter() drops to the connection owner with RESET ROLE, every exit
// must restore the captured role, including a JS denial inside enter() itself, and an aborted-transaction SQL
// error must surface as the original error rather than a masking failure from the restore.
import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { beginPaymentCenter } from "./payment-center-events";
import type { Session } from "./types";

const USER = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const session = { kind: "staff", role: "manager", userId: USER, orgId: ORG, liveOrgId: ORG, environment: "live",
  sessionId: "33333333-3333-4333-8333-333333333333", needsSandbox: false } as unknown as Session;
const input = { leaseId: "44444444-4444-4444-8444-444444444444", paymentId: "55555555-5555-4555-8555-555555555555", action: "confirm" as const };

function fakeClient(ownerCheck: "denied" | "sql_error") {
  const log: string[] = [];
  let aborted = false;
  const client = {
    async query(sql: string) {
      const s = sql.replace(/\s+/g, " ").trim();
      log.push(s);
      if (aborted) throw Object.assign(new Error("current transaction is aborted"), { code: "25P02" });
      if (s.includes("notification_center_v2") || s.startsWith("SELECT to_regprocedure")) return { rows: [{ ok: true }], rowCount: 1 };
      if (s.startsWith("SELECT current_user='authenticated'")) return { rows: [{ authenticated: true, owner: false, service: false, jwt: USER }], rowCount: 1 };
      if (s === "RESET ROLE") return { rows: [], rowCount: 0 };
      if (s.includes("to_regclass('app.b017_occurrences')")) {
        if (ownerCheck === "sql_error") { aborted = true; throw Object.assign(new Error("original owner-check failure"), { code: "XX000" }); }
        return { rows: [{ ok: false }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Client;
  return { client, log };
}

test("center gate: a JS denial right after RESET ROLE (owner check) still restores the captured authenticated role", async () => {
  const { client, log } = fakeClient("denied");
  await assert.rejects(beginPaymentCenter(client, session, input), { message: "Payment notification unavailable" });
  const reset = log.indexOf("RESET ROLE");
  assert.ok(reset >= 0, "the gate dropped to the connection owner");
  const after = log.slice(reset + 1);
  assert.ok(after.includes("SET LOCAL ROLE authenticated"), "authenticated restored after the denial");
  assert.equal(after.at(-1), "SET LOCAL ROLE authenticated", "the restore is the last statement the gate runs");
  assert.equal(after.some(s => /service_role/.test(s)), false, "a staff caller never sees service_role");
});

test("center gate: an aborted-transaction SQL error after RESET ROLE surfaces as the original error", async () => {
  const { client, log } = fakeClient("sql_error");
  await assert.rejects(beginPaymentCenter(client, session, input), { message: "original owner-check failure", code: "XX000" });
  assert.ok(log.some(s => s.startsWith("SELECT set_config('request.jwt.claim.sub'")), "the restore was attempted");
});
