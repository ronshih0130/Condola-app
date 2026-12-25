import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import { serialize } from "pg-protocol";
import { POST } from "../app/api/vendor-documents/route";
import { POST as PDF } from "../app/api/vendor-documents/pdf/route";
import { POST as SCAN } from "../app/api/vendor-documents/scan/route";
import { BYTEA_CHUNK } from "./id-bytes";
import type { VendorDocument } from "./vendor-receipt-rules";

const { prepareValue } = createRequire(import.meta.url)("pg/lib/utils") as { prepareValue: (v: unknown) => unknown };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const cap = 64 * 1024;
const token = "x".repeat(43);
function request(fields: Record<string, unknown>) {
  return new Request("http://localhost/api/vendor-documents", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, ...fields }),
  });
}

// J5.11 / VEN-21. Real routes, transactions, PDF renderer and bundled CJK font.
// Only the asset fetch and pg transport are local stand-ins.
function receiptDb(t: TestContext) {
  const org_id = randomUUID(), day = "2026-01-01";
  const profile = { id: randomUUID(), org_id, contact_id: randomUUID(), kind: "business", current_version: 1,
    display_name: "Fixture vendor", business_name: "測試水電行", representative_name: "測試代表",
    tax_id: "04595257", phone_e164: "+12025550100", address: "測試地址", qualification_attested_at: day,
    seal_file_id: randomUUID(), vendor_code: "J511" };
  const ticket = { id: randomUUID(), org_id, assigned_vendor_contact_id: profile.contact_id, status: "closed",
    work_address: "測試工地", ticket_number: "1001",
    final_cost_minor: "80000", type_fields: { pricing: { mode: "lump_sum" } } };
  const grant = { id: randomUUID(), org_id, job_id: randomUUID(), ticket_id: ticket.id, vendor_profile_id: profile.id,
    buyer_selection: { kind: "company", name: "測試買方", address: "測試地址", tax_id: "04595257" } };
  let seal: Buffer = readFileSync("public/favicon-32x32.png");
  const issued_at = day + " 10:00:00+00";
  const priorOrigin = process.env.APP_URL;
  process.env.APP_URL = "http://localhost";
  t.after(() => { if (priorOrigin === undefined) delete process.env.APP_URL; else process.env.APP_URL = priorOrigin; });
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.pathname, "/fonts/DroidSansFallback-subset.ttf");
    return new Response(readFileSync("public/fonts/DroidSansFallback-subset.ttf"));
  });

  let pdf: Buffer = Buffer.alloc(0), scan: Buffer = Buffer.alloc(0);
  let snapshot: { document: VendorDocument }, pdfSha: unknown, key: unknown;
  let reads = 0, inserts = 0, verified = 0, rollbacks = 0;
  const faults = { badStage: false, shortRead: false, badDigest: false };
  const outbound: number[] = [], inbound: number[] = [];
  const stages = new Map<string, Buffer[]>();
  const tx = new Set<Client>();
  t.mock.method(Client.prototype, "connect", async () => undefined);
  t.mock.method(Client.prototype, "end", async () => { outbound.push(serialize.end().length); });
  t.mock.method(Client.prototype, "query", async function (this: Client, sql: string, values: unknown[] = []) {
    if (sql === "BEGIN") tx.add(this);
    assert.ok(tx.size === 1 && tx.has(this), "one transaction client");
    if (values.length) {
      outbound.push(serialize.parse({ text: sql }).length, serialize.bind({ values, valueMapper: prepareValue }).length,
        serialize.describe({ type: "P" }).length, serialize.execute().length, serialize.sync().length);
    } else outbound.push(serialize.query(sql).length);

    function reply(...rows: Record<string, unknown>[]) {
      // tag + length + field count, then a length and the text-format payload per field.
      for (const row of rows) {
        let n = 7;
        for (const v of Object.values(row)) {
          n += 4 + (v == null ? 0 : Buffer.isBuffer(v) ? 2 + v.length * 2
            : Buffer.byteLength(typeof v === "object" ? JSON.stringify(v) : String(v)));
        }
        inbound.push(n);
      }
      return { rows };
    }
    function slices(bytes: Buffer, extra: Record<string, unknown> = {}) {
      if (!sql.includes("substring(")) return reply({ ...extra, bytes });
      assert.match(sql, /octet_length\(bytes\)/i);
      assert.ok(sql.includes(`substring(bytes from g.i for $${values.length}::int)`));
      assert.ok(sql.includes(`generate_series(1, octet_length(bytes), $${values.length}::int)`));
      assert.match(sql, /ORDER BY .*g\.i/i);
      const size = Number(values.at(-1));
      assert.equal(size, BYTEA_CHUNK);
      const rows = [];
      for (let off = 0; off < bytes.length; off += size) {
        rows.push({ ...extra, i: off + 1, n: bytes.length, chunk: bytes.subarray(off, off + size) });
      }
      if (bytes === pdf) {
        reads += rows.length;
        if (faults.shortRead) rows.splice(1, 1);
        if (faults.badDigest) {
          rows[0].chunk = Buffer.from(rows[0].chunk);
          rows[0].chunk[0] ^= 1;
        }
      }
      return reply(...rows);
    }
    // VEN-01: the row is named by what staff shared of the repair.
    if (sql.includes("AS vendor_link")) return reply({ feature_flags: { vendor_link: true }, vendor_link: { enabled: true, allowed_org_ids: [org_id] } });
    if (sql.includes("j.shared_description")) return reply({ id: grant.job_id, shared: "水電維修", category: "plumbing" });
    if (sql === "ROLLBACK") rollbacks++;
    if (sql === "COMMIT" || sql === "ROLLBACK") { tx.clear(); stages.clear(); return reply(); }
    if (/^(BEGIN|SET LOCAL|SELECT set_config|SELECT key FROM platform_settings)/.test(sql)
      || /pg_advisory_xact_lock|INSERT INTO audit_log|FROM repair_vendor_jobs|b025_received_summary/.test(sql)) return reply();
    if (sql.includes("SELECT environment")) return reply({ environment: "live" });
    if (sql.includes("SELECT f.value")) return reply({ value: { enabled: true, allowed_org_ids: [org_id] },
      feature_flags: { vendor_documents: true } });
    if (sql.includes("FROM vendor_document_grants")) return reply(grant);
    if (sql.includes("FROM maintenance_tickets")) return reply(ticket);
    if (sql.startsWith("UPDATE vendor_profiles")) return { ...reply(), rowCount: 1 };
    if (sql.includes("INSERT INTO vendor_profile_versions")) return reply({ id: randomUUID(), version: ++profile.current_version });
    if (sql.includes("FROM vendor_profiles")) return reply(profile);
    if (sql.includes("FROM vendor_profile_versions")) {
      if (sql.includes("SELECT snapshot")) return reply({ snapshot: { seal: { sha256: digest(seal) } } });
      if (sql.includes("SELECT id::text")) return reply({ id: randomUUID() });
      return reply(profile);
    }
    if (sql.includes("AS today")) return reply({ today: day });
    if (sql.includes("next_vendor_document_seq")) return reply({ seq: "1", issued_at });
    if (sql.includes("current_user=")) return reply({ allowed: true });
    if (sql.includes("b025_record_received")) return reply({ id: randomUUID() });
    if (sql.includes("b025_read_profile_seal")) return slices(seal, { mime_type: "image/png", sha256: digest(seal) });
    if (sql.includes("FROM vendor_documents")) {
      if (!pdf.length) return reply();
      const { id, items, doc_no, kind } = snapshot.document;
      const meta = { id, ticket_id: ticket.id, vendor_profile_id: profile.id, kind, reissued_from: null };
      if (sql.includes("idempotency_key")) return values[1] === key ? reply(meta) : reply();
      if (sql.includes("SELECT id::text,kind,doc_no")) return reply({ id, kind, doc_no, status: "issued", issued_at });
      const row = sql.includes("SELECT items FROM") ? { items } : {
        ...meta, org_id, status: "issued", voided_at: null, void_reason: null, issued_at, pdf_sha256: pdfSha,
        snapshot, version: 1, sha256: pdfSha, seal_present: true,
      };
      return sql.includes("substring(") ? slices(Buffer.from(JSON.stringify(row)), { idx: 1 }) : reply(row);
    }
    const stage = sql.match(/pg_temp\.b025_parts_\w+/)?.[0];
    if (sql.startsWith("CREATE TEMP TABLE")) {
      assert.ok(stage && !stages.has(stage) && sql.includes("ON COMMIT DROP"));
      stages.set(stage, []);
      return reply();
    }
    if (sql.startsWith("INSERT INTO pg_temp.")) {
      const parts = stages.get(stage!);
      assert.ok(parts && Buffer.isBuffer(values[1]));
      assert.equal(values[0], parts.length);
      parts.push(values[1]);
      return reply();
    }
    if (sql.includes("b025_paper_scan_history")) return reply();
    if (sql.includes("b025_store_profile_seal")) {
      seal = stage ? Buffer.concat(stages.get(stage)!) : values[4] as Buffer;
      return reply({ id: randomUUID(), sha256: digest(seal) });
    }
    if (sql.includes("b025_attach_paper_scan")) {
      scan = stage ? Buffer.concat(stages.get(stage)!) : values[5] as Buffer;
      return reply({ id: randomUUID() });
    }
    if (sql.includes("b025_read_paper_scan")) return slices(scan, { mime_type: "application/pdf", sha256: digest(scan) });
    if (sql.includes("INSERT INTO vendor_documents")) {
      key = values.at(-1);
      pdfSha = values.find(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v));
      return reply();
    }
    if (sql.includes("INSERT INTO vendor_document_pdf_bytes") || sql.includes("INSERT INTO public.vendor_document_pdf_bytes")) {
      inserts++;
      if (Buffer.isBuffer(values[2])) { // original single Bind
        pdf = values[2];
        snapshot = JSON.parse(String(values[3]));
      } else {
        assert.match(sql, /string_agg\(part, ''::bytea ORDER BY seq\)/i);
        assert.match(sql, /RETURNING octet_length\(bytes\) = \$3::int AND sha256\(bytes\) = decode\(\$4, 'hex'\)/);
        const [jsonStage, pdfStage] = sql.match(/pg_temp\.b025_parts_\w+/g)!;
        snapshot = JSON.parse(Buffer.concat(stages.get(jsonStage)!).toString());
        const assembled = Buffer.concat(stages.get(pdfStage)!);
        if (faults.badStage) assembled[0] ^= 1;
        verified++;
        if (values[2] !== assembled.length || values[3] !== digest(assembled)) return reply({ ok: false });
        pdf = assembled;
      }
      return reply({ ok: true });
    }
    if (stage && sql.includes("sha256(bytes)")) {
      const bytes = Buffer.concat(stages.get(stage)!);
      assert.match(sql, /octet_length\(bytes\) = \$1/);
      assert.match(sql, /sha256\(bytes\) = decode\(\$2, 'hex'\)/);
      verified++;
      return reply({ ok: values[0] === bytes.length && values[1] === digest(bytes) });
    }
    if (sql.includes("vendor_document_pdf_bytes")) return slices(pdf);
    assert.fail("unexpected SQL: " + sql);
  });

  function checkSizes() {
    const largest = Math.max(...outbound), row = Math.max(...inbound);
    t.diagnostic(`PDF ${pdf.length} bytes, largest outbound ${largest}, largest DataRow ${row}, PDF slices ${reads}`);
    assert.ok(largest <= cap && row <= cap, `J511 oversized protocol message: outbound ${largest}, DataRow ${row}`);
  }
  const idempotencyKey = randomUUID();
  return {
    issue: (tradeItems?: unknown) => POST(request({ action: "issue", kind: "receipt", documentDate: day,
      idempotencyKey, received: { requestId: randomUUID(), amountMinor: "800" }, tradeItems })),
    stats: () => ({ pdf, seal, reads, inserts, verified, rollbacks }), faults, checkSizes,
  };
}

