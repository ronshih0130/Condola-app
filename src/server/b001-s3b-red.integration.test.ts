// B-001 slice B001-S3b red-on-base proofs (design note r1 §10, r2 §1): S3-R10 and S3-R12 on an org whose brand_v2 and brand_v3
// are both on. This file imports only modules that exist on base, so it loads on both sides.
//   B001S3B-RED-V3CLOSED: base accepts a direct legacy lease_signed_pdfs insert on a 3.0 org (an authenticated manager with an
//     online signing open, and service_role); head refuses it (42501 'Use the 3.0 paper path').
//   B001S3B-RED-FILES: base lets the legacy B-004 writer put a paper file name into public.files on a 3.0 org, where an
//     accountant reads it; head refuses that writer on 3.0 orgs (the 3.0 path writes no files row, see b001-s3b-paper).
// Parity (both sides): an org without both brand flags keeps today's B-004 insert.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (local disposable only).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { uploadSignedLeasePdf } from "./domain";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let c: Client;

test.before(async () => {
  clone = await cloneTestDatabase();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  catch (error) { await clone?.cleanup(); throw error; }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => { await c?.end(); await clone?.cleanup(); });

async function sessionRow(userId: string) {
  const id = randomUUID();
  await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [id, userId, sha(randomUUID())]);
  return id;
}
/** An imported, ended lease (the B-004 writer then needs no activation, ID gate or archive admission). */
async function lease(org: string) {
  const property = randomUUID(), unit = randomUUID(), id = randomUUID();
  await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'S3b red','TW','TWD','Asia/Taipei')`, [property, org]);
  await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'1F')`, [unit, org, property]);
  await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,status,esign_status)
    VALUES ($1,$2,$3,$4,$4,'2025-01-01','2025-12-31','TWD',0,'ended','imported')`, [id, org, property, unit]);
  return id;
}
async function filesRow(org: string, leaseId: string) {
  const file = randomUUID(), path = `${org}/${leaseId}/${file}.pdf`;
  await c.query(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,sha256,uploaded_by) VALUES($1,$2,'lease-documents-private',$3,'red.pdf','application/pdf',20,$4,$5)`,
    [file, org, path, sha(path), USERS.admin]);
  return { file, path };
}
/** A direct lease_signed_pdfs insert as `role` (claim = `user`), in a rolled-back transaction. null = accepted, else the SQLSTATE. */
async function legacyInsert(org: string, leaseId: string, role: "authenticated" | "service_role", user: string, openSigning = false) {
  const { file, path } = await filesRow(org, leaseId);
  await c.query("BEGIN");
  try {
    if (openSigning) {
      // An online signing is open on this lease (draft); written in replica mode, as the domain would through e-sign.
      const caseId = randomUUID();
      await c.query("SET LOCAL session_replication_role = replica");
      await c.query(`INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,now()+interval '15 years')`, [caseId, org, leaseId, user]);
      await c.query(`INSERT INTO esign_versions(id,case_id,status,body,pdf_bytes,content_digest,state,retention_until) VALUES($1,$2,'sent','x',$3,$4,'{}'::jsonb,now()+interval '15 years')`,
        [randomUUID(), caseId, Buffer.from("%PDF x"), sha(Buffer.from("%PDF x"))]);
      await c.query("SET LOCAL session_replication_role = DEFAULT");
    }
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role',$2,true), set_config('app.active_org_id',$3,true), set_config('app.env','live',true)`, [user, role, org]);
    await c.query(`SET LOCAL ROLE ${role}`);
    await c.query(`INSERT INTO lease_signed_pdfs(org_id,lease_id,file_id,object_path,content) VALUES($1,$2,$3,$4,$5)`, [org, leaseId, file, path, Buffer.from("%PDF-1.4 red\n")]);
    return null;
  } catch (error) { return String((error as { code?: string }).code); }
  finally { await c.query("ROLLBACK"); }
}

test("B001S3B-RED-V3CLOSED: a direct legacy paper insert is refused on a 3.0 org (authenticated manager with a signing open; service_role)", async () => {
  const l = await lease(ORG_ID);
  const manager = await legacyInsert(ORG_ID, l, "authenticated", USERS.manager, true);
  const service = await legacyInsert(ORG_ID, l, "service_role", USERS.admin);
  assert.ok(manager === "42501" && service === "42501",
    `B001S3B-RED-V3CLOSED: legacy paper insert accepted on a 3.0 org (authenticated manager: ${manager ?? "accepted"}, service_role: ${service ?? "accepted"})`);
});

test("B001S3B-RED-FILES: on a 3.0 org no paper upload puts its file name where an accountant can read it", async () => {
  const l = await lease(ORG_ID);
  const name = `B001S3B-red-${randomUUID()}.pdf`;
  const admin: Session = { userId: USERS.admin, sessionId: await sessionRow(USERS.admin), kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "", name: "admin" } as Session;
  // Base: the upload succeeds. Head: it is refused with errors.notFound on a 3.0 org. Any other error fails the test.
  let refusal: string | null = null;
  try { await uploadSignedLeasePdf(admin, l, { bytes: new Uint8Array(Buffer.from("%PDF-1.4 red files\n")), fileName: name }); }
  catch (error) { refusal = String((error as { key?: string }).key ?? error); }
  assert.ok(refusal === null || refusal === "errors.notFound", `unexpected upload failure: ${refusal}`);
  await c.query("BEGIN");
  let seen = -1;
  try {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','authenticated',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [USERS.accountant, ORG_ID]);
    await c.query("SET LOCAL ROLE authenticated");
    seen = (await c.query<{ n: number }>(`SELECT count(*)::int n FROM files WHERE file_name=$1`, [name])).rows[0].n;
  } finally { await c.query("ROLLBACK"); }
  assert.equal(seen, 0, "B001S3B-RED-FILES: paper file name readable by an accountant on a 3.0 org");
});

test("parity (base and head): an org without both brand flags keeps the B-004 insert", async () => {
  const l = await lease(ORG2_ID);
  assert.equal(await legacyInsert(ORG2_ID, l, "service_role", USERS.coastAdmin), null);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true}'::jsonb WHERE id=$1`, [ORG2_ID]);
  assert.equal(await legacyInsert(ORG2_ID, l, "service_role", USERS.coastAdmin), null);
});
