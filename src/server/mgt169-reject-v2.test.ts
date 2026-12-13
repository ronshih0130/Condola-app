import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { Client } from "pg";
import { emitQuietPaymentRejection, emitPaymentResult } from "./payment-result-events";
import { quietRejectAvailable } from "./b169-reject";

test("MGT-169 v2 availability: both boolean states work, failed or malformed lookup hides 不通過", async () => {
  const org = "00000000-0000-4000-8000-000000000001";
  for (const flag of [false, true]) assert.equal(await quietRejectAvailable(org, async () => flag), true);
  for (const flag of [undefined, null, "true", 0]) assert.equal(await quietRejectAvailable(org, async () => flag), false);
  assert.equal(await quietRejectAvailable(org, async () => { throw new Error("lookup failed"); }), false);
  assert.equal(await quietRejectAvailable(null, async () => assert.fail("missing org must not read flags")), false);
});

test("MGT-169 v2: the quiet emitter uses the session org and the separate gateway; normal emitter SQL unchanged", async () => {
  const calls: unknown[][] = [];
  const client = { query: async (...args: unknown[]) => { calls.push(args); return { rows: [{ id: "source-id" }] }; } } as unknown as Client;
  assert.equal(await emitQuietPaymentRejection(client, "org-id", "payment-id"), "source-id");
  assert.equal(await emitPaymentResult(client, "payment-id", "payment_rejected"), "source-id");
  assert.deepEqual(calls, [
    ["SELECT app.b010_emit_quiet_rejection($1,$2)::text AS id", ["org-id", "payment-id"]],
    ["SELECT app.b010_emit_payment_event($1,$2)::text AS id", ["payment-id", "payment_rejected"]],
  ]);
});

test("MGT-169 v2 SQL: quiet marker is written at emission and excluded by discovery AND direct claim", () => {
  const sql = readFileSync("supabase/migrations/20261226090000_mgt169_reject_v2.sql", "utf8");
  const emitter = sql.split("CREATE FUNCTION app.b010_emit_quiet_rejection(")[1].split("END $$;")[0];
  assert.match(emitter, /SECURITY DEFINER SET search_path=pg_catalog,pg_temp/);
  assert.match(emitter, /org_id=p_org/);
  assert.match(emitter, /current_setting\('app\.active_org_id',true\) IS DISTINCT FROM p_org::text/);
  assert.match(emitter, /tx_id=txid_current\(\)/);
  assert.match(emitter, /actor_id=auth\.uid\(\)/);
  assert.match(emitter, /'payment_result_in_app_only'/);
  for (const name of ["pending", "claim"]) {
    const body = sql.split(`CREATE OR REPLACE FUNCTION app.b037_${name}(`)[1].split("$$;")[0];
    assert.match(body, /source IS DISTINCT FROM 'payment_result_in_app_only'/);
  }
  assert.match(sql, /REVOKE ALL ON FUNCTION app\.b010_emit_quiet_rejection\(uuid,uuid\) FROM PUBLIC,anon,authenticated,service_role;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION app\.b010_emit_quiet_rejection\(uuid,uuid\) TO authenticated;/);
});

test("MGT-169 v2: B-037 replacements retain the B-136 preimage apart from the marker exclusion and pinned search path", () => {
  const old = readFileSync("supabase/migrations/20261203120000_b136_independent_rent_channels.sql", "utf8");
  const next = readFileSync("supabase/migrations/20261226090000_mgt169_reject_v2.sql", "utf8");
  const definition = (sql: string, name: string) => sql.split(`CREATE OR REPLACE FUNCTION app.b037_${name}(`)[1].split("$$;")[0];
  for (const [name, alias] of [["pending", "e"], ["claim", "s"]]) {
    const before = definition(old, name);
    const after = definition(next, name);
    const hash = createHash("sha256").update(before.split("AS $$")[1]).digest("hex");
    assert.ok(next.includes(hash), `${name} preimage SHA-256 is pinned`);
    assert.equal(after.replace(`\n  AND ${alias}.source IS DISTINCT FROM 'payment_result_in_app_only'`, "")
      .replace("search_path=pg_catalog,pg_temp", "search_path=pg_catalog,public,app,pg_temp"), before, name);
  }
});
