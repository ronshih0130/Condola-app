// B-001 slice B001-S3b: the 3.0 paper-contract back end, migration 20261124120000_b001_s3b_paper.sql.
// Design: condola-hub 20-build/receipts/b001-s3b/design-note-r1.md + design-note-r2.md (r2 wins).
// Stories: MGT-158-AC5, AC10, AC11, AC13, AC14, TEN-60-AC4, OWN-37-AC2. The red-on-base proofs are in b001-s3b-red.integration.test.ts.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (local disposable only).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { EsignRepo, type TransactionRunner } from "./esign/repo";
import {
  PAPER_MAX_BYTES, PAPER_MAX_TOTAL_BYTES, paperContractAvailableFor, paperContractFile3, paperContractView3, recordPaperContract3,
  paperContractReference, runPaperStageSweep, stagePaperFile3, unstagePaperFile3,
} from "./paper-contract-v3";
import type { Session } from "./types";
import { mapDbError } from "./errors";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const code = (e: unknown) => (e as { code?: string }).code;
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
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"esign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await org2(`{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"esign":true}`);
  await setIdGateV2(true);
});
test.after(async () => { await c?.end(); await clone?.cleanup(); });

/** Replace ORG2's brand / paper / e-sign flags. */
async function org2(flags: string) {
  await c.query(`UPDATE organizations SET feature_flags=(feature_flags - 'paper_contract_v3' - 'brand_v2' - 'brand_v3' - 'esign') || $2::jsonb WHERE id=$1`, [ORG2_ID, flags]);
}
/** The in-app signing policy uses both the platform allowlist and the organization switch. */
async function setIdGateV2(enabled: boolean) {
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key='id_sign_gate_v2'`, [enabled, ORG_ID]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('id_sign_gate_v2',$1::boolean) WHERE id=$2`, [enabled, ORG_ID]);
}

// ---------- fixtures ----------
const PDF = (tag = "x") => Buffer.from(`%PDF-1.4\n${tag}\n%%EOF\n`);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg body")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png body")]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 0, 0, 0]), Buffer.from("WEBPVP8 body")]);
const GIF = Buffer.from("GIF89a gif body");

async function user(tag: string) {
  const id = randomUUID();
  await c.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')`, [id, `b001s3b.${tag}.${id}@example.test`]);
  return id;
}
async function sessionRow(userId: string) {
  const id = randomUUID();
  await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [id, userId, sha(randomUUID())]);
  return id;
}
async function session(userId: string, kind: Session["kind"], role: Session["role"], org = ORG_ID): Promise<Session> {
  return { userId, sessionId: await sessionRow(userId), kind, role, orgId: org, liveOrgId: org, environment: "live",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "synthetic@example.test", name: "Synthetic" } as Session;
}
async function member(role: "admin" | "manager" | "accountant" | "maintenance", org = ORG_ID) {
  const id = await user(role);
  await c.query(`INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')`, [org, id, role]);
  return session(id, "staff", role, org);
}

type Lease = { lease: string; property: string; tenant: string; tenantContact: string; coTenant: string; occupant: string; owner: string; place: string };
let seq = 0;
/** A fresh lease (status as given) with a primary tenant, a co-tenant, an occupant and a current owner, each a user. */
async function makeLease(status: "draft" | "active" = "active", org = ORG_ID): Promise<Lease> {
  const n = ++seq;
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID(), place = `S3b ${n}`;
  await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,$3,'TW','TWD','Asia/Taipei')`, [property, org, place]);
  await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'1F')`, [unit, org, property]);
  await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,status)
    VALUES ($1,$2,$3,$4,$4,current_date+1,current_date+365,'TWD',0,$5)`, [lease, org, property, unit, status]);
  const party = async (role: string, tag: string) => {
    const u = await user(tag);
    const contact = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,is_tenant,display_name,user_id) VALUES($1,true,$2,$3) RETURNING id::text`, [org, `S3b ${tag}`, u])).rows[0].id;
    await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)`, [org, lease, contact, role]);
    return { u, contact };
  };
  const t = await party("primary", `t${n}`), co = await party("co_tenant", `co${n}`), occ = await party("occupant", `occ${n}`);
  const owner = await user(`o${n}`);
  const ownerContact = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,is_owner,display_name,user_id) VALUES($1,true,'S3b owner',$2) RETURNING id::text`, [org, owner])).rows[0].id;
  await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-30)`, [org, property, ownerContact]);
  return { lease, property, tenant: t.u, tenantContact: t.contact, coTenant: co.u, occupant: occ.u, owner, place };
}
async function ownerFrom(l: Lease, from: string, to: string | null) {
  const u = await user("ownerx");
  const contact = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,is_owner,display_name,user_id) VALUES($1,true,'S3b owner x',$2) RETURNING id::text`, [ORG_ID, u])).rows[0].id;
  await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4::date,$5::date)`, [ORG_ID, l.property, contact, from, to]);
  return u;
}

let runOrg = ORG_ID;
const run: TransactionRunner = async (actor, work) => {
  await c.query("BEGIN");
  try {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [actor, runOrg]);
    await c.query("SET LOCAL ROLE service_role");
    const result = await work(c);
    await c.query("COMMIT");
    return result;
  } catch (error) { await c.query("ROLLBACK"); throw error; }
};
const repo = new EsignRepo({ check: async () => true }, run, () => true);
/** A v2-shaped e-sign version for the lease through the real EsignRepo (draft), optionally sent. */
async function version(s: Session, l: Lease, send: boolean) {
  const caseId = randomUUID(), versionId = randomUUID();
  runOrg = s.orgId;
  await repo.createCase({ ...s, kind: "staff" } as never, { caseId, leaseId: l.lease, versionId, body: "Synthetic", pdfBytes: new TextEncoder().encode("%PDF synthetic"),
    signers: [{ id: l.owner, role: "owner", email: "owner@example.test" }, { id: l.tenant, role: "tenant", email: "tenant@example.test" }] });
  if (send) await repo.apply({ ...s, kind: "staff" } as never, caseId, { type: "send", versionId, at: new Date().toISOString(), termsVersion: "esign-explicit-v1",
    presumedConsentDeadline: new Date(Date.now() + 7 * 86400_000).toISOString() });
  return { caseId, versionId };
}
/** Replica-mode raw write (no triggers): emulates states the domain reaches through other slices. */
async function raw(sql: string, params: unknown[] = []) {
  await c.query("BEGIN");
  try { await c.query("SET LOCAL session_replication_role = replica"); await c.query(sql, params); await c.query("COMMIT"); }
  catch (error) { await c.query("ROLLBACK"); throw error; }
}
/** One gateway call as service_role on the test connection, with the claim and scope pins of `s`. */
async function gw(sql: string, params: unknown[], s: Session, opts: { rollback?: boolean; role?: string; setup?: () => Promise<unknown> } = {}) {
  await c.query("BEGIN");
  try {
    if (opts.setup) await opts.setup();
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('app.active_org_id',$2,true), set_config('app.env',$3,true)`, [s.userId, s.orgId, s.environment]);
    await c.query(`SET LOCAL ROLE ${opts.role ?? "service_role"}`);
    const r = (await c.query(sql, params)).rows[0];
    await c.query(opts.rollback ? "ROLLBACK" : "COMMIT");
    return r?.result ?? r;
  } catch (error) { await c.query("ROLLBACK"); throw error; }
}
async function refused(promise: Promise<unknown>, errcode: string, message?: RegExp) {
  try { await promise; } catch (error) {
    assert.equal(code(error), errcode, String(error));
    if (message) assert.match((error as Error).message, message);
    return;
  }
  assert.fail(`expected ${errcode}`);
}
const stage = (s: Session, l: Lease, name: string, bytes: Buffer, requestId = randomUUID()) =>
  stagePaperFile3(s, { requestId, leaseId: l.lease, fileName: name, bytes: new Uint8Array(bytes) });
