import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveConnectionString } from "./db";

test("Hyperdrive is bound and on only on staging; production has neither", () => {
  const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const { env, ...root } = config;
  assert.equal(env.staging.vars.HYPERDRIVE_ENABLED, "true");
  assert.equal(env.staging.hyperdrive[0].binding, "HYPERDRIVE");
  assert.ok(env.staging.hyperdrive[0].id);
  for (const other of [root, env.production]) {
    assert.equal(other.hyperdrive, undefined);
    assert.equal(other.vars?.HYPERDRIVE_ENABLED, undefined);
  }
});

test("only literal true reads the request binding, once per resolution", () => {
  let reads = 0;
  const binding = () => ({ connectionString: `pooled-${++reads}` });
  for (const flag of [undefined, "false", "", "TRUE", " true ", "1", "garbage"]) {
    assert.equal(resolveConnectionString({ HYPERDRIVE_ENABLED: flag, DATABASE_URL: "direct" }, binding), "direct");
  }
  assert.equal(reads, 0);
  const env = { HYPERDRIVE_ENABLED: "true", DATABASE_URL: "direct" };
  assert.equal(resolveConnectionString(env, binding), "pooled-1");
  assert.equal(resolveConnectionString(env, binding), "pooled-2");
});

test("unavailable, empty and throwing bindings preserve the direct pg path", () => {
  const env = { HYPERDRIVE_ENABLED: "true", DATABASE_URL: "direct" };
  assert.equal(resolveConnectionString(env, () => undefined), "direct");
  for (const connectionString of ["", "  "]) {
    assert.equal(resolveConnectionString(env, () => ({ connectionString })), "direct");
  }
  assert.equal(resolveConnectionString(env, () => { throw new Error("no context"); }), "direct");
  assert.equal(resolveConnectionString(env, () => ({
    get connectionString(): string { throw new Error("unavailable"); },
  })), "direct");
  assert.equal(resolveConnectionString({}, () => undefined), undefined);
});

test("the default binding reader resolves OpenNext's current request and handles a missing string", t => {
  const key = Symbol.for("__cloudflare-context__");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
  });
  const binding: { connectionString?: string } = {};
  Object.defineProperty(globalThis, key, { configurable: true, value: { env: { HYPERDRIVE: binding } } });
  const env = { HYPERDRIVE_ENABLED: "true", DATABASE_URL: "direct" };
  assert.equal(resolveConnectionString(env), "direct");
  binding.connectionString = "pooled";
  assert.equal(resolveConnectionString(env), "pooled");
});
