import assert from "node:assert/strict";
import test from "node:test";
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