async function staged(s: Session, l: Lease, files: [string, Buffer][]) {
  const ids: string[] = [];
  for (const [name, bytes] of files) {
    const r = await stage(s, l, name, bytes);
    assert.ok(r.ok, JSON.stringify(r));
    ids.push((r as { stagedId: string }).stagedId);
  }
  return ids;
}
const today = async () => (await c.query<{ d: string }>(`SELECT (clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date::text d`)).rows[0].d;
const OUTBOUND = ["app.b028_notification_events", "app.b028_delivery_attempts", "app.b028_center_events", "app.b028_center_recipients",
  "app.b033_push_reservations", "public.line_push_usage", "public.notifications"];
async function outbound() {
  const out: Record<string, number> = {};
  for (const t of OUTBOUND) out[t] = (await c.query<{ n: number }>(`SELECT count(*)::int n FROM ${t}`)).rows[0].n;
  return out;
}
/** What an authenticated member can read from the shared tables (the S3-R10 / S3B-R01 probe). */
async function memberView(s: Session, lease: string) {
  await c.query("BEGIN");
  try {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','authenticated',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [s.userId, s.orgId]);
    await c.query("SET LOCAL ROLE authenticated");
    const q = async (sql: string, p: unknown[] = []) => JSON.stringify((await c.query(sql, p)).rows);
    return [
      await q(`SELECT file_name, sha256, storage_path FROM files WHERE org_id=$1`, [s.orgId]),
      await q(`SELECT document_sha256 FROM leases WHERE id=$1`, [lease]),
      await q(`SELECT document_sha256 FROM lease_signatures WHERE lease_id=$1`, [lease]),
      await q(`SELECT e.document_sha256, e.details FROM lease_signature_events e JOIN lease_signatures s ON s.id=e.signature_id WHERE s.lease_id=$1`, [lease]),
      await q(`SELECT new_row FROM audit_log WHERE org_id=$1`, [s.orgId]),
    ].join("\n");
  } finally { await c.query("ROLLBACK"); }
}

// ---------- catalog ----------
test("catalog: gateways service-only SECURITY DEFINER with pinned search_path; helpers closed; tables RLS+FORCE with no grants; triggers present", async () => {
  const fns = (await c.query<{ sig: string; definer: boolean; config: string[] | null; service: boolean; auth: boolean; anon: boolean; pub: boolean }>(
    `SELECT p.oid::regprocedure::text sig,p.prosecdef definer,p.proconfig config,has_function_privilege('service_role',p.oid,'EXECUTE') service,
       has_function_privilege('authenticated',p.oid,'EXECUTE') auth,has_function_privilege('anon',p.oid,'EXECUTE') anon,
       EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') pub
     FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'b001s3b\\_%' ORDER BY 1`)).rows;
  const gateways = new Set(["app.b001s3b_paper_stage(uuid,uuid,text,uuid,uuid,uuid,text,bytea)", "app.b001s3b_paper_unstage(uuid,uuid,text,uuid,uuid,uuid)",
    "app.b001s3b_paper_record(uuid,uuid,text,uuid,uuid,uuid,date,uuid[])", "app.b001s3b_paper_view(uuid,uuid,text,uuid,text,uuid)",
    "app.b001s3b_paper_file(uuid,uuid,text,uuid,text,uuid,uuid)", "app.b001s3b_paper_stage_sweep(text,integer)",
    "app.b001s3b_paper_void(uuid,uuid,text,uuid,uuid,uuid,uuid,text)", "app.b001s3b_paper_void_history(uuid,uuid,text,uuid,uuid,timestamp with time zone,uuid,integer)"]);
  assert.equal(fns.length, 24, fns.map(f => f.sig).join("\n"));
  for (const f of fns) {
    assert.equal(f.anon || f.auth || f.pub, false, `client EXECUTE on ${f.sig}`);
    assert.equal(f.service, gateways.has(f.sig), `service_role EXECUTE on ${f.sig}`);
    assert.ok(f.config?.[0]?.startsWith("search_path=pg_catalog, pg_temp"), `${f.sig} ${f.config}`);
    if (gateways.has(f.sig)) assert.equal(f.definer, true, f.sig);
  }
  assert.equal(fns.find(f => f.sig === "app.b001s3b_paper_write_guard()")?.definer, false, "the write guard is SECURITY INVOKER");
  for (const t of ["app.lease_paper_staged_files", "app.lease_paper_contracts", "app.lease_paper_contract_files", "app.lease_paper_void_signature_snapshots"]) {
    const r = (await c.query<{ rls: boolean; force: boolean; policies: number }>(`SELECT relrowsecurity rls, relforcerowsecurity force,
      (SELECT count(*)::int FROM pg_policy WHERE polrelid=$1::regclass) policies FROM pg_class WHERE oid=$1::regclass`, [t])).rows[0];
    assert.deepEqual(r, { rls: true, force: true, policies: 0 }, t);
    for (const role of ["anon", "authenticated", "service_role"]) {
      const g = (await c.query<{ any: boolean }>(`SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') "any"`, [role, t])).rows[0];
      assert.equal(g.any, false, `${role} on ${t}`);
    }
  }
  const triggers = (await c.query<{ t: string }>(`SELECT tgrelid::regclass::text||':'||tgname t FROM pg_trigger WHERE tgname LIKE 'b001s3b%' AND NOT tgisinternal ORDER BY 1`)).rows.map(r => r.t);
  assert.deepEqual(triggers, ["app.lease_paper_contract_files:b001s3b_paper_write_guard", "app.lease_paper_contract_files:b001s3b_paper_write_guard_truncate",
    "app.lease_paper_contracts:b001s3b_paper_archive_guard", "app.lease_paper_contracts:b001s3b_paper_write_guard", "app.lease_paper_contracts:b001s3b_paper_write_guard_truncate",
    "app.lease_paper_staged_files:b001s3b_paper_archive_guard", "app.lease_paper_staged_files:b001s3b_paper_write_guard", "app.lease_paper_staged_files:b001s3b_paper_write_guard_truncate",
    "app.lease_paper_void_signature_snapshots:b001s3b_paper_write_guard", "app.lease_paper_void_signature_snapshots:b001s3b_paper_write_guard_truncate",
    "esign_versions:b001s3b_paper_final", "lease_signed_pdfs:b001s3b_v3_paper_closed"]);
  // The paper-final trigger sorts after the lease lock trigger.
  const order = (await c.query<{ t: string }>(`SELECT tgname t FROM pg_trigger WHERE tgrelid='public.esign_versions'::regclass AND NOT tgisinternal AND tgtype & 2 = 2 AND tgtype & 4 = 4 ORDER BY tgname`)).rows.map(r => r.t);
  assert.ok(order.indexOf("a_b001_parent_before_version") < order.indexOf("b001s3b_paper_final"), order.join(","));
});