test("J5.11 paid receipt issue and download fit the PostgreSQL message limit", async t => {
  const db = receiptDb(t);
  const issue = await db.issue();
  assert.equal(issue.status, 200);
  const stored = await issue.json();
  const download = await PDF(request({ documentId: stored.document.id }));
  assert.equal(download.status, 200);
  const { pdf, reads, inserts, verified } = db.stats();
  assert.equal(inserts, 1);
  assert.ok(pdf.length > cap && pdf.length > 5 * BYTEA_CHUNK && pdf.subarray(0, 5).toString() === "%PDF-");
  assert.equal(digest(Buffer.from(await download.arrayBuffer())), stored.sha256);
  db.checkSizes();
  assert.equal(reads, Math.ceil(pdf.length / BYTEA_CHUNK));
  assert.equal(verified, 2);
});

test("J5.11 large CJK trade snapshots and paper scans fit in both directions", async t => {
  const db = receiptDb(t);
  const lines = Array.from({ length: 100 }, () => ({ name: "維修".repeat(100), quantity: "1",
    unit: "件", unit_price_minor: "8", category: "service" }));
  assert.ok(Buffer.byteLength(JSON.stringify(lines)) > cap);
  const issue = await db.issue(lines);
  assert.equal(issue.status, 200);
  const { document } = await issue.json();
  assert.deepEqual(document.items.map((line: { name: string }) => line.name), lines.map(line => line.name));
  const replay = await db.issue();
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json()).document, document);
  assert.equal(db.stats().inserts, 1);
  const scan = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(5 * 1024 * 1024 - 5, 1)]);
  const added = await POST(request({ action: "attach_scan", documentId: document.id, requestId: randomUUID(),
    mimeType: "application/pdf", base64: scan.toString("base64") }));
  assert.equal(added.status, 200);
  const download = await SCAN(request({ scanId: (await added.json()).id }));
  assert.equal(download.status, 200);
  assert.equal(digest(Buffer.from(await download.arrayBuffer())), digest(scan));
  db.checkSizes();
});

test("J5.11 versioned seal update and issuance keep large images inside the RPCs", async t => {
  const db = receiptDb(t);
  const seal = Buffer.concat([db.stats().seal, Buffer.alloc(80 * 1024)]);
  const update = await POST(request({ action: "update_fixed_data", update: {
    expectedVersion: 1, seal: { mimeType: "image/png", base64: seal.toString("base64") },
  } }));
  assert.equal(update.status, 200);
  assert.equal(digest(db.stats().seal), digest(seal));
  assert.equal((await db.issue()).status, 200);
  db.checkSizes();
});

test("J5.11 rejected staging and incomplete or altered PDF reads fail closed", async t => {
  const db = receiptDb(t);
  db.faults.badStage = true;
  assert.equal((await db.issue()).status, 400);
  assert.equal(db.stats().pdf.length, 0);
  assert.equal(db.stats().rollbacks, 1);
  db.faults.badStage = false;
  const { document } = await (await db.issue()).json();
  for (const fault of ["shortRead", "badDigest"] as const) {
    db.faults[fault] = true;
    assert.equal((await PDF(request({ documentId: document.id }))).status, 400);
    db.faults[fault] = false;
  }
  assert.equal(db.stats().rollbacks, 3);
});
