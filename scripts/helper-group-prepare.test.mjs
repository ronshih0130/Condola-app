import assert from "node:assert/strict";
import test from "node:test";
import { normalizePhrase, phraseHash as workerHash } from "../src/server/line/helper/hashes.ts";
import { phraseHash, prepare, readInput, safeMessage } from "./helper-group-prepare.mjs";

const org = "00000000-0000-4000-8000-000000000001", lease = "00000000-0000-4000-8000-000000000002";
const now = new Date("2026-12-22T00:00:00Z");
const phrase = "0123 4567-89ab cdef 0123 4567";
const env = { CONDOLA_ENV: "staging", HELPER_GROUP_TEST_UNTIL: "2026-12-30T00:00:00Z", HELPER_GROUP_PHRASE: phrase };
const args = ["--org", org, "--lease", lease];

test("PLT-60 prepare: the script and the Worker hash a phrase the same way", () => {
  for (const text of [phrase, phrase.toUpperCase(), "０１２３４５６７８９ＡＢＣＤＥＦ０１２３４５６７"])
    assert.equal(phraseHash(text), workerHash(normalizePhrase(text)));
});
test("PLT-60 prepare: staging only, a bounded end time, a random phrase, and never the phrase in argv", () => {
  assert.equal(readInput(args, env, now).apply, false, "a dry run is the default");
  assert.equal(readInput([...args, "--apply"], env, now).apply, true);
  for (const bad of [{ CONDOLA_ENV: "production" }, { CONDOLA_ENV: undefined }, { HELPER_GROUP_TEST_UNTIL: "2027-02-01T00:00:00Z" },
    { HELPER_GROUP_TEST_UNTIL: "2026-12-21T00:00:00Z" }, { HELPER_GROUP_TEST_UNTIL: "2026-12-30" }, { HELPER_GROUP_PHRASE: undefined },
    { HELPER_GROUP_PHRASE: "short" }, { HELPER_GROUP_PHRASE: "a".repeat(32) }])
    assert.throws(() => readInput(args, { ...env, ...bad }, now));
  assert.throws(() => readInput([...args, "--phrase", phrase], env, now), /never an argument/);
});
function fakeClient(rows, calls, fail) {
  return { async query(sql) { calls.push(sql.split(/\s/)[0] === "SELECT" ? (sql.includes("helper_group_prepare") ? "prepare" : "tenants") : sql);
    if (fail && sql.includes("helper_group_prepare")) throw fail;
    return { rows: sql.includes("helper_group_prepare") ? [{ id: "x" }] : rows }; } };
}
test("PLT-60 prepare: a dry run rolls back; two or no joined tenants stop it; errors never quote the driver", async () => {
  const one = [{ identity: "i", channel: "c" }];
  let calls = [];
  await prepare(fakeClient(one, calls), { ...readInput(args, env, now) });
  assert.deepEqual(calls, ["BEGIN", "tenants", "prepare", "ROLLBACK"]);
  calls = [];
  await prepare(fakeClient(one, calls), { ...readInput([...args, "--apply"], env, now) });
  assert.deepEqual(calls, ["BEGIN", "tenants", "prepare", "COMMIT"]);
  for (const rows of [[], [...one, ...one]]) await assert.rejects(prepare(fakeClient(rows, []), readInput(args, env, now)), /exactly one/);
  calls = [];
  await assert.rejects(prepare(fakeClient(one, calls, new Error("helper_tenant")), readInput([...args, "--apply"], env, now)));
  assert.equal(calls.at(-1), "ROLLBACK");
  assert.equal(safeMessage(Object.assign(new Error("host secret.example refused"), { code: "ECONNREFUSED" })), "database error");
  assert.match(safeMessage(new Error("helper_lease")), /flag is off/);
  assert.match(safeMessage(new Error("helper_live")), /already linked/);
});