// ---------- happy path ----------
test("MGT-158-AC5: admin stages PDF + JPEG + WebP + PNG and records with 簽約日; a draft lease activates with one move-in invoice; no files row; zero outbound", async () => {
  const admin = await member("admin"), l = await makeLease("draft");
  const before = await outbound();
  const filesBefore = (await c.query<{ n: number }>(`SELECT count(*)::int n FROM files`)).rows[0].n;
  const docHash = (await c.query<{ h: string | null }>(`SELECT document_sha256 h FROM leases WHERE id=$1`, [l.lease])).rows[0].h;
  // The mime comes from the bytes: JPEG bytes named .png are stored as image/jpeg.
  const ids = await staged(admin, l, [["合約第一頁.pdf", PDF("p1")], ["photo.png", JPEG], ["page.webp", WEBP], ["real.png", PNG]]);
  const signedOn = await today();
  const r = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn, stagedIds: ids });
  assert.ok(r.ok && r.activated && r.invoiceId, JSON.stringify(r));
  const lease = (await c.query(`SELECT status::text, esign_status::text e, document_sha256 h, signed_at IS NOT NULL signed FROM leases WHERE id=$1`, [l.lease])).rows[0];
  assert.deepEqual(lease, { status: "active", e: "fully_signed", h: docHash, signed: true });
  assert.equal((await c.query(`SELECT count(*)::int n FROM invoices WHERE lease_id=$1`, [l.lease])).rows[0].n, 1);
  const files = (await c.query(`SELECT position, file_name, mime_type FROM app.lease_paper_contract_files f JOIN app.lease_paper_contracts p ON p.id=f.contract_id
    WHERE p.lease_id=$1 ORDER BY position`, [l.lease])).rows;
  assert.deepEqual(files, [{ position: 1, file_name: "合約第一頁.pdf", mime_type: "application/pdf" }, { position: 2, file_name: "photo.png", mime_type: "image/jpeg" },
    { position: 3, file_name: "page.webp", mime_type: "image/webp" }, { position: 4, file_name: "real.png", mime_type: "image/png" }]);
  assert.equal((await c.query(`SELECT count(*)::int n FROM app.lease_paper_staged_files WHERE lease_id=$1`, [l.lease])).rows[0].n, 0, "staged rows consumed");
  assert.equal((await c.query<{ n: number }>(`SELECT count(*)::int n FROM files`)).rows[0].n, filesBefore, "no public.files row (S3-R10)");
  const audit = (await c.query(`SELECT new_row FROM audit_log WHERE event_type='paper_contract_recorded' AND row_id=$1`, [(r as { contractId: string }).contractId])).rows;
  assert.equal(audit.length, 1);
  assert.doesNotMatch(JSON.stringify(audit), /合約第一頁|photo\.png|[0-9a-f]{64}/, "audit carries no name or hash");
  assert.deepEqual(await outbound(), before, "zero outbound");
  // The view and the download (staff).
  const view = await paperContractView3(admin, l.lease);
  assert.equal(view?.contract?.signedOn, signedOn);
  assert.equal(view?.contract?.files.length, 4);
  assert.deepEqual(view?.legacy, []);
  const file = await paperContractFile3(admin, l.lease, view!.contract!.files[0].id);
  assert.equal(file?.name, "合約第一頁.pdf");
  assert.ok(file?.bytes.equals(PDF("p1")));
});

test("S3-R10 / S3B-R01: after a record no member-readable table carries the file name, a file hash or the contract digest", async () => {
  const manager = await member("manager"), l = await makeLease();
  // Pending signatures (the createLease shape: no document_sha256), so the signature and event probes are not empty.
  await c.query(`INSERT INTO lease_signatures(org_id,lease_id,contact_id,signer_role,signing_order,status) VALUES($1,$2,$3,'tenant',1,'pending')`, [ORG_ID, l.lease, l.tenantContact]);
  const secret = `B001S3B-secret-${randomUUID()}.pdf`, bytes = PDF(randomUUID());
  const ids = await staged(manager, l, [[secret, bytes]]);
  const r = await recordPaperContract3(manager, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids });
  assert.ok(r.ok, JSON.stringify(r));
  const digest = (await c.query<{ d: string }>(`SELECT digest d FROM app.lease_paper_contracts WHERE lease_id=$1`, [l.lease])).rows[0].d;
  const demoted = await member("manager");
  await c.query(`UPDATE org_members SET role='accountant' WHERE org_id=$1 AND user_id=$2`, [ORG_ID, demoted.userId]);
  const rows = (await c.query<{ sigs: number; events: number }>(`SELECT (SELECT count(*)::int FROM lease_signatures WHERE lease_id=$1 AND status='signed') sigs,
    (SELECT count(*)::int FROM lease_signature_events e JOIN lease_signatures s ON s.id=e.signature_id WHERE s.lease_id=$1) events`, [l.lease])).rows[0];
  assert.deepEqual(rows, { sigs: 1, events: 1 }, "the probe reads real signature and event rows");
  for (const s of [await member("accountant"), await member("maintenance"), { ...demoted, role: "accountant" as const }, manager]) {
    const seen = await memberView(s, l.lease);
    assert.ok(!seen.includes(secret), `name visible to ${s.role}`);
    assert.ok(!seen.includes(sha(bytes)), `file hash visible to ${s.role}`);
    assert.ok(!seen.includes(digest), `digest visible to ${s.role}`);
  }
});

