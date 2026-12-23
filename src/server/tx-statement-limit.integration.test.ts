import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Client } from "pg";
import { tx } from "./db";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// tx()'s statementLimitMs on a real connection: it cuts a slow statement and is gone when the transaction ends.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
test.before(async () => { clone = await cloneTestDatabase(); });
test.after(async () => { await clone?.cleanup(); });

const limitOf = async (client: Client) => (await client.query<{ statement_timeout: string }>("SHOW statement_timeout")).rows[0].statement_timeout;
/** Runs one tx() and keeps its connection open afterwards, to read the setting on the same connection. */
async function around(work: (client: Client) => Promise<unknown>, statementLimitMs?: number) {
  let kept: Client | undefined, close = async () => {}, inside = "", failed: unknown;
  try {
    await tx(randomUUID(), async client => {
      kept = client;
      const end = client.end.bind(client) as () => Promise<void>;
      close = end;
      (client as { end: unknown }).end = async () => {};
      inside = await limitOf(client);
      await work(client);
    }, { pin: false }, { readOnly: true, statementLimitMs });
  } catch (error) { failed = error; }
  try { return { inside, after: await limitOf(kept!), failed }; } finally { await close(); }
}

test("the limit holds inside the transaction and ends with it, after a commit and after a rollback", async () => {
  const usual = await around(async () => {});
  assert.equal(usual.failed, undefined);
  assert.equal(usual.inside, usual.after, "without the option the transaction keeps the connection's own setting");
  const committed = await around(async () => {}, 1_500);
  assert.deepEqual(committed, { inside: "1500ms", after: usual.after, failed: undefined });
  const started = Date.now();
  const cut = await around(client => client.query("SELECT pg_sleep(30)"), 200);
  assert.ok(cut.failed, "the slow statement is cancelled");
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual([cut.inside, cut.after], ["200ms", usual.after]);
});
