import assert from "node:assert/strict";
import test from "node:test";
import { query, withClient } from "./db";
import { FlowError } from "./errors";
import { commitImportBatch, previewImport } from "./import-batch";
import { rememberedImportMapping } from "./b058-import-grid";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { templateHeaders, type ImportIssue } from "./owner-import";
import { commitOutcome, gridSummary, headerSignature, parseImportTable, proposeMapping, rowsToCheck, type GridMapping } from "../lib/b058-import-grid";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";

// B-058 / DO-2 on a disposable database (MGT-117-AC8, AC9, AC10, AC14; PLT-42-AC4 audit). Nothing here calls a model.
const sessions = new Map<string, string>();
function staff(userId: string, role: Session["role"], orgId = ORG_ID): Session {
  return { userId, sessionId: sessions.get(userId) ?? "", email: "fixture@example.invalid", name: "Fixture", kind: "staff", role,
    orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
}
const admin = () => staff(USERS.admin, "admin");
const manager = () => staff(USERS.manager, "manager");
const accountant = () => staff(USERS.accountant, "accountant");
const coast = () => staff(USERS.coastAdmin, "admin", ORG2_ID);
test.before(async () => {
  await withClient(async client => {
    for (const user of [USERS.admin, USERS.manager, USERS.accountant, USERS.coastAdmin]) sessions.set(user, await insertTestAuthSession(client, user));
  });
});
test.after(async () => { for (const id of sessions.values()) await query(`DELETE FROM auth_sessions WHERE id = $1`, [id]); });

async function cleanup(names: string[], emails: string[], fileNames: string[]) {
  await withClient(async client => {
    await client.query(`DELETE FROM management_agreements WHERE property_id IN (SELECT id FROM properties WHERE name = ANY($1::text[]))
      OR owner_contact_id IN (SELECT id FROM contacts WHERE lower(email::text) = ANY($2::text[]))`, [names, emails.map(e => e.toLowerCase())]);
    await client.query(`DELETE FROM listing_terms WHERE unit_id IN (SELECT id FROM units WHERE property_id IN (SELECT id FROM properties WHERE name = ANY($1::text[])))`, [names]);
    await client.query(`DELETE FROM properties WHERE name = ANY($1::text[])`, [names]);
    await client.query(`DELETE FROM contacts WHERE lower(email::text) = ANY($1::text[])`, [emails.map(e => e.toLowerCase())]);
    await client.query(`DELETE FROM import_jobs WHERE column_map->>'fileName' = ANY($1::text[])`, [fileNames]);
  });
}

const stampOf = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
/** The template headers with 備註 renamed, so that column is an alias guess (a yellow header) until confirmed. */
const headers = templateHeaders("zh-TW").map(header => header === "備註" ? "備註欄位" : header);
const at = (header: string) => headers.indexOf(header);
function vacantRow(stamp: string, n: number, overrides: Record<string, string> = {}) {
  const cells = headers.map(() => "");
  const values: Record<string, string> = {
    物件名稱: `格線匯入${stamp}-${n}`, 地址: `台北市格線路${stamp}-${n}號`, 屋主姓名: "格線屋主", "屋主 Email": `grid.${stamp}@example.com`,
    出租型態: "整層", "戶別／樓層": "5F", 月租: "12000", ...overrides,
  };
  for (const [header, value] of Object.entries(values)) cells[at(header)] = value;
  return cells;
}

/** The grid's flow on the real server: parse → server preview verdicts → summary (what 「確認匯入」 would send). */
async function gridFlow(session: Session, fileName: string, table: string[][], mapping: GridMapping, pending: boolean[]) {
  const first = parseImportTable({ table, mapping, pending, region: null });
  const check = rowsToCheck(first.rows);
  const issues = await previewImport(session, { fileName, rows: check.map(row => row.request) });
  const verdicts = new Map<string, ImportIssue[]>(check.map(row => [row.key, issues.filter(issue => issue.line === row.line)]));
  const parsed = parseImportTable({ table, mapping, pending, region: null, verdicts });
  return gridSummary(parsed.rows, {});
}

test("MGT-117-AC8/AC9 + PLT-42-AC4: 確認匯入 writes only the importable rows; column_map carries the signature, mapping and gridSkipped", async () => {
  const stamp = stampOf();
  const fileName = `grid-${stamp}.csv`;
  const names = [1, 2, 3].map(n => `格線匯入${stamp}-${n}`);
  const email = `grid.${stamp}@example.com`;
  const table = [headers,
    vacantRow(stamp, 1), // importable
    vacantRow(stamp, 2, { 月租: "" }), // red: rent missing
    vacantRow(stamp, 3, { 備註欄位: "看一下" }), // untouched yellow: a header guess with a value, otherwise valid
  ];
  const proposal = proposeMapping(headers);
  assert.equal(proposal.mapping[at("備註欄位")], "notes");
  assert.equal(proposal.pending[at("備註欄位")], true);
  try {
    const before = await query<{ n: string }>(`SELECT count(*)::text AS n FROM properties WHERE name = ANY($1::text[])`, [names]);
    const summary = await gridFlow(admin(), fileName, table, proposal.mapping, proposal.pending);
    assert.deepEqual(summary.importable.map(row => row.line), [2]);
    assert.deepEqual(summary.skipped.map(row => row.line), [3, 4]);
    // AC9: parsing and the preview wrote nothing.
    assert.equal((await query<{ n: string }>(`SELECT count(*)::text AS n FROM properties WHERE name = ANY($1::text[])`, [names])).rows[0].n, before.rows[0].n);
    assert.equal((await query(`SELECT 1 FROM import_jobs WHERE column_map->>'fileName' = $1`, [fileName])).rowCount, 0);
    const signature = await headerSignature(headers);
    const result = await commitImportBatch(manager(), { fileName, rows: summary.importable.map(row => row.request),
      grid: { gridSkipped: summary.skipped.length, headerSignature: signature, mapping: proposal.mapping } });
    assert.equal(result.errors.length, 0);
    assert.equal(result.created.properties, 1);
    const created = await query<{ name: string }>(`SELECT name FROM properties WHERE name = ANY($1::text[]) ORDER BY name`, [names]);
    assert.deepEqual(created.rows.map(row => row.name), [names[0]], "the red row and the untouched yellow row were not written");
    const job = await query<{ column_map: Record<string, unknown>; rows_total: number; rows_ok: number; rows_failed: number; requested_by: string; finished_at: Date | null }>(
      `SELECT column_map, rows_total, rows_ok, rows_failed, requested_by::text, finished_at FROM import_jobs WHERE org_id = $1 AND column_map->>'fileName' = $2`,
      [ORG_ID, fileName]);
    assert.equal(job.rowCount, 1);
    assert.deepEqual(job.rows[0].column_map, { fileName, kind: "bulk", gridSkipped: 2, headerSignature: signature, mapping: proposal.mapping });
    // rows_failed keeps its meaning (commit-time failures); the grid's skipped rows are separate.
    assert.deepEqual([job.rows[0].rows_total, job.rows[0].rows_ok, job.rows[0].rows_failed], [1, 1, 0]);
    assert.equal(job.rows[0].requested_by, USERS.manager);
    assert.ok(job.rows[0].finished_at instanceof Date);
    assert.doesNotMatch(JSON.stringify(job.rows[0].column_map), /格線匯入|台北市|12000|看一下/, "no cell values are stored");
    // AC14 / B-006: confirming the same row again does not create it twice.
    const again = await commitImportBatch(manager(), { fileName, rows: summary.importable.map(row => row.request),
      grid: { gridSkipped: 0, headerSignature: signature, mapping: proposal.mapping } });
    assert.equal(again.created.properties, 0);
    assert.equal((await query(`SELECT 1 FROM properties WHERE name = $1`, [names[0]])).rowCount, 1);
  } finally {
    await cleanup(names, [email], [fileName]);
  }
});

test("wizard path: a commit without grid fields writes exactly today's column_map", async () => {
  const stamp = stampOf();
  const fileName = `wizard-${stamp}.csv`;
  const name = `格線匯入${stamp}-1`;
  const email = `grid.${stamp}@example.com`;
  try {
    const parsed = parseImportTable({ table: [headers, vacantRow(stamp, 1)], mapping: proposeMapping(headers).mapping, region: null });
    const result = await commitImportBatch(admin(), { fileName, rows: parsed.rows.map(row => row.request) });
    assert.equal(result.created.properties, 1);
    const job = await query<{ column_map: unknown }>(
      `SELECT column_map FROM import_jobs WHERE org_id = $1 AND column_map->>'fileName' = $2`, [ORG_ID, fileName]);
    assert.equal(job.rowCount, 1);
    assert.deepEqual(job.rows[0].column_map, { fileName, kind: "bulk" }, "exactly the two keys written before B-058");
  } finally {
    await cleanup([name], [email], [fileName]);
  }
});

test("MGT-117-AC10: A → B → A restores A's mapping, newest within the signature, own organization only, admin/manager only", async () => {
  const stamp = stampOf();
  const files = ["a1", "b", "a2", "coast", "failed"].map(part => `map-${part}-${stamp}.csv`);
  const sigA = await headerSignature(["物件名稱", `A${stamp}`]);
  const sigB = await headerSignature(["物件名稱", `B${stamp}`]);
  const insert = (orgId: string, fileName: string, column: Record<string, unknown>, status = "succeeded", offset = "0 seconds") => query(
    `INSERT INTO import_jobs (org_id, entity, column_map, status, rows_total, rows_ok, rows_failed, requested_by, finished_at)
     VALUES ($1, 'portfolio', $2::jsonb, $3::job_status, 1, 1, 0, $4, now() + $5::interval)`,
    [orgId, JSON.stringify({ fileName, kind: "bulk", ...column }), status, orgId === ORG_ID ? USERS.admin : USERS.coastAdmin, offset]);
  try {
    assert.equal(await rememberedImportMapping(admin(), sigA), null, "nothing remembered yet");
    await insert(ORG_ID, files[0], { gridSkipped: 0, headerSignature: sigA, mapping: ["propertyName", "notes"] }, "succeeded", "-3 minutes");
    await insert(ORG_ID, files[1], { gridSkipped: 0, headerSignature: sigB, mapping: ["propertyName", "address"] }, "succeeded", "-2 minutes");
    // A → B → A: the signature filter comes first, so the newer B never answers for A.
    assert.deepEqual(await rememberedImportMapping(admin(), sigA), ["propertyName", "notes"]);
    assert.deepEqual(await rememberedImportMapping(manager(), sigB), ["propertyName", "address"]);
    // A uploaded again with a corrected mapping: the newest A by finished_at wins.
    await insert(ORG_ID, files[2], { gridSkipped: 1, headerSignature: sigA, mapping: ["propertyName", null] }, "succeeded", "-1 minutes");
    assert.deepEqual(await rememberedImportMapping(manager(), sigA), ["propertyName", null]);
    // A failed job and another organization's newer job with the same signature never answer.
    await insert(ORG_ID, files[4], { headerSignature: sigA, mapping: ["notes", null] }, "failed", "1 minutes");
    await insert(ORG2_ID, files[3], { headerSignature: sigA, mapping: ["address", "notes"] }, "succeeded", "2 minutes");
    assert.deepEqual(await rememberedImportMapping(admin(), sigA), ["propertyName", null]);
    assert.deepEqual(await rememberedImportMapping(coast(), sigA), ["address", "notes"], "the other organization sees only its own");
    assert.equal(await rememberedImportMapping(coast(), sigB), null);
    await query("UPDATE import_jobs SET column_map=jsonb_set(column_map,'{mapping}','[\"propertyName\",\"opening\",\"notes\"]') WHERE column_map->>'headerSignature'=$1 AND org_id=$2", [sigA, ORG2_ID]);
    assert.deepEqual(await rememberedImportMapping(coast(), sigA), ["propertyName", null, "notes"], "a mapping from before that names 期初欠款 keeps its other columns");
    // MGT-117-AC12: an accountant has no import permission.
    await assert.rejects(() => rememberedImportMapping(accountant(), sigA), (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden");
    await assert.rejects(() => rememberedImportMapping(admin(), "not-a-signature"), (error: unknown) => error instanceof FlowError && error.key === "im_body");
    // RLS: even an unfiltered read in the session transaction sees only this organization's jobs.
    const { tx } = await import("./db");
    const visible = await tx(USERS.manager, async client => (await client.query<{ org: string }>(
      `SELECT DISTINCT org_id::text AS org FROM import_jobs WHERE column_map->>'headerSignature' = $1`, [sigA])).rows.map(row => row.org),
    { orgId: ORG_ID, environment: "live" });
    assert.deepEqual(visible, [ORG_ID]);
  } finally {
    await query(`DELETE FROM import_jobs WHERE column_map->>'fileName' = ANY($1::text[])`, [files]);
  }
});

test("r1 BLOCKING 2 (MGT-117-AC14, B-006): a row imported elsewhere between preview and confirm is skipped, not counted as imported", async () => {
  const stamp = stampOf();
  const fileName = `race-${stamp}.csv`;
  const elsewhere = `race-elsewhere-${stamp}.csv`;
  const names = [1, 2].map(n => `格線匯入${stamp}-${n}`);
  const email = `grid.${stamp}@example.com`;
  const table = [headers, vacantRow(stamp, 1), vacantRow(stamp, 2)];
  const proposal = proposeMapping(headers);
  try {
    // The grid previews both rows as new.
    const summary = await gridFlow(admin(), fileName, table, proposal.mapping, proposal.pending);
    assert.deepEqual(summary.importable.map(row => row.line), [2, 3]);
    // Meanwhile row 3 is imported elsewhere.
    const other = await commitImportBatch(manager(), { fileName: elsewhere, rows: [summary.importable[1].request] });
    assert.equal(other.created.properties, 1);
    // 確認匯入 sends both; B-006 reuses row 3 (no repeat), reported as a duplicate.
    const result = await commitImportBatch(admin(), { fileName, rows: summary.importable.map(row => row.request),
      grid: { gridSkipped: summary.skipped.length, headerSignature: await headerSignature(headers), mapping: proposal.mapping } });
    assert.equal(result.errors.length, 0);
    assert.equal(result.duplicateRows, 1);
    assert.ok(result.warnings.some(issue => issue.key === "im_row_exists" && issue.line === 3));
    const outcome = commitOutcome(summary.importable, summary.skipped, result);
    assert.deepEqual([outcome.imported, outcome.skippedCount], [1, 1]);
    assert.deepEqual(outcome.skipped.map(row => [row.line, row.exists]), [[3, true]]);
    assert.equal((await query(`SELECT 1 FROM properties WHERE name = $1`, [names[1]])).rowCount, 1, "not created twice");
  } finally {
    await cleanup(names, [email], [fileName, elsewhere]);
  }
});