// ---------- denials ----------
test("denials: accountant, maintenance, suspended manager, revoked session, other org; anon / authenticated / service_role on tables and functions", async () => {
  const l = await makeLease();
  for (const s of [await member("accountant"), await member("maintenance")]) {
    assert.deepEqual(await stage(s, l, "a.pdf", PDF()), { ok: false, reason: "forbidden" });
    assert.equal(await paperContractView3(s, l.lease), null);
    // The gateway itself refuses too (the TS role check is not the boundary).
    await refused(gw(`SELECT app.b001s3b_paper_stage($1,$1,'live',$2,$3,$4,'a.pdf',$5) result`, [ORG_ID, s.sessionId, randomUUID(), l.lease, PDF()], s), "42501");
    assert.deepEqual(await gw(`SELECT app.b001s3b_paper_view($1,$1,'live',$2,'staff',$3) result`, [ORG_ID, s.sessionId, l.lease], s), { status: "not_found" });
  }
  const suspended = await member("manager");
  await c.query(`UPDATE org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2`, [ORG_ID, suspended.userId]);
  await refused(gw(`SELECT app.b001s3b_paper_stage($1,$1,'live',$2,$3,$4,'a.pdf',$5) result`, [ORG_ID, suspended.sessionId, randomUUID(), l.lease, PDF()], suspended), "42501");
  const revoked = await member("admin");
  await c.query(`UPDATE auth_sessions SET revoked_at=now() WHERE id=$1`, [revoked.sessionId]);
  assert.deepEqual(await stage(revoked, l, "a.pdf", PDF()), { ok: false, reason: "forbidden" });
  // A claim that is not the session's user, and forged scope pins, refuse.
  const admin = await member("admin");
  await refused(gw(`SELECT app.b001s3b_paper_stage($1,$1,'live',$2,$3,$4,'a.pdf',$5) result`, [ORG_ID, admin.sessionId, randomUUID(), l.lease, PDF()], { ...admin, userId: USERS.admin }), "42501");
  await refused(gw(`SELECT app.b001s3b_paper_stage($1,$1,'live',$2,$3,$4,'a.pdf',$5) result`, [ORG_ID, admin.sessionId, randomUUID(), l.lease, PDF()], { ...admin, orgId: ORG2_ID }), "42501");
  // Other org: its admin with its own org pins gets not_found on this org's lease; with this org's pins, 42501.
  const other = await member("admin", ORG2_ID);
  assert.deepEqual(await stage(other, l, "a.pdf", PDF()), { ok: false, reason: "not_found" });
  await refused(gw(`SELECT app.b001s3b_paper_stage($1,$1,'live',$2,$3,$4,'a.pdf',$5) result`, [ORG_ID, other.sessionId, randomUUID(), l.lease, PDF()], { ...other, orgId: ORG_ID }), "42501");
  assert.equal(await paperContractView3(other, l.lease), null);
  // Clients have no EXECUTE and no table access; service_role reads the tables only through the gateways.
  for (const role of ["anon", "authenticated"]) {
    await refused(gw(`SELECT app.b001s3b_paper_view($1,$1,'live',$2,'staff',$3) result`, [ORG_ID, admin.sessionId, l.lease], admin, { role }), "42501", /permission denied/);
  }
  for (const role of ["anon", "authenticated", "service_role"]) {
    for (const sql of [`SELECT * FROM app.lease_paper_contracts`, `SELECT * FROM app.lease_paper_contract_files`, `SELECT * FROM app.lease_paper_staged_files`,
      `DELETE FROM app.lease_paper_staged_files`, `UPDATE app.lease_paper_contracts SET signed_on=current_date`]) {
      await refused(gw(sql, [], admin, { role }), "42501", /permission denied/);
    }
  }
  // Even the migration owner cannot change or delete a recorded contract (write guard).
  const ids = await staged(admin, l, [["k.pdf", PDF("keep")]]);
  assert.ok((await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids })).ok);
  for (const sql of [`UPDATE app.lease_paper_contracts SET signed_on=current_date WHERE lease_id=$1`, `DELETE FROM app.lease_paper_contracts WHERE lease_id=$1`]) {
    await c.query("SAVEPOINT s").catch(() => undefined);
    await refused(c.query(sql, [l.lease]), "42501", /cannot be changed/);
  }
  await refused(c.query(`DELETE FROM app.lease_paper_contract_files f USING app.lease_paper_contracts p WHERE p.id=f.contract_id AND p.lease_id=$1`, [l.lease]), "42501", /cannot be changed/);
});

test("readers: admin, manager, primary and co-tenant, current owner read; occupant, future / former owner, accountant, a staff user as tenant do not", async () => {
  const admin = await member("admin"), l = await makeLease();
  const ids = await staged(admin, l, [["t.pdf", PDF("t")]]);
  assert.ok((await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids })).ok);
  const future = await ownerFrom(l, "2999-01-01", null), former = await ownerFrom(l, "2000-01-01", "2001-01-01");
  const yes = [await member("manager"), await session(l.tenant, "tenant", null), await session(l.coTenant, "tenant", null), await session(l.owner, "owner", null)];
  const no = [await session(l.occupant, "tenant", null), await session(future, "owner", null), await session(former, "owner", null), await member("accountant"),
    await session(l.owner, "tenant", null), await session(l.tenant, "owner", null)];
  for (const s of yes) {
    const v = await paperContractView3(s, l.lease);
    assert.equal(v?.contract?.files[0].name, "t.pdf", `${s.kind} ${s.userId}`);
    assert.ok((await paperContractFile3(s, l.lease, v!.contract!.files[0].id))?.bytes.equals(PDF("t")));
  }
  for (const s of no) {
    assert.equal(await paperContractView3(s, l.lease), null, `${s.kind} ${s.userId}`);
  }
  // An active staff member who is also this lease's tenant contact does not read as tenant.
  const staffTenant = await member("maintenance");
  await c.query(`UPDATE contacts SET user_id=$1 WHERE id=$2`, [staffTenant.userId, l.tenantContact]);
  assert.equal(await paperContractView3({ ...staffTenant, kind: "tenant", role: null }, l.lease), null);
  // An archived tenant contact loses access.
  await c.query(`UPDATE contacts SET user_id=$1, archived_at=now() WHERE id=$2`, [l.tenant, l.tenantContact]);
  assert.equal(await paperContractView3(await session(l.tenant, "tenant", null), l.lease), null);
});

