import assert from "node:assert/strict";
import test from "node:test";
import { assertIdPurgeTarget, ID_PURGE_BUCKET, idPurgeMayDelete } from "./id-purge-guard";
import { runIdPurge } from "../../id-purge-cron.mjs";

test("ID purge accepts only private ID relative keys", () => {
  for (const path of ["org/document/front", "org/document/front.wm", "photo.jpg"]) {
    assert.doesNotThrow(() => assertIdPurgeTarget({ bucket: ID_PURGE_BUCKET, path }));
  }
  for (const bucket of ["lease-documents-private", "ticket-photos-private", ""]) {
    assert.throws(() => assertIdPurgeTarget({ bucket, path: "org/photo.jpg" }));
  }
  for (const path of ["", " ", "../x", "/abs", "a\\b", "a/../b"]) {
    assert.throws(() => assertIdPurgeTarget({ bucket: ID_PURGE_BUCKET, path }));
  }
});

test("ID purge permits only the ID photo kind", () => {
  assert.equal(idPurgeMayDelete("id_photo"), true);
  for (const kind of [
    "",
    "lease_document",
    "audit_trail",
    "ticket_photo",
    "move_in_photo",
    "contract",
    "signature_image",
    "message_attachment",
    "files",
    "identity_document_access_log",
    "esign_envelopes",
    "esign_documents",
  ]) {
    assert.equal(idPurgeMayDelete(kind), false);
  }
});

test("runner clamps bounds and rolls back a whole invalid returned batch", async () => {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const client = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (sql.includes("FROM public.platform_settings")) return { rows: [{ value: "on" }] };
      if (sql.includes("FROM public.purge_due_identity_documents")) {
        return {
          rows: [
            { document_id: "one", storage_bucket: ID_PURGE_BUCKET, storage_path: "ok/front" },
            { document_id: "two", storage_bucket: "lease-documents-private", storage_path: "lease.pdf" },
          ],
        };
      }
      return { rows: [] };
    },
  };
  await assert.rejects(
    runIdPurge(client, {
      limit: 99999,
      maxBatches: 99999,
      assertTarget: assertIdPurgeTarget,
    }),
    /Unsafe ID purge target/,
  );
  const purge = calls.find((call) => call.sql.includes("FROM public.purge_due_identity_documents"));
  assert.deepEqual(purge?.params, [1000]);
  assert.equal(calls.some((call) => call.sql === "ROLLBACK"), true);
  assert.equal(calls.filter((call) => call.sql.includes("INSERT INTO public.audit_log")).length, 1);
});

test("dry-run calls preview once and performs no persistent writes", async () => {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const client = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (sql.includes("FROM public.platform_settings")) return { rows: [{ value: "on" }] };
      return {
        rows: sql.includes("FROM public.preview_due_identity_documents")
          ? [
              { document_id: "one", storage_bucket: ID_PURGE_BUCKET, storage_path: "ok/front", consent_rows_would_delete: "3" },
              { document_id: "one", storage_bucket: ID_PURGE_BUCKET, storage_path: "ok/back", consent_rows_would_delete: "3" },
            ]
          : [],
      };
    },
  };
  const result = await runIdPurge(client, {
    dryRun: true,
    limit: -4,
    maxBatches: 0,
    assertTarget: assertIdPurgeTarget,
  });
  assert.equal(result.dryRun, true);
  assert.equal(result.wouldDelete, 1);
  assert.equal(result.consentRowsWouldDelete, 3);
  assert.deepEqual(result.byBucket, { [ID_PURGE_BUCKET]: 1 });
  assert.equal(calls.some((call) => /\bDELETE\b/.test(call.sql)), false);
  assert.equal(calls.some((call) => call.sql.includes("FROM public.purge_due_identity_documents")), false);
  assert.deepEqual(
    calls.find((call) => call.sql.includes("FROM public.preview_due_identity_documents"))?.params,
    [1],
  );
  // F25-AC5: the count-only mode writes no run summary either.
  assert.equal(calls.some((call) => /\b(INSERT|UPDATE|DELETE)\b/.test(call.sql)), false);
});

test("global OFF, missing, invalid and read-error do no work or DB writes", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  for (const value of ["off", undefined, null, true, "ON", "read_error"]) {
    for (const dryRun of [false, true]) {
      const calls: string[] = [];
      const client = {
        async query(sql: string) {
          calls.push(sql);
          if (sql.includes("FROM public.platform_settings")) {
            if (value === "read_error") throw new Error("unavailable");
            return { rows: value === undefined ? [] : [{ value }] };
          }
          // Transaction control and local role setup are not persistent writes.
          assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK|SET LOCAL ROLE|SELECT set_config)/);
          return { rows: [] };
        },
      };
      const before = logs.length;
      const result = await runIdPurge(client, { dryRun });
      assert.equal(result.disabled, true);
      assert.equal(result.documents, 0);
      assert.equal(result.batches, 0);
      assert.equal(calls.filter((sql) => sql.includes("FROM public.platform_settings")).length, 1);
      assert.equal(calls.some((sql) => /\b(INSERT|UPDATE|DELETE|purge_due_identity_documents|preview_due_identity_documents)\b/.test(sql)), false);
      assert.equal(logs.length, before + 1);
      assert.deepEqual(JSON.parse(logs.at(-1)!), {
        event: "id-purge", status: "disabled",
        reason: value === "read_error" ? "read_error"
          : value === undefined ? "missing" : value === "off" ? "off" : "invalid",
      });
    }
  }
});

test("fresh DB modes select scheduled dry-run and real purge without a bypass", async () => {
  let value = "dry_run";
  const calls: { sql: string; params?: unknown[] }[] = [];
  const client = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (sql.includes("FROM public.platform_settings")) return { rows: [{ value }] };
      if (sql.includes("FROM public.preview_due_identity_documents")) {
        return { rows: [{ document_id: "one", storage_bucket: ID_PURGE_BUCKET, storage_path: "ok/front" }] };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const dry = await runIdPurge(client);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.wouldDelete, 1);
  assert.equal(calls.some(({ sql }) => /\bDELETE\b|FROM public.purge_due_identity_documents/.test(sql)), false);
  // F25-AC5: scheduled dry-run is also strictly read-only.
  assert.equal(calls.some(({ sql }) => /\b(INSERT|UPDATE|DELETE)\b/.test(sql)), false);
  calls.length = 0;
  value = "on";
  const real = await runIdPurge(client);
  assert.equal(real.disabled, false);
  assert.equal(real.dryRun, false);
  assert.equal(calls.some(({ sql }) => sql.includes("FROM public.purge_due_identity_documents")), true);
  assert.equal(calls.some(({ sql }) => sql.includes("DELETE FROM id_upload_slots")), true);
});

test("F25 count-only failure does not write a run-summary audit", async () => {
  const calls: string[] = [];
  const client = {
    async query(sql: string) {
      calls.push(sql);
      if (sql.includes("FROM public.platform_settings")) return { rows: [{ value: "dry_run" }] };
      if (sql.includes("FROM public.preview_due_identity_documents")) throw new Error("preview unavailable");
      return { rows: [] };
    },
  };
  await assert.rejects(() => runIdPurge(client), /preview unavailable/);
  assert.equal(calls.some(sql => /\b(INSERT|UPDATE|DELETE)\b/.test(sql)), false);
});
