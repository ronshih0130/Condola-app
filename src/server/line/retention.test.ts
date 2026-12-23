import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { expireLineRecords, type LineRecords } from "./retention";

const none: LineRecords = { events: 0, dangers: 0, reports: 0 };
/** Runs it against made-up batches; the first call is the count. */
async function night(env: Record<string, string | undefined>, due: LineRecords, batches: (LineRecords | Error)[]) {
  const limits: number[] = [], logs: string[] = [], { info, error } = console;
  console.info = (...parts: unknown[]) => { logs.push(parts.join(" ")); }; console.error = (...parts: unknown[]) => { logs.push(`error ${parts.join(" ")}`); };
  try {
    await expireLineRecords(env, async limit => {
      limits.push(limit);
      if (!limit) return { due, gone: none };
      const gone = batches.shift() ?? none; if (gone instanceof Error) throw gone; return { due, gone };
    });
  } finally { console.info = info; console.error = error; }
  return { limits, logs };
}
const production = { CONDOLA_ENV: "production" };

test("records older than 90 days: counted first, then deleted in small batches, on staging and in production", async () => {
  for (const CONDOLA_ENV of ["staging", "production"]) {
    const { limits, logs } = await night({ CONDOLA_ENV }, { events: 502, dangers: 1, reports: 3 }, [{ events: 500, dangers: 1, reports: 3 }, { events: 2, dangers: 0, reports: 0 }]);
    assert.deepEqual(limits, [0, 500, 500]);
    assert.deepEqual(logs, ['line_records_90_days {"due":{"events":502,"dangers":1,"reports":3},"gone":{"events":502,"dangers":1,"reports":3}}'], "counts only");
  }
  assert.deepEqual(await night(production, none, []), { limits: [0], logs: [] }, "nothing old: one count, no delete");
  for (const env of [{}, { CONDOLA_ENV: "local" }]) assert.deepEqual((await night(env, { ...none, events: 5 }, [])).limits, []);
});
test("records older than 90 days: a limit per night, and a failure never reaches the job around it", async () => {
  const full = { events: 500, dangers: 0, reports: 0 };
  assert.equal((await night(production, { ...none, events: 99_999 }, Array(50).fill(full))).limits.length, 21);
  const failed = await night(production, { ...none, events: 900 }, [full, new Error("down")]);
  assert.deepEqual(failed.limits, [0, 500, 500]); assert.equal(failed.logs.length, 2); assert.match(failed.logs[0], /^error /);
  assert.equal(failed.logs[1], 'line_records_90_days {"due":{"events":900,"dangers":0,"reports":0},"gone":{"events":500,"dangers":0,"reports":0}}', "what was already deleted");
});
test("records older than 90 days: once a night, after the job's own work, also when that failed, never in a dry run", () => {
  const route = readFileSync("src/app/api/cron/purge-id-documents/route.ts", "utf8");
  const at = route.indexOf('  } finally {');
  assert.ok(at > route.indexOf("await runDueIdDocuments(") && at > route.indexOf('logServerError("purge-id-documents"'));
  assert.match(route.slice(at), /if \(!dryRun && params\.get\("maintenance"\) === "1"\) await expireLineRecords\(\);\n  \}\n\}\n$/);
  assert.equal(route.split("await expireLineRecords()").length, 2);
  assert.doesNotMatch(readFileSync("src/app/api/cron/reminders/route.ts", "utf8"), /expireLineRecords/);
});