// ---------- open signing, paper final ----------
test("MGT-158-AC10 / D6: draft, sent, halted and partially signed online signings block paper; void and expiry release it", async () => {
  const admin = await member("admin"), l = await makeLease();
  const [stagedId] = await staged(admin, l, [["a.pdf", PDF("open")]]);
  const v = await version(admin, l, false);
  assert.deepEqual(await stage(admin, l, "b.pdf", PDF()), { ok: false, reason: "open" }, "draft is open");
  const rec = () => recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: "2026-01-01", stagedIds: [stagedId] });
  assert.deepEqual(await rec(), { ok: false, reason: "open" });
  for (const [status, state] of [["sent", "{}"], ["sent", `{"halted":"objection"}`], ["sent", `{"halted":"identity_failed"}`], ["partially_signed", "{}"]]) {
    await raw(`UPDATE esign_versions SET status=$2, state=state || $3::jsonb WHERE id=$1`, [v.versionId, status, state]);
    assert.deepEqual(await rec(), { ok: false, reason: "open" }, `${status} ${state}`);
  }
  // Expiry (S3a's sign_by, on main since #326), set inside a rolled-back transaction: an expired version is not open.
  const signByOf = async () => (await c.query(`SELECT sign_by::text s FROM esign_versions WHERE id=$1`, [v.versionId])).rows[0].s;
  const signByBefore = await signByOf();
  const answer = await gw(`SELECT app.b001s3b_paper_record($1,$1,'live',$2,$3,$4,'2026-01-01'::date,ARRAY[$5]::uuid[]) result`,
    [ORG_ID, admin.sessionId, randomUUID(), l.lease, stagedId], admin, { rollback: true, setup: async () => {
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(`UPDATE esign_versions SET sign_by=clock_timestamp()-interval '1 minute' WHERE id=$1`, [v.versionId]);
      await c.query(`SET LOCAL session_replication_role = DEFAULT`);
    } });
  assert.equal((answer as { status: string }).status, "saved", JSON.stringify(answer));
  assert.equal(await signByOf(), signByBefore, "rolled back");
  await raw(`UPDATE esign_versions SET status='voided', voided_at=now(), void_reason='test', voided_by=$2 WHERE id=$1`, [v.versionId, admin.userId]);
  const ok = await rec();
  assert.ok(ok.ok, JSON.stringify(ok));
});

