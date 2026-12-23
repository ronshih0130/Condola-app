import assert from "node:assert/strict";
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
const counting = { CONDOLA_ENV: "production" }, production = { ...counting, LINE_RECORDS_DELETE: "true" };

test("records older than 90 days: without the setting they are only counted, on staging and in production", async () => {
  for (const CONDOLA_ENV of ["staging", "production"]) for (const LINE_RECORDS_DELETE of [undefined, "", "false", "1", "TRUE", " true"]) {
    const { limits, logs } = await night({ CONDOLA_ENV, LINE_RECORDS_DELETE }, { events: 502, dangers: 1, reports: 3 }, []);
    assert.deepEqual(limits, [0], "0 is the count: it deletes nothing");
    assert.deepEqual(logs, ['line_records_90_days {"due":{"events":502,"dangers":1,"reports":3},"deleting":false}']);
  }
  assert.deepEqual((await night(counting, none, [])).logs, ['line_records_90_days {"due":{"events":0,"dangers":0,"reports":0},"deleting":false}'], "nothing old is logged too");
});

test("records older than 90 days: with the setting counted first, then deleted in small batches, on staging and in production", async () => {
  for (const CONDOLA_ENV of ["staging", "production"]) {
    const { limits, logs } = await night({ ...production, CONDOLA_ENV }, { events: 502, dangers: 1, reports: 3 }, [{ events: 500, dangers: 1, reports: 3 }, { events: 2, dangers: 0, reports: 0 }]);
    assert.deepEqual(limits, [0, 500, 500]);
    assert.deepEqual(logs, ['line_records_90_days {"due":{"events":502,"dangers":1,"reports":3},"gone":{"events":502,"dangers":1,"reports":3}}'], "counts only");
  }
  assert.deepEqual(await night(production, none, []), { limits: [0], logs: [] }, "nothing old: one count, no delete");
  for (const env of [{ LINE_RECORDS_DELETE: "true" }, { ...production, CONDOLA_ENV: "local" }]) assert.deepEqual((await night(env, { ...none, events: 5 }, [])).limits, []);
});
test("records older than 90 days: a limit per night, and a failure never reaches the job around it", async () => {
  const full = { events: 500, dangers: 0, reports: 0 };
  assert.equal((await night(production, { ...none, events: 99_999 }, Array(50).fill(full))).limits.length, 21);
  const failed = await night(production, { ...none, events: 900 }, [full, new Error("down")]);
  assert.deepEqual(failed.limits, [0, 500, 500]); assert.equal(failed.logs.length, 2); assert.match(failed.logs[0], /^error /);
  assert.equal(failed.logs[1], 'line_records_90_days {"due":{"events":900,"dangers":0,"reports":0},"gone":{"events":500,"dangers":0,"reports":0}}', "what was already deleted");
});
