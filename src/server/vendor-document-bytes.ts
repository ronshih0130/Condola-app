import type { Client } from "pg";
import { many, one } from "./db";
import { BYTEA_CHUNK, byteaChunks } from "./id-bytes";
import { sha256 } from "./vendor-receipt-pdf";

function integrityFailure(): never {
  throw new Error("vendor_document_integrity_failure");
}

/**
 * J5.11. Use only inside the caller's transaction. Each payload gets its own
 * private table, including multiple documents in one transaction. The returned
 * SQL contains only a server-generated identifier, never caller data.
 */
export async function stageVendorBytes(client: Client, bytes: Uint8Array) {
  const table = "pg_temp.b025_parts_" + globalThis.crypto.randomUUID().replaceAll("-", "");
  await client.query(`CREATE TEMP TABLE ${table} (seq int PRIMARY KEY, part bytea NOT NULL) ON COMMIT DROP`);
  for (const [seq, part] of byteaChunks(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).entries()) {
    await client.query(`INSERT INTO ${table} (seq, part) VALUES ($1, $2)`, [seq, part]);
  }
  return `SELECT string_agg(part, ''::bytea ORDER BY seq) AS bytes FROM ${table}`;
}

// For JSON conversion and existing RPCs that do not return the stored length
// and digest, verify the private stage before consuming it.
export async function checkedVendorBytes(client: Client, bytes: Uint8Array) {
  const source = await stageVendorBytes(client, bytes);
  const check = await one<{ ok: boolean }>(client,
    `SELECT octet_length(bytes) = $1::int AND sha256(bytes) = decode($2, 'hex') AS ok FROM (${source}) staged`,
    [bytes.length, await sha256(bytes)]);
  if (!check.ok) integrityFailure();
  return source;
}

interface Slice { i: number; n: number; chunk: Buffer }

// Like readCiphertext, compute the size first and return one ordered result
// with a bounded hex DataRow per slice, avoiding a round trip per 24 KiB.
function slices(sizeParam: number) {
  return `octet_length(bytes) AS n, g.i, substring(bytes from g.i for $${sizeParam}::int) AS chunk`;
}
function offsets(sizeParam: number) {
  return `CROSS JOIN LATERAL generate_series(1, octet_length(bytes), $${sizeParam}::int) AS g(i)`;
}

function joinSlices(rows: Slice[]) {
  const n = rows[0]?.n;
  if (!Number.isSafeInteger(n) || n < 1) integrityFailure();
  let offset = 0;
  for (const row of rows) {
    if (row.n !== n || row.i !== offset + 1 || !Buffer.isBuffer(row.chunk)
      || row.chunk.length !== Math.min(BYTEA_CHUNK, n - offset)) integrityFailure();
    offset += row.chunk.length;
  }
  if (offset !== n) integrityFailure();
  return Buffer.concat(rows.map(row => row.chunk), n);
}

export async function readVendorPdfBytes(client: Client, documentId: string, orgId: string) {
  const rows = await many<Slice>(client,
    `SELECT ${slices(3)} FROM public.vendor_document_pdf_bytes ${offsets(3)}
      WHERE document_id = $1 AND org_id = $2 ORDER BY g.i`, [documentId, orgId, BYTEA_CHUNK]);
  return joinSlices(rows);
}

// Keep the permission-checking RPCs as the only source of scans and seals.
export async function readVendorAttachment(client: Client, orgId: string, grantId: string | null,
  source: { scanId: string } | { profileId: string; version: number }) {
  const scan = "scanId" in source;
  const rpc = scan ? "app.b025_read_paper_scan($1,$2,$3)" : "app.b025_read_profile_seal($1,$2,$3,$4)";
  const args = scan ? [orgId, grantId, source.scanId] : [orgId, grantId, source.profileId, source.version];
  const size = args.length + 1;
  const rows = await many<Slice & { mime_type: string; sha256: string }>(client,
    `SELECT mime_type, sha256, ${slices(size)} FROM ${rpc} ${offsets(size)} ORDER BY g.i`,
    [...args, BYTEA_CHUNK]);
  const bytes = joinSlices(rows);
  return { bytes, mime_type: rows[0].mime_type, sha256: rows[0].sha256 };
}

/** Snapshot and items JSON can exceed 64 KiB (100 trade lines with CJK names).
 * Slice the UTF-8 representation of each result row, preserving query order.
 * Only fixed application queries go here. Reassemble before decoding UTF-8.
 */
export async function vendorJsonRows<T>(client: Client, sql: string, args: unknown[]): Promise<T[]> {
  const size = args.length + 1;
  // Only history returns multiple rows. Number them where d.issued_at is in
  // scope, keeping the ordinal out of the caller's JSON.
  const history = /ORDER BY d\.issued_at,\s*d\.id\s*$/i.test(sql);
  const source = history
    ? sql.replace(/^SELECT\s+/i, "SELECT (row_number() OVER (ORDER BY d.issued_at, d.id))::int AS idx, ")
    : sql;
  const rows = await many<Slice & { idx: number }>(client,
    `WITH payloads AS MATERIALIZED (
       SELECT ${history ? "r.idx" : "1"} AS idx,
              convert_to(${history ? "(to_jsonb(r) - 'idx')" : "row_to_json(r)"}::text, 'UTF8') AS bytes
       FROM (${source}) r
     )
     SELECT idx, ${slices(size)} FROM payloads ${offsets(size)} ORDER BY idx, g.i`,
    [...args, BYTEA_CHUNK]);
  const result: T[] = [];
  let start = 0;
  while (start < rows.length) {
    if (rows[start].idx !== result.length + 1) integrityFailure();
    let end = start + 1;
    while (end < rows.length && rows[end].idx === rows[start].idx) end++;
    result.push(JSON.parse(joinSlices(rows.slice(start, end)).toString("utf8")));
    start = end;
  }
  return result;
}
