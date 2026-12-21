import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "pg";
import { query, withClient } from "./db";
import { serveSignedPhoto } from "./id-docs";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;

test.before(async () => {
  clone = await cloneTestDatabase();
  await resetAndSeed();
});
test.after(async () => { await clone?.cleanup(); });

async function missingCopy() {
  const { rows: [photo] } = await query<{ id: string; path: string; bucket: string }>(
    `SELECT p.document_id AS id, p.storage_path || '.wm' AS path, p.storage_bucket AS bucket
       FROM identity_document_photos p JOIN identity_documents d ON d.id = p.document_id
       JOIN contacts c ON c.id = d.contact_id
      WHERE c.user_id = $1 AND d.org_id = $2 AND d.deleted_at IS NULL AND p.slot = 'front' LIMIT 1`,
    [USERS.tenant, ORG_ID],
  );
  const params = [photo.bucket, photo.path];
  await query("DELETE FROM id_document_wm_objects WHERE bucket = $1 AND path = $2", params);
  return {
    input: { tokenHash: null, userId: USERS.manager, preferredOrg: ORG_ID, env: "live", documentId: photo.id, slot: "front" },
    key: `${photo.id}:front:wm`,
    count: async () => (await query("SELECT 1 FROM id_document_wm_objects WHERE bucket = $1 AND path = $2", params)).rowCount,
  };
}

async function tryKey(client: Client, key: string) {
  return (await client.query<{ acquired: boolean }>(
    "SELECT pg_try_advisory_xact_lock(hashtext($1)::bigint) AS acquired", [key],
  )).rows[0].acquired;
}

// Observe the actual wait graph. The coordinator blocks the first INSERT but permits both initial reads.
async function waitForBlocked(client: Client, blocker: number, kind: "relation" | "advisory") {
  const deadline = Date.now() + 10_000;
  do {
    const { rows } = await client.query<{ pid: number }>(
      `SELECT pid FROM pg_locks WHERE NOT granted AND locktype = $2
        AND $1::int = ANY(pg_blocking_pids(pid))`, [blocker, kind],
    );
    if (rows.length) return rows[0].pid;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(`did not observe the expected ${kind} wait`);
}

test("F03 concurrent cache misses serialize on the document/slot and reuse one watermark", async () => {
  const { input, key, count } = await missingCopy();
  await withClient(async (coordinator) => {
    const pid = (await coordinator.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const requests: ReturnType<typeof serveSignedPhoto>[] = [];
    await coordinator.query("BEGIN");
    try {
      await coordinator.query("LOCK TABLE id_document_wm_objects IN SHARE MODE");
      const first = serveSignedPhoto(input);
      requests.push(first);
      first.catch(() => {}); // Observed below, including if the wait times out.
      const writer = await waitForBlocked(coordinator, pid, "relation");
      assert.equal(await tryKey(coordinator, key), false);
      const second = serveSignedPhoto(input);
      requests.push(second);
      second.catch(() => {});
      await waitForBlocked(coordinator, writer, "advisory");
    } finally {
      await coordinator.query("ROLLBACK");
      await Promise.allSettled(requests);
    }
    const [first, second] = await Promise.all(requests);
    assert.ok(first && second && first.bytes.length > 0);
    assert.ok(first.bytes.equals(second.bytes));
    assert.equal(await count(), 1);
    assert.equal(await tryKey(coordinator, key), true);
  });
});

test("F03 a failure after the watermark INSERT rolls back and frees the key before disconnect", async t => {
  const { input, key, count } = await missingCopy();
  await withClient(async (observer) => {
    let held = false, released = false;
    const failed = await serveSignedPhoto(input, async client => {
      const original = client.query;
      t.mock.method(client, "query", async function (sql: string, params?: unknown[]) {
        const result = await Reflect.apply(original, client, [sql, params]);
        if (sql.includes("INSERT INTO id_document_wm_objects")) {
          held = !(await tryKey(observer, key));
          throw new Error("injected watermark write failure");
        }
        if (sql === "ROLLBACK") released = await tryKey(observer, key);
        return result;
      });
    });
    assert.equal(failed, null);
    assert.ok(held && released, "a different backend must acquire the same key immediately after ROLLBACK");
    assert.equal(await count(), 0);
    assert.ok(await serveSignedPhoto(input));
    assert.equal(await count(), 1);
  });
});
