import "./load-local-env";
// Before "wrangler": sets WRANGLER_LOG_PATH so a slow or hung run can dump the wrangler log (CoS 12/15).
import { dirStats, loopLagMonitor, phaseClock, removeOwnLogDir, watchdog, withDeadline, wranglerLogTail, writeLineSync } from "./id-worker-diagnostics";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "pg";
import { unstable_dev, type Unstable_DevWorker } from "wrangler";
import { ID_NOTICE_SHA256 } from "../lib/id-notice";
import { SAMPLE_JPEG_BASE64 } from "../lib/idv";
import { embedIdWatermarkMark } from "../lib/jpeg-size";
import { USERS } from "./ids";
import { parseIdKey } from "./id-keys";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://condola:condola@127.0.0.1:5432/condola";
const marked = embedIdWatermarkMark(Buffer.from(SAMPLE_JPEG_BASE64, "base64"));
if (!marked) throw new Error("sample jpeg has no watermark mark");
const PHOTO = Buffer.from(marked);
const SLOTS = ["front", "selfie"] as const;
const PER_PHOTO_MS = 2000;
// Just under the 180 s test timeout, so the dump prints before the runner cancels the test.
const WATCHDOG_MS = 170_000;
const LOOP_BEAT_MS = 5_000;
// Teardown runs after every assert has passed; a slow step is logged and skipped, never waited on past this.
const TEARDOWN_STEP_MS = 30_000;

function keyMaterial(name: string) {
  const current = process.env[name]?.trim() ?? "";
  if (current && parseIdKey(current)) return current;
  const generated = randomBytes(32).toString("base64");
  process.env[name] = generated;
  return generated;
}

function bundleHas(needle: string) {
  const root = path.join(ROOT, ".open-next/server-functions/default");
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(file)) return true;
        continue;
      }
      if (!/\.(?:mjs|js)$/.test(entry.name)) continue;
      if (readFileSync(file).includes(needle)) return true;
    }
    return false;
  };
  return walk(root);
}

