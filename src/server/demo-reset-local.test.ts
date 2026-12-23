// The demo reset runs only on a local database. No database is needed here: a connection is never opened, only counted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test, { mock } from "node:test";
import { Client } from "pg";
import { assertLocalDatabase, resetAndSeed } from "./seed";

const REFUSED = /^The demo reset runs only on a local database/;
const saved = { ...process.env };
test.beforeEach(() => { process.env = { ...saved, HYPERDRIVE_ENABLED: "false" } as NodeJS.ProcessEnv; delete process.env.PGHOST; });
test.after(() => { process.env = saved; });

/** An address with a user and a password, put together here so that none is written down. */
const withUser = (user: string, password = "p") => Object.assign(new URL("postgres://db.example.test/localhost"), { username: user, password }).href;
const local = ["postgres://127.0.0.1:5432/condola", "postgresql://localhost/condola", "postgres://LOCALHOST:55432/condola", "postgres://[::1]:5432/condola",
  "postgres:///condola?host=/var/run/postgresql", "/var/run/postgresql condola", "postgres:///condola"];
const other = [undefined, "", "   ", "postgres://db.staging.example.test:5432/postgres", "postgres://192.0.2.10/condola", "postgres://127.0.0.2/condola",
  // Only contains the word.
  "postgres://localhost.example.test/condola", "postgres://my-localhost/condola", withUser("localhost"), "postgres://db.example.test/condola?application_name=localhost",
  // The driver follows ?host=, not the name in front of it.
  "postgres://localhost/condola?host=db.example.test", "postgres://127.0.0.1/condola?host=db.example.test", "db.example.test/localhost", "postgres://localhost:port/condola"];

test("only the local names, addresses and sockets pass", () => {
  for (const address of local) assert.doesNotThrow(() => assertLocalDatabase(address), String(address));
  for (const address of other) assert.throws(() => assertLocalDatabase(address ?? ""), { message: REFUSED }, String(address));
});

test("an address without a host follows PGHOST, as the driver does", () => {
  process.env.PGHOST = "db.example.test";
  assert.throws(() => assertLocalDatabase("postgres:///condola"), { message: REFUSED });
  process.env.PGHOST = "/var/run/postgresql";
  assert.doesNotThrow(() => assertLocalDatabase("postgres:///condola"));
});

test("resetAndSeed opens no connection to another host, whatever else is set, and goes on with a local one", async () => {
  const connect = mock.method(Client.prototype, "connect", async () => { throw new Error("connecting"); });
  try {
    Object.assign(process.env, { DEMO_MODE: "true", CONDOLA_ENV: "local", CONDOLA_RLS_DISPOSABLE: "YES", NODE_ENV: "test" });
    for (const address of other) {
      if (address === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = address;
      await assert.rejects(resetAndSeed(), { message: REFUSED }, String(address));
    }
    assert.equal(connect.mock.callCount(), 0);
    process.env.DATABASE_URL = local[0];
    await assert.rejects(resetAndSeed(), { message: "connecting" });
    assert.equal(connect.mock.callCount(), 1);
  } finally { connect.mock.restore(); }
});

test("the command says why and ends with an error, without repeating the address", () => {
  for (const address of [withUser("u", "synthetic-word"), ""]) {
    const run = spawnSync(process.execPath, ["--import", "tsx", "src/server/seed.ts"], { encoding: "utf8", timeout: 60_000,
      env: { ...process.env, DATABASE_URL: address, DEMO_MODE: "true", CONDOLA_RLS_DISPOSABLE: "YES" } });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /The demo reset runs only on a local database/);
    assert.doesNotMatch(run.stdout + run.stderr, /synthetic-word|db\.example|Seeded/);
  }
});