test("MGT-158-AC11 / S3B-R02: paper is final — no new version after a 3.0 record, nor on a 3.0 org with a legacy row; other orgs unchanged", async () => {
  const admin = await member("admin"), l = await makeLease();
  const ids = await staged(admin, l, [["f.pdf", PDF("final")]]);
  assert.ok((await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids })).ok);
  await refused(version(admin, l, false), "23514", /Paper contract recorded/);
  assert.deepEqual(await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids }), { ok: false, reason: "signed" });
  // A legacy B-004 row on a 3.0 org (written before 3.0; emulated in replica mode) also makes the lease paper-final.
  const legacy = async (org: string, lease: string) => {
    const file = randomUUID();
    await raw(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,sha256,uploaded_by) VALUES($1,$2,'lease-documents-private',$3,'legacy.pdf','application/pdf',20,$4,$5)`,
      [file, org, `${org}/${lease}/${file}.pdf`, sha("legacy"), USERS.admin]);
    await raw(`INSERT INTO lease_signed_pdfs(org_id,lease_id,file_id,object_path,content) VALUES($1,$2,$3,$4,$5)`, [org, lease, file, `${org}/${lease}/${file}.pdf`, PDF("legacy")]);
  };
  const l2 = await makeLease();
  await legacy(ORG_ID, l2.lease);
  await refused(version(admin, l2, false), "23514", /Paper contract recorded/);
  const v2 = await paperContractView3(admin, l2.lease);
  assert.equal(v2?.contract, null);
  assert.equal(v2?.legacy.length, 1);
  assert.match(v2!.legacy[0].name, /^signed-lease-[0-9a-f-]+\.pdf$/, "legacy name is synthetic, never files.file_name");
  assert.ok((await paperContractFile3(await session(l2.tenant, "tenant", null), l2.lease, v2!.legacy[0].id))?.bytes.equals(PDF("legacy")), "tenant reads legacy without tenant_signed_pdf");
  assert.deepEqual(await stage(admin, l2, "x.pdf", PDF()), { ok: false, reason: "signed" });
  // On an org without both brand flags a legacy row does not block a version (today's behaviour).
  await org2(`{"brand_v2":true,"esign":true}`);
  const otherAdmin = await member("admin", ORG2_ID), l3 = await makeLease("active", ORG2_ID);
  await legacy(ORG2_ID, l3.lease);
  const v3 = await version(otherAdmin, l3, false);
  assert.ok(v3.versionId);
  await org2(`{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"esign":true}`);
});

test("race: record and an e-sign version INSERT serialise on the lease row; the second writer is refused in both orders", async () => {
  const admin = await member("admin");
  const other = new Client({ connectionString: process.env.DATABASE_URL }); await other.connect();
  try {
    // Order 1: a version insert holds the lease row (as a_b001_parent_before_version does); the record waits, then sees the draft.
    const l = await makeLease();
    const ids = await staged(admin, l, [["r.pdf", PDF("race")]]);
    await other.query("BEGIN");
    await other.query(`SELECT 1 FROM leases WHERE id=$1 FOR UPDATE`, [l.lease]);
    const pending = recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids });
    await new Promise((r) => setTimeout(r, 300));
    const caseId = randomUUID();
    await other.query("SET LOCAL session_replication_role = replica");
    await other.query(`INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,now()+interval '15 years')`, [caseId, ORG_ID, l.lease, admin.userId]);
    await other.query(`INSERT INTO esign_versions(id,case_id,status,body,pdf_bytes,content_digest,state,retention_until) VALUES($1,$2,'draft','x',$3,$4,'{}'::jsonb,now()+interval '15 years')`,
      [randomUUID(), caseId, Buffer.from("%PDF x"), sha(Buffer.from("%PDF x"))]);
    await other.query("COMMIT");
    assert.deepEqual(await pending, { ok: false, reason: "open" }, "record after a committed version insert");
    // Order 2: the record holds the lease row; a version insert cannot take it (NOWAIT → 55P03); after the record commits it is refused.
    const l2 = await makeLease();
    const ids2 = await staged(admin, l2, [["r2.pdf", PDF("race2")]]);
    await other.query("BEGIN");
    await other.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [admin.userId, ORG_ID]);
    await other.query("SET LOCAL ROLE service_role");
    const held = (await other.query(`SELECT app.b001s3b_paper_record($1,$1,'live',$2,$3,$4,$5::date,$6::uuid[]) result`,
      [ORG_ID, admin.sessionId, randomUUID(), l2.lease, await today(), ids2])).rows[0].result;
    assert.equal(held.status, "saved");
    // The e-sign lease lock (a_b001_parent_before_version takes this row FOR UPDATE NOWAIT) cannot be taken meanwhile.
    await refused(c.query(`SELECT 1 FROM leases WHERE id=$1 FOR UPDATE NOWAIT`, [l2.lease]), "55P03");
    await other.query("COMMIT");
    await refused(version(admin, l2, false), "23514", /Paper contract recorded/);
  } finally { await other.query("ROLLBACK").catch(() => undefined); await other.end(); }
});

// ---------- limits ----------
test("MGT-158-AC13: types by magic bytes, 8 MiB per file, 20 staged / per contract, 簽約日 no later than today (org timezone)", async () => {
  const admin = await member("admin"), l = await makeLease();
  assert.deepEqual(await stage(admin, l, "g.gif", GIF), { ok: false, reason: "invalid" });
  assert.deepEqual(await stage(admin, l, "e.pdf", Buffer.alloc(0)), { ok: false, reason: "invalid" });
  const over = Buffer.concat([PDF(), Buffer.alloc(PAPER_MAX_BYTES + 1 - PDF().length)]);
  assert.deepEqual(await stage(admin, l, "big.pdf", over), { ok: false, reason: "invalid" });
  // The gateway refuses the same file even when called directly (the app check is not the boundary).
  assert.deepEqual(await gw(`SELECT app.b001s3b_paper_stage($1,$1,'live',$2,$3,$4,'big.pdf',$5) result`, [ORG_ID, admin.sessionId, randomUUID(), l.lease, over], admin), { status: "invalid" });
  assert.deepEqual(await gw(`SELECT app.b001s3b_paper_stage($1,$1,'live',$2,$3,$4,'g.gif',$5) result`, [ORG_ID, admin.sessionId, randomUUID(), l.lease, GIF], admin), { status: "invalid" });
  const exact = Buffer.concat([PDF(), Buffer.alloc(PAPER_MAX_BYTES - PDF().length)]);
  const ids = await staged(admin, l, [["exact.pdf", exact]]);
  for (let i = 1; i < 20; i++) ids.push(...await staged(admin, l, [[`p${i}.pdf`, PDF(`n${i}`)]]));
  assert.deepEqual(await stage(admin, l, "p21.pdf", PDF("21")), { ok: false, reason: "limit" });
  // Another uploader has their own 20.
  const manager = await member("manager");
  assert.ok((await stage(manager, l, "m.pdf", PDF("m"))).ok);
  const tomorrow = (await c.query<{ d: string }>(`SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date + 1)::text d`)).rows[0].d;
  assert.deepEqual(await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: tomorrow, stagedIds: ids }), { ok: false, reason: "invalid" });
  assert.deepEqual(await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: "1899-12-31", stagedIds: ids }), { ok: false, reason: "invalid" });
  assert.deepEqual(await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: [] }), { ok: false, reason: "invalid" });
  assert.deepEqual(await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: [...ids, randomUUID()] }), { ok: false, reason: "invalid" });
  // Another uploader's staged file cannot be recorded or removed by this admin.
  const mine = (await c.query<{ id: string }>(`SELECT id::text FROM app.lease_paper_staged_files WHERE uploaded_by=$1`, [manager.userId])).rows[0].id;
  assert.deepEqual(await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: [mine] }), { ok: false, reason: "invalid" });
  assert.deepEqual(await unstagePaperFile3(admin, { leaseId: l.lease, stagedId: mine }), { ok: false, reason: "not_found" });
  assert.deepEqual(await unstagePaperFile3(manager, { leaseId: l.lease, stagedId: mine }), { ok: true });
  // 20 files including an exact 8 MiB one record.
  const r = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal((await c.query(`SELECT file_count FROM app.lease_paper_contracts WHERE lease_id=$1`, [l.lease])).rows[0].file_count, 20);
});

test("MGT-158-AC13a: the server refuses more than 10 MB in all, for somebody who goes around the page, and keeps nothing of it", async () => {
  const admin = await member("admin"), l = await makeLease(), signedOn = await today();
  const size = (bytes: number, tag: string) => Buffer.concat([PDF(tag), Buffer.alloc(bytes - PDF(tag).length)]);
  const state = async () => (await c.query(`SELECT status::text, esign_status::text AS esign, signed_at::text,
    (SELECT count(*)::int FROM app.lease_paper_contracts p WHERE p.lease_id=l.id) AS contracts,
    (SELECT count(*)::int FROM app.lease_paper_staged_files s WHERE s.lease_id=l.id) AS waiting,
    (SELECT count(*)::int FROM audit_log a WHERE a.org_id=l.org_id AND a.new_row->>'leaseId'=l.id::text) AS audits FROM leases l WHERE id=$1`, [l.lease])).rows[0];
  const rest = PAPER_MAX_TOTAL_BYTES - PAPER_MAX_BYTES;
  const [large, over, exact] = await staged(admin, l, [["1.pdf", size(PAPER_MAX_BYTES, "1")], ["2.pdf", size(rest + 1, "2")], ["3.pdf", size(rest, "3")]]);
  const before = await state(), requestId = randomUUID();
  assert.equal(before.contracts, 0); assert.equal(before.waiting, 3);
  assert.deepEqual(await recordPaperContract3(admin, { requestId, leaseId: l.lease, signedOn, stagedIds: [large, over] }), { ok: false, reason: "limit" });
  assert.deepEqual(await state(), before, "no contract, no active lease, no record of one; the files still wait");
  // Exactly 10 MB is allowed, with the same request.
  const saved = await recordPaperContract3(admin, { requestId, leaseId: l.lease, signedOn, stagedIds: [large, exact] });
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.equal((await state()).contracts, 1);
});

test("S3B-R05: replay only for the same request payload; stage replay by request id", async () => {
  const admin = await member("admin"), l = await makeLease();
  const requestA = randomUUID();
  const first = await stage(admin, l, "a.pdf", PDF("ra"), requestA);
  assert.deepEqual(await stage(admin, l, "a.pdf", PDF("ra"), requestA), { ok: true, stagedId: (first as { stagedId: string }).stagedId, replayed: true });
  assert.deepEqual(await stage(admin, l, "a.pdf", PDF("other"), requestA), { ok: false, reason: "conflict" });
  const [a] = [(first as { stagedId: string }).stagedId];
  const [b] = await staged(admin, l, [["b.pdf", PDF("rb")]]);
  const request = randomUUID(), signedOn = await today();
  const r1 = await recordPaperContract3(admin, { requestId: request, leaseId: l.lease, signedOn, stagedIds: [a, b] });
  assert.ok(r1.ok && !r1.replayed);
  assert.deepEqual(await recordPaperContract3(admin, { requestId: request, leaseId: l.lease, signedOn, stagedIds: [a, b] }),
    { ok: true, contractId: (r1 as { contractId: string }).contractId, activated: false, invoiceId: null, replayed: true, voided: false });
  assert.deepEqual(await recordPaperContract3(admin, { requestId: request, leaseId: l.lease, signedOn, stagedIds: [b, a] }), { ok: false, reason: "conflict" });
  assert.deepEqual(await recordPaperContract3(admin, { requestId: request, leaseId: l.lease, signedOn: "2026-01-02", stagedIds: [a, b] }), { ok: false, reason: "conflict" });
});

test("MGT-158-AC28: admin records paper without ID photos under every signing policy", async () => {
  const admin = await member("admin");
  const settings = (await c.query("SELECT settings FROM organizations WHERE id=$1", [ORG_ID])).rows[0].settings;
  try {
    for (const v2 of [false, true]) {
      await setIdGateV2(v2);
      for (const collect of [false, true]) for (const required of [false, true]) {
        await c.query(`UPDATE organizations SET settings=coalesce(settings,'{}') ||
          jsonb_build_object('collect_id',$2::boolean,'require_id_before_sign',$3::boolean) WHERE id=$1`, [ORG_ID, collect, required]);
        const l = await makeLease("active");
        const ids = await staged(admin, l, [["id.pdf", PDF("id")]]);
        const result = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids });
        assert.ok(result.ok && !result.activated && result.invoiceId === null, JSON.stringify({ v2, collect, required, result }));
        assert.equal((await c.query("SELECT id FROM app.lease_paper_contracts WHERE lease_id=$1", [l.lease])).rows[0].id, result.contractId);
        assert.equal((await c.query("SELECT 1 FROM app.lease_paper_staged_files WHERE lease_id=$1", [l.lease])).rowCount, 0);
      }
    }
  } finally {
    await c.query("UPDATE organizations SET settings=$2 WHERE id=$1", [ORG_ID, settings]);
    await setIdGateV2(true);
  }
});

test("S3B-R03: pending signatures become signed; imported leases unchanged", async () => {
  const admin = await member("admin");
  const l = await makeLease("active");
  await c.query(`INSERT INTO lease_signatures(org_id,lease_id,contact_id,signer_role,signing_order,status) VALUES($1,$2,$3,'tenant',1,'pending')`, [ORG_ID, l.lease, l.tenantContact]);
  const ids = await staged(admin, l, [["s.pdf", PDF("sig")]]);
  const r = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids });
  assert.ok(r.ok && !r.activated && r.invoiceId === null, JSON.stringify(r));
  const sig = (await c.query(`SELECT status::text, consent_text_key k, signed_at IS NOT NULL signed, document_sha256 h FROM lease_signatures WHERE lease_id=$1`, [l.lease])).rows[0];
  // The schema requires a document_sha256 on a signed row: an opaque contract reference, never a content hash (S3B-R2-01).
  assert.deepEqual(sig, { status: "signed", k: "lease.paper", signed: true, h: paperContractReference((r as { contractId: string }).contractId) });
  const ev = (await c.query(`SELECT e.details->>'medium' m, e.document_sha256 h FROM lease_signature_events e JOIN lease_signatures s ON s.id=e.signature_id WHERE s.lease_id=$1`, [l.lease])).rows;
  assert.deepEqual(ev, [{ m: "paper_v3", h: null }]);
  assert.equal((await c.query(`SELECT count(*)::int n FROM invoices WHERE lease_id=$1`, [l.lease])).rows[0].n, 0);
  const imported = await makeLease("active");
  await c.query(`UPDATE leases SET status='ended', esign_status='imported' WHERE id=$1`, [imported.lease]);
  const idsI = await staged(admin, imported, [["i.pdf", PDF("imp")]]);
  assert.ok((await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: imported.lease, signedOn: await today(), stagedIds: idsI })).ok);
  assert.deepEqual((await c.query(`SELECT status::text s, esign_status::text e FROM leases WHERE id=$1`, [imported.lease])).rows[0], { s: "ended", e: "imported" });
});

// ---------- flag ----------
test("flag: org paper_contract_v3 OFF, brand_v3 OFF or brand_v2 only → disabled for every gateway and reader, nothing written; app admission", async () => {
  const admin = await member("admin", ORG2_ID), l = await makeLease("active", ORG2_ID);
  const cases: [string, string][] = [["paper on, no brand flags", `{"paper_contract_v3":true}`], ["paper off, both brand", `{"paper_contract_v3":false,"brand_v2":true,"brand_v3":true}`],
    ["paper null", `{"paper_contract_v3":null,"brand_v2":true,"brand_v3":true}`], ["paper string", `{"paper_contract_v3":"true","brand_v2":true,"brand_v3":true}`],
    ["brand_v2 only", `{"paper_contract_v3":true,"brand_v2":true,"brand_v3":false}`]];
  for (const [label, flags] of cases) {
    await c.query(`UPDATE organizations SET feature_flags=(feature_flags - 'paper_contract_v3' - 'brand_v2' - 'brand_v3') || $2::jsonb WHERE id=$1`, [ORG2_ID, flags]);
    assert.deepEqual(await stage(admin, l, "a.pdf", PDF()), { ok: false, reason: "disabled" }, label);
    assert.deepEqual(await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: "2026-01-01", stagedIds: [randomUUID()] }), { ok: false, reason: "disabled" }, label);
    assert.deepEqual(await unstagePaperFile3(admin, { leaseId: l.lease, stagedId: randomUUID() }), { ok: false, reason: "disabled" }, label);
    assert.equal(await paperContractView3(admin, l.lease), null, label);
  }
  assert.equal((await c.query(`SELECT count(*)::int n FROM app.lease_paper_staged_files WHERE org_id=$1`, [ORG2_ID])).rows[0].n, 0);
  await org2(`{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"esign":true}`);
  // App admission: env kill, strict org flag, brand read; a throwing lookup is OFF.
  const s = { orgId: ORG_ID };
  assert.equal(await paperContractAvailableFor(s, { env: {} }), false);
  assert.equal(await paperContractAvailableFor(s, { env: { PAPER_CONTRACT_V3_ENABLED: "1" } }), false);
  assert.equal(await paperContractAvailableFor(s, { env: { PAPER_CONTRACT_V3_ENABLED: "true" } }), true);
  assert.equal(await paperContractAvailableFor(s, { env: { PAPER_CONTRACT_V3_ENABLED: "true" }, lookupFlag: async () => "true" }), false);
  assert.equal(await paperContractAvailableFor(s, { env: { PAPER_CONTRACT_V3_ENABLED: "true" }, lookupFlag: async () => { throw new Error("db"); } }), false);
  assert.equal(await paperContractAvailableFor(s, { env: { PAPER_CONTRACT_V3_ENABLED: "true" }, brand: async () => { throw new Error("db"); } }), false);
  assert.equal(await paperContractAvailableFor(s, { env: { PAPER_CONTRACT_V3_ENABLED: "true" }, brand: async () => false }), false);
});

// ---------- legacy writer on 3.0 (S3-R12 head behaviour; the red proof is in b001-s3b-red) ----------
test("S3-R12: on a both-flags org every lease_signed_pdfs insert is refused (authenticated, service_role); brand_v2-only and no-flag orgs unchanged", async () => {
  const admin = await member("admin"), l = await makeLease();
  const file = randomUUID();
  await raw(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,sha256,uploaded_by) VALUES($1,$2,'lease-documents-private',$3,'v3.pdf','application/pdf',20,$4,$5)`,
    [file, ORG_ID, `${ORG_ID}/${l.lease}/${file}.pdf`, sha("v3"), admin.userId]);
  const insert = `INSERT INTO lease_signed_pdfs(org_id,lease_id,file_id,object_path,content) VALUES($1,$2,$3,$4,$5)`;
  for (const role of ["authenticated", "service_role"]) {
    await refused(gw(insert, [ORG_ID, l.lease, file, `${ORG_ID}/${l.lease}/${file}.pdf`, PDF()], admin, { role, setup: async () => {
      await c.query(`SELECT set_config('request.jwt.claim.role',$1,true)`, [role]); } }), "42501", /Use the 3\.0 paper path/);
  }
  const otherAdmin = await member("admin", ORG2_ID);
  await org2(`{"brand_v2":true}`);
  const l2 = await makeLease("active", ORG2_ID), file2 = randomUUID();
  await raw(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,sha256,uploaded_by) VALUES($1,$2,'lease-documents-private',$3,'v2.pdf','application/pdf',20,$4,$5)`,
    [file2, ORG2_ID, `${ORG2_ID}/${l2.lease}/${file2}.pdf`, sha("v2"), otherAdmin.userId]);
  await gw(insert, [ORG2_ID, l2.lease, file2, `${ORG2_ID}/${l2.lease}/${file2}.pdf`, PDF()], otherAdmin, { rollback: true });
});

// ---------- sweep ----------
test("stage sweep: OFF by default; dry_run counts only; delete needs the setting and the call; never touches record tables", async () => {
  const admin = await member("admin"), l = await makeLease();
  const [old] = await staged(admin, l, [["old.pdf", PDF("old")]]);
  await staged(admin, l, [["new.pdf", PDF("new")]]);
  await raw(`UPDATE app.lease_paper_staged_files SET created_at=clock_timestamp()-interval '25 hours' WHERE id=$1`, [old]);
  const count = async () => (await c.query<{ n: number }>(`SELECT count(*)::int n FROM app.lease_paper_staged_files`)).rows[0].n;
  const contracts = async () => (await c.query<{ n: number }>(`SELECT count(*)::int n FROM app.lease_paper_contract_files`)).rows[0].n;
  const n0 = await count(), k0 = await contracts();
  assert.equal((await c.query(`SELECT count(*)::int n FROM platform_settings WHERE key='paper_stage_sweep'`)).rows[0].n, 0, "ships with no setting (OFF)");
  assert.deepEqual(await runPaperStageSweep("delete"), { disabled: true });
  assert.deepEqual(await runPaperStageSweep("dry_run"), { disabled: true });
  const set = (v: string) => c.query(`INSERT INTO platform_settings(key,value) VALUES('paper_stage_sweep',$1::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [v]);
  try {
    await set(`{"enabled":"true","mode":"delete"}`);
    assert.deepEqual(await runPaperStageSweep("delete"), { disabled: true }, "non-boolean enabled is OFF");
    await set(`{"enabled":true,"mode":"purge"}`);
    assert.deepEqual(await runPaperStageSweep("delete"), { disabled: true }, "unknown mode is OFF");
    await set(`{"enabled":true,"mode":"dry_run"}`);
    assert.deepEqual(await runPaperStageSweep("delete"), { mode: "dry_run", wouldDelete: 1 }, "the setting's dry_run wins over the call");
    assert.equal(await count(), n0);
    await set(`{"enabled":true,"mode":"delete"}`);
    assert.deepEqual(await runPaperStageSweep("dry_run"), { mode: "dry_run", wouldDelete: 1 }, "the call's dry_run wins over the setting");
    assert.equal(await count(), n0);
    assert.deepEqual(await runPaperStageSweep("delete"), { mode: "delete", deleted: 1 });
    assert.equal(await count(), n0 - 1);
    assert.equal(await contracts(), k0, "record tables untouched");
  } finally { await c.query(`DELETE FROM platform_settings WHERE key='paper_stage_sweep'`); }
  for (const role of ["anon", "authenticated"]) {
    await refused(gw(`SELECT app.b001s3b_paper_stage_sweep('dry_run') result`, [], admin, { role }), "42501", /permission denied/);
  }
});