async function withDb<T>(fn: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function clearLease(leaseId: string) {
  await withDb(async (client) => {
    const docs = await client.query<{ id: string }>(`SELECT id::text FROM identity_documents WHERE lease_id = $1`, [leaseId]);
    await client.query("BEGIN");
    try {
      if (docs.rows.length) {
        await client.query(`SELECT set_config('app.allow_id_access_log_delete', $1, true)`, [
          docs.rows.map((row) => row.id).join(","),
        ]);
        await client.query(`DELETE FROM identity_documents WHERE lease_id = $1`, [leaseId]);
      }
      await client.query(`DELETE FROM id_upload_slots WHERE lease_id = $1`, [leaseId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

test("the built worker uploads and finalizes an ID photo with bundled fonts", { timeout: 180_000 }, async (t) => {
  // Phase timings print on pass and fail; the watchdog fires before the 180 s timeout so a stall says where it was.
  // Synchronous stderr: a line lands in the CI log even if the loop stalls or the process is killed next.
  const report = (line: string) => {
    writeLineSync(line);
    try { t.diagnostic(line); } catch { /* the test context may already be finished */ }
  };
  const clock = phaseClock(report);
  const cancelWatchdog = watchdog(WATCHDOG_MS, () => {
    report(`[id-worker] watchdog: still in phase ${clock.current()} after ${clock.elapsed()}ms; wrangler log tail follows`);
    report(wranglerLogTail());
  });
  // Event-loop lag beats tell a blocked loop (missing beats, then a big lag) from an await that never resolves.
  const stopBeats = loopLagMonitor(LOOP_BEAT_MS, report, () => clock.current());
  // t.after also covers a failure before the try below (bundle, seed or session asserts).
  t.after(async () => {
    try {
      await withDeadline(removeOwnLogDir(), TEARDOWN_STEP_MS);
    } finally {
      cancelWatchdog();
      stopBeats();
    }
  });
  clock.phase("bundle-check");
  const serverDir = path.join(ROOT, ".open-next/server-functions/default");
  assert.ok(existsSync(path.join(ROOT, ".open-next/worker.js")), "run npm run cf:build before this test");
  assert.ok(existsSync(serverDir), "OpenNext server bundle is missing");
  const cjk = readFileSync(path.join(ROOT, "public/fonts/DroidSansFallback-subset.ttf")).subarray(0, 48).toString("base64");
  const latin = readFileSync(path.join(ROOT, "src/server/fonts/DejaVuSans.ttf")).subarray(0, 48).toString("base64");
  assert.equal(bundleHas(cjk), false, "font bytes are inlined in the server bundle; keep them as Wrangler Data modules");
  assert.equal(bundleHas(latin), false, "font bytes are inlined in the server bundle; keep them as Wrangler Data modules");

  const lease = await withDb(async (client) => {
    const found = await client.query<{ lease_id: string }>(
      `SELECT l.id::text AS lease_id
         FROM lease_parties lp
         JOIN contacts c ON c.id = lp.contact_id
         JOIN leases l ON l.id = lp.lease_id
        WHERE c.user_id = $1 AND lp.role = 'primary'
        LIMIT 1`,
      [USERS.tenant2],
    );
    return found.rows[0]?.lease_id ?? "";
  });
  assert.ok(lease, "seed a primary lease for the demo tenant before this test");
  clock.phase("seed");
  await clearLease(lease);

  const token = randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await withDb((client) =>
    client.query(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')`,
      [USERS.tenant2, tokenHash],
    ),
  );

  const configDir = path.join(tmpdir(), `condola-worker-${process.pid}`);
  const configPath = path.join(configDir, "wrangler.json");
  let worker: Unstable_DevWorker | null = null;
  try {
    clock.phase("boot");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          name: "condola-id-worker-test",
          main: path.join(ROOT, "custom-worker.mjs"),
          compatibility_date: "2026-10-01",
          compatibility_flags: ["nodejs_compat"],
          assets: { directory: path.join(ROOT, ".open-next/assets"), binding: "ASSETS" },
          rules: [{ type: "Data", globs: ["**/*.ttf"], fallthrough: true }],
        },
        null,
        2,
      ),
    );
    worker = await unstable_dev(path.join(ROOT, "custom-worker.mjs"), {
      config: configPath,
      local: true,
      bundle: true,
      inspect: false,
      logLevel: "error",
      vars: {
        DATABASE_URL,
        ID_DOC_ENCRYPTION_KEY: keyMaterial("ID_DOC_ENCRYPTION_KEY"),
        ID_DOC_HMAC_KEY: keyMaterial("ID_DOC_HMAC_KEY"),
        ID_DOC_SIGNING_SECRET: keyMaterial("ID_DOC_SIGNING_SECRET"),
        DEMO_MODE: "false",
      },
      experimental: { disableExperimentalWarning: true, forceLocal: true, disableDevRegistry: true },
    });

    clock.phase("warmup");
    const cookie = `condola_session=${token}; condola_portal_role=tenant; condola_lease=${lease}`;
    const warmup = await worker.fetch("http://127.0.0.1/login");
    await warmup.arrayBuffer();
    assert.ok(warmup.status < 500, `worker warmup failed: ${warmup.status}`);

    clock.phase("render-notice");
    const noticePage = await worker.fetch("http://127.0.0.1/t/id", { headers: { cookie } });
    const html = await noticePage.text();
    assert.equal(noticePage.status, 200);
    const noticeAcceptance = Object.fromEntries(["noticeSha", "fullTextSha", "uploadTextSha", "noticeBinding"].map(name => {
      const field = html.match(new RegExp(`<input\\b(?=[^>]*\\bname="${name}")(?=[^>]*\\bvalue="([0-9a-f]{64})")[^>]*>`));
      assert.ok(field, `rendered ID notice field missing: ${name}`);
      return [name, field[1]];
    }));

    assert.equal(noticeAcceptance.noticeSha, ID_NOTICE_SHA256);
    clock.phase("acknowledge");
    const acknowledged = await worker.fetch("http://127.0.0.1/api/id-documents/finalize", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ action: "acknowledge", leaseId: lease, consent: true, noticeSha: noticeAcceptance.noticeSha }),
    });
    assert.equal(acknowledged.status, 200, await acknowledged.text());

    for (const slot of SLOTS) {
      clock.phase(`upload:${slot}`);
      const started = performance.now();
      const uploaded = await worker.fetch("http://127.0.0.1/api/id-documents/photo", {
        method: "POST",
        headers: {
          cookie,
          "content-type": "image/jpeg",
          "x-id-slot": slot,
          "x-id-lease": lease,
        },
        body: PHOTO,
      });
      const uploadMs = performance.now() - started;
      const uploadBody = await uploaded.text();
      assert.equal(uploaded.status, 200, uploadBody);
      assert.ok(uploadMs < PER_PHOTO_MS, `${slot} upload took ${Math.round(uploadMs)}ms`);
    }

    clock.phase("finalize");
    const started = performance.now();
    const finalized = await worker.fetch("http://127.0.0.1/api/id-documents/finalize", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ leaseId: lease, docType: "passport", number: "E1234567", consent: true, ...noticeAcceptance }),
    });
    const finalizeMs = performance.now() - started;
    const finalizeBody = await finalized.text();
    assert.equal(finalized.status, 200, finalizeBody);
    assert.equal(JSON.parse(finalizeBody).ok, true);
    assert.ok(
      finalizeMs < PER_PHOTO_MS * SLOTS.length,
      `finalize took ${Math.round(finalizeMs)}ms for ${SLOTS.length} photos`,
    );

    clock.phase("verify");
    // Inline instead of withDb so each await is its own phase (a 12/18 Mac red stalled here).
    const verifyClient = new Client({ connectionString: DATABASE_URL });
    clock.phase("verify:client-created");
    await verifyClient.connect();
    clock.phase("verify:connect-resolved");
    type Stored = { n: number; originals: number; receipts: number; acknowledged: boolean };
    let stored: Stored | undefined;
    try {
      const row = await verifyClient.query<Stored>(
        `SELECT (SELECT count(*)::int
                   FROM id_document_wm_objects w
                  WHERE w.path LIKE d.org_id::text || '/' || d.id::text || '/%'
                    AND octet_length(w.ciphertext) > 0) AS n,
                (SELECT count(*)::int
                   FROM id_document_objects o
                  WHERE o.path LIKE d.org_id::text || '/' || d.id::text || '/%'
                    AND octet_length(o.ciphertext) > 0) AS originals,
                (SELECT count(*)::int FROM id_document_consents e
                  WHERE e.org_id = d.org_id AND e.document_id = d.id AND e.lease_id = d.lease_id
                    AND e.contact_id = d.contact_id AND e.accepted_by = $2
                    AND e.document_sha256 = d.sha256_ciphertext AND e.accepted_at = d.accepted_upload_at
                    AND e.notice_sha256 = $3 AND e.full_notice_sha256 = $4 AND e.upload_page_sha256 = $5) AS receipts,
                EXISTS (SELECT 1 FROM id_upload_acknowledgements a
                         WHERE a.lease_id = d.lease_id AND a.user_id = $2) AS acknowledged
           FROM identity_documents d
          WHERE d.lease_id = $1 AND d.deleted_at IS NULL`,
        [lease, USERS.tenant2, noticeAcceptance.noticeSha, noticeAcceptance.fullTextSha, noticeAcceptance.uploadTextSha],
      );
      clock.phase("verify:query-resolved");
      stored = row.rows[0];
    } finally {
      clock.phase("verify:ending");
      await verifyClient.end();
      clock.phase("verify:end-resolved");
    }
    assert.equal(stored?.originals, SLOTS.length);
    assert.equal(stored?.n, SLOTS.length);
    assert.equal(stored?.receipts, 1, "the rendered notice is bound to the accepted photo revision");
    assert.equal(stored?.acknowledged, false, "finalization consumes the temporary acknowledgement");
    clock.phase("done");
  } finally {
    // The watchdog stays armed through teardown so a hang in worker.stop() is reported too; t.after cancels it.
    clock.phase("teardown");
    if (worker) {
      if ((await withDeadline(worker.stop(), TEARDOWN_STEP_MS)) === "timeout") {
        report(`[id-worker] teardown: worker.stop() still pending after ${TEARDOWN_STEP_MS}ms; continuing`);
        clock.phase("teardown:stop-timeout");
      } else {
        clock.phase("teardown:stop-resolved");
      }
    }
    const config = await dirStats(configDir);
    report(
      `[id-worker] teardown: configDir ${configDir} files=${config.files} bytes=${config.bytes}` +
        `${config.truncated ? " truncated" : ""}${config.error ? ` error=${config.error}` : ""}`,
    );
    // Async delete: a synchronous recursive rm blocks the event loop (no beats, no watchdog) on a busy disk.
    // A failed delete is logged, never fails a passing test, and never skips the DB cleanup below.
    let removeFailed = false;
    const removed = await withDeadline(
      rm(configDir, { recursive: true, force: true, maxRetries: 3 }).catch((error: NodeJS.ErrnoException) => {
        removeFailed = true;
        report(`[id-worker] teardown: removing configDir failed: ${error.code ?? "error"}`);
      }),
      TEARDOWN_STEP_MS,
    );
    if (removed === "timeout") {
      report(`[id-worker] teardown: removing configDir still pending after ${TEARDOWN_STEP_MS}ms; continuing`);
      clock.phase("teardown:config-timeout");
    } else {
      clock.phase(removeFailed ? "teardown:config-failed" : "teardown:config-removed");
    }
    await withDb((client) => client.query(`DELETE FROM auth_sessions WHERE token_hash = $1`, [tokenHash])).catch(() => undefined);
    clock.phase("teardown:sessions-deleted");
    await clearLease(lease).catch(() => undefined);
    clock.phase("teardown:lease-cleared");
  }
});
