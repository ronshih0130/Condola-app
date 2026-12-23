import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { expireLeases } from "./lease-expiry";

test("lease expiry maintenance stops after a partial batch and reports only counts", async () => {
  const limits: number[] = [];
  const counts = [500, 2];
  assert.equal(await expireLeases(async (limit) => {
    limits.push(limit);
    return counts.shift()!;
  }), 502);
  assert.deepEqual(limits, [500, 500]);
});

test("lease expiry maintenance caps full batches and rerun can return zero", async () => {
  let calls = 0;
  assert.equal(await expireLeases(async (limit) => { calls++; return limit; }), 20_000);
  assert.equal(calls, 40);
  assert.equal(await expireLeases(async () => 0), 0);
});

test("Privacy D scheduler sends maintenance=1 and purge route runs expiry before purge", () => {
  const worker = readFileSync(new URL("../../custom-worker.mjs", import.meta.url), "utf8");
  const route = readFileSync(new URL("../app/api/cron/purge-id-documents/route.ts", import.meta.url), "utf8");
  assert.match(worker, /handler\.fetch\(siteRequest\(env, "\/api\/cron\/purge-id-documents\?maintenance=1"\)/);
  assert.match(route, /!dryRun && params\.get\("maintenance"\) === "1" \? await expireLeases\(\) : 0;\s*const result = await runDueIdDocuments/);
});

test("records older than 90 days: once a night, after the job's own work, also when that failed, never in a dry run", () => {
  const route = readFileSync("src/app/api/cron/purge-id-documents/route.ts", "utf8");
  const at = route.indexOf('  } finally {');
  assert.ok(at > route.indexOf("await runDueIdDocuments(") && at > route.indexOf('logServerError("purge-id-documents"'));
  assert.match(route.slice(at), /if \(!dryRun && params\.get\("maintenance"\) === "1"\) await expireLineRecords\(\);\n  \}\n\}\n$/);
  assert.equal(route.split("await expireLineRecords()").length, 2);
  assert.doesNotMatch(readFileSync("src/app/api/cron/reminders/route.ts", "utf8"), /expireLineRecords/);
});
