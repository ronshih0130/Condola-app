import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { mapDbError, sqlStateForLog } from "../server/errors";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("F25-AC1: the rendered notice acceptance reaches both upload entry points", () => {
  const page = read("src/app/t/id/page.tsx");
  assert.match(page, /createIdNoticeAcceptance\(/, "F25 rendered notice acceptance is missing");
  const flow = read("src/components/idv-flow.tsx");
  for (const field of ["noticeSha", "fullTextSha", "uploadTextSha", "noticeBinding"]) {
    assert.match(flow, new RegExp(`name="${field}"`));
    assert.match(read("src/app/api/id-documents/finalize/route.ts"), new RegExp(`body\\.${field}`));
    assert.match(read("src/server/actions.ts"), new RegExp(`formData\\.get\\("${field}"\\)`));
  }
  assert.match(flow, /JSON\.stringify\(\{ leaseId, docType, number, consent: agreed, \.\.\.noticeAcceptance \}\)/);
  assert.match(flow, /errors\.idNoticeStale/);
});

test("F25-AC4/5: evidence can only be appended by the validated operation and cannot be purged", () => {
  const migration = "supabase/migrations/20261231215000_f25_id_consent_row.sql";
  assert.ok(existsSync(new URL(`../../${migration}`, import.meta.url)), "F25 consent evidence migration missing");
  const sql = read(migration);
  assert.doesNotMatch(sql, /DELETE FROM public\.id_document_consents/i, "F25 photo purge must leave consent evidence intact");
  assert.doesNotMatch(sql, /purge_due_identity_documents/i);
  assert.match(sql, /UNIQUE \(document_id, document_sha256\)/);
  assert.match(sql, /CREATE FUNCTION app\.f25_append_id_consent\(/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.id_document_consents FROM PUBLIC, anon, authenticated, service_role;/);
  assert.match(sql, /GRANT SELECT ON TABLE public\.id_document_consents TO service_role/);
  assert.doesNotMatch(sql, /GRANT[^;]*\b(?:ALL|INSERT|UPDATE|DELETE|TRUNCATE)\b[^;]*ON TABLE public\.id_document_consents/i);
  assert.match(sql, /RAISE EXCEPTION 'ID consent evidence is append-only' USING ERRCODE = '42501'/);
  assert.match(sql, /CREATE TRIGGER f25_id_consent_no_change BEFORE UPDATE OR DELETE ON public\.id_document_consents\s+FOR EACH STATEMENT EXECUTE FUNCTION app\.f25_id_consent_append_only\(\);/);
  assert.match(sql, /CREATE TRIGGER f25_id_consent_no_truncate BEFORE TRUNCATE ON public\.id_document_consents\s+FOR EACH STATEMENT EXECUTE FUNCTION app\.f25_id_consent_append_only\(\);/);
});

test("F25-AC4: the denial SQLSTATE survives transaction error mapping", () => {
  for (const message of ["permission denied for table id_document_consents", "ID consent evidence is append-only"]) {
    const error = Object.assign(new Error(message), { code: "42501" });
    assert.equal(sqlStateForLog(error), "42501");
    assert.equal(sqlStateForLog(mapDbError(error, "caller")), "42501");
  }
});