test("code r1: record errors keep their reason through the rollback wrapper (42501 → forbidden, 55P03 → busy, other SQL → failed)", async () => {
  const admin = await member("admin"), l = await makeLease();
  const form = { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: [randomUUID()] };
  for (const [sqlstate, reason] of [["42501", "forbidden"], ["55P03", "busy"], ["XX000", "failed"]] as const) {
    const transaction = (async () => { throw mapDbError(Object.assign(new Error("probe"), { code: sqlstate })); }) as never;
    assert.deepEqual(await recordPaperContract3(admin, form, { transaction }), { ok: false, reason }, sqlstate);
    assert.deepEqual(await stagePaperFile3(admin, { requestId: randomUUID(), leaseId: l.lease, fileName: "a.pdf", bytes: new Uint8Array(PDF()) }, { transaction }), { ok: false, reason }, sqlstate);
  }
});

// ---------- metering (Ron 2026-11-24 PR-079 OQ-S3B-5) ----------
test("PR-079 OQ-S3B-5: with usage_events ON a paper record meters stored_bytes per file and no signatures event", async () => {
  const admin = await member("admin"), l = await makeLease("draft");
  const saved = (await c.query<{ v: unknown }>(`SELECT value v FROM platform_settings WHERE key='usage_events'`)).rows[0]?.v ?? null;
  const flags = (await c.query<{ f: unknown }>(`SELECT feature_flags f FROM organizations WHERE id=$1`, [ORG_ID])).rows[0].f;
  try {
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"usage_events":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    const set = await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='usage_events'`, [ORG_ID]);
    assert.equal(set.rowCount, 1, "the usage_events platform setting exists, so metering is really ON");
    const ids = await staged(admin, l, [["a.pdf", PDF("m1")], ["b.png", PNG]]);
    const r = await recordPaperContract3(admin, { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: ids });
    assert.ok(r.ok, JSON.stringify(r));
    const contractId = (r as { contractId: string }).contractId;
    const rows = (await c.query<{ dimension: string; n: number; q: string }>(`SELECT u.dimension, count(*)::int n, sum(u.quantity)::text q FROM app.usage_events u
      WHERE u.org_id=$1 AND (u.source_id=$2 OR u.source_id IN (SELECT f.id::text FROM app.lease_paper_contract_files f WHERE f.contract_id=$2::uuid))
      GROUP BY u.dimension ORDER BY u.dimension`, [ORG_ID, contractId])).rows;
    const bytes = (await c.query<{ q: string }>(`SELECT sum(size_bytes)::text q FROM app.lease_paper_contract_files WHERE contract_id=$1`, [contractId])).rows[0].q;
    assert.deepEqual(rows, [{ dimension: "stored_bytes", n: 2, q: bytes }], "B001S3B-METER: paper recorded a signatures usage event or wrong stored_bytes");
  } finally {
    await c.query(`UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1`, [ORG_ID, JSON.stringify(flags)]);
    await c.query(`UPDATE platform_settings SET value=$1::jsonb WHERE key='usage_events'`, [saved === null ? null : JSON.stringify(saved)]);
  }
});
