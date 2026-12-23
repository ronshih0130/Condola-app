import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { Client } from "pg";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { POST as pdfRoute } from "../app/api/vendor-documents/pdf/route";
import CaseSharePage from "../app/s/[token]/page";
import { GET as photoRoute } from "../app/s/[token]/photos/[id]/route";
import { loadShareView, staffCaseShare, staffRevokeCaseShare } from "./b110-case-share";
import { svc, tx } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";
import { hashVendorToken } from "./vendor-repair-rules";

const origin = "http://127.0.0.1:43123";
const NINETY_DAYS_MS = 2160 * 3600 * 1000;
const privateTitle = "F18 private repair title";
const manager: Session = {
  userId: USERS.manager, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID,
  role: "manager", kind: "staff", environment: "live", name: "F18 manager", email: "",
  locale: "zh-TW", calendar: "gregorian", leaseId: null,
};
const accountant: Session = { ...manager, userId: USERS.accountant, sessionId: randomUUID(), role: "accountant" };
const otherOrg: Session = { ...manager, userId: USERS.coastAdmin, sessionId: randomUUID(), role: "admin", orgId: ORG2_ID, liveOrgId: ORG2_ID };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;

// No external object store is used even if a regression admits an unapproved photo.
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
let storageReads = 0;
const storage = createServer((_request, response) => {
  storageReads++;
  response.setHeader("content-type", "image/jpeg");
  response.end(jpeg);
});
const savedEnv = {
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  DEMO_MODE: process.env.DEMO_MODE,
  ID_DOC_ENCRYPTION_KEY: process.env.ID_DOC_ENCRYPTION_KEY,
};
function restoreEnv(key: keyof typeof savedEnv) {
  const value = savedEnv[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

test.before(async () => {
  (globalThis as Record<string, unknown>).React ??= React;
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await new Promise<void>(resolve => storage.listen(0, "127.0.0.1", resolve));
  const address = storage.address();
  assert.ok(address && typeof address !== "string");
  process.env.SUPABASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "local-fixture-only";
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    restoreEnv("DEMO_MODE");
    restoreEnv("ID_DOC_ENCRYPTION_KEY");
  }
  const flags = { vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, vendor_docs_v3: true, vendor_documents: true };
  await db.query("UPDATE public.organizations SET plan_tier='beta', feature_flags=feature_flags||$2::jsonb WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID], JSON.stringify(flags)]);
  for (const key of ["vendor_job_v3", "vendor_link", "vendor_docs_v3", "vendor_documents"]) {
    await db.query("INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
      [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] })]);
  }
  for (const session of [manager, accountant, otherOrg]) {
    await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",
      [session.sessionId, session.userId, randomBytes(32).toString("hex")]);
  }
});

test.after(async () => {
  if (storage.listening) await new Promise<void>(resolve => storage.close(() => resolve()));
  restoreEnv("SUPABASE_URL");
  restoreEnv("SUPABASE_SERVICE_ROLE_KEY");
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

type Case = { ticket: string; job: string; profile: string };
let fixtureNumber = 0;
async function fixture(): Promise<Case> {
  const ticket = randomUUID(), job = randomUUID();
  const phone = "+1202555" + String(100 + ++fixtureNumber).padStart(4, "0");
  const contact = (await db.query<{ id: string }>("INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164) VALUES($1,true,'F18 vendor',$2) RETURNING id", [ORG_ID, phone])).rows[0].id;
  const property = (await db.query<{ id: string }>("SELECT id FROM public.properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1", [ORG_ID])).rows[0].id;
  await db.query(`INSERT INTO public.maintenance_tickets(id,org_id,ticket_number,property_id,status,category,title,assigned_vendor_contact_id,currency)
    VALUES($1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),$3,'closed','plumbing',$4,$5,'TWD')`,
    [ticket, ORG_ID, property, privateTitle, contact]);
  await db.query(`INSERT INTO public.repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,scope,sharing_approved_at,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'F18 vendor',$4,'Weekdays',$5,clock_timestamp()+interval '1 day','case_collaboration',clock_timestamp(),'shared',$6)`,
    [job, ORG_ID, ticket, phone, hashVendorToken(randomBytes(32).toString("base64url")), contact]);
  const profile = (await db.query<{ id: string }>(`INSERT INTO public.vendor_profiles(org_id,contact_id,vendor_code,kind,display_name,phone_e164)
    VALUES($1,$2,'F18','individual','F18 vendor',$3) RETURNING id`, [ORG_ID, contact, phone])).rows[0].id;
  return { ticket, job, profile };
}

async function issue(f: Case, seq: number, issuedAt: Date) {
  const id = (await db.query<{ id: string }>(`INSERT INTO public.vendor_documents(org_id,vendor_profile_id,ticket_id,kind,seq,doc_no,buyer,items,total_minor,issued_at,idempotency_key)
    VALUES($1,$2,$3,'completion_statement',$4,$5,'{"kind":"company","name":"Fixture"}','[]',5200,$6,$7) RETURNING id`,
    [ORG_ID, f.profile, f.ticket, seq, `F18-${seq}`, issuedAt, randomUUID()])).rows[0].id;
  await db.query("INSERT INTO public.vendor_document_pdf_bytes(document_id,org_id,bytes,snapshot) VALUES($1,$2,'\\x255044462d'::bytea,'{}')", [id, ORG_ID]);
  return id;
}

async function photo(f: Case, phase: "before" | "after", approved: boolean, name: string) {
  const file = randomUUID();
  await db.query("INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes) VALUES($1,$2,'ticket-photos-private',$3,$4,'image/jpeg',16)",
    [file, ORG_ID, `org/${ORG_ID}/tickets/${f.ticket}/${file}.jpg`, name]);
  const id = (await db.query<{ id: string }>("INSERT INTO public.ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase) VALUES($1,$2,$3,false,$4,$5) RETURNING id",
    [ORG_ID, f.ticket, file, f.job, phase])).rows[0].id;
  if (approved) await db.query("INSERT INTO public.repair_vendor_job_shared_photos(org_id,job_id,attachment_id,approved_by) VALUES($1,$2,$3,$4)", [ORG_ID, f.job, id, manager.userId]);
  // Spec-Change: VEN-29-AC4a, a photo of the finished work is shared after a report has sent it. These stand for sent ones.
  if (phase === "after") await db.query("INSERT INTO app.b097_sent_photos(attachment_id,sent_with) VALUES($1,'earlier')", [id]);
  return id;
}

const tokenOf = (url: string) => decodeURIComponent(new URL(url).pathname.split("/").at(-1)!);
const renderPage = async (token: string) => renderToStaticMarkup(await CaseSharePage({ params: Promise.resolve({ token }) }) as React.ReactElement);
const getPhoto = (token: string, id: string) => photoRoute(new Request(origin), { params: Promise.resolve({ token, id }) });

test("F18 case share expires 90 days after creation, regardless of copy, issue or void", async () => {
  const f = await fixture();
  const firstDocument = await issue(f, 1, new Date(Date.now() - 7 * 86400000));
  const opened = await staffCaseShare(manager, f.ticket, false, origin);
  const created = (await db.query<{ created_at: Date }>("SELECT created_at FROM app.case_shares WHERE ticket_id=$1", [f.ticket])).rows[0].created_at;
  const deadline = created.getTime() + NINETY_DAYS_MS;
  const copied = await staffCaseShare(manager, f.ticket, true, origin);
  // On the pre-F18 code this copy advances the earlier document-based deadline.
  assert.equal(Date.parse(copied.expiresAt), Date.parse(opened.expiresAt), "copy must never extend the share");
  assert.equal(Date.parse(opened.expiresAt), deadline, "creation is the sole start of a new share's lifetime");
  assert.equal((await db.query("SELECT expires_at=created_at+interval '2160 hours' AS exact FROM app.case_shares WHERE ticket_id=$1", [f.ticket])).rows[0].exact, true);
  const check = async (copy: boolean) => {
    const link = await staffCaseShare(manager, f.ticket, copy, origin);
    assert.ok(link.url === opened.url, "same share URL");
    assert.equal(Date.parse(link.expiresAt), deadline);
  };
  await check(true);
  await issue(f, 2, new Date(created.getTime() + 1000));
  await check(false);
  await db.query("UPDATE public.vendor_documents SET status='voided',voided_at=$2,void_reason='Fixture' WHERE id=$1",
    [firstDocument, new Date(created.getTime() + 2000)]);
  await check(false);
  await check(true);

  // A fixture older than the cutoff remains expired even though freshly copied and with recent documents.
  await db.query(`UPDATE app.case_shares SET created_at=statement_timestamp()-interval '2161 hours',
    expires_at=statement_timestamp()-interval '1 hour' WHERE ticket_id=$1`, [f.ticket]);
  const token = tokenOf(opened.url);
  const approved = await photo(f, "after", true, "approved.jpg");
  const stale = await staffCaseShare(manager, f.ticket, true, origin);
  assert.ok(stale.url === opened.url && Date.parse(stale.expiresAt) < Date.now(), "copy cannot revive an expired link");
  assert.equal((await loadShareView(token))?.state, "expired");
  assert.equal((await getPhoto(token, approved)).status, 404);
});

test("F18 case share exposes category and only approved completion photos, including direct photo requests", async () => {
  const f = await fixture();
  await issue(f, 1, new Date());
  const approved = await photo(f, "after", true, "approved.jpg");
  const unapproved = await photo(f, "after", false, "unapproved.jpg");
  const before = await photo(f, "before", true, "before.jpg");
  const token = tokenOf((await staffCaseShare(manager, f.ticket, true, origin)).url);

  const raw = await svc(null, async client => (await client.query("SELECT app.b110_share_view($1,false) r", [hashVendorToken(token)])).rows[0].r);
  assert.equal(raw.state, "ok");
  assert.equal(raw.category, "plumbing");
  assert.ok(!Object.hasOwn(raw, "title") && !JSON.stringify(raw).includes(privateTitle), "raw gateway omits the title");
  assert.equal(raw.photos.length, 1);
  assert.ok(raw.photos[0].id === approved, "only the approved after photo is listed");
  assert.equal(raw.documents.length, 1);
  assert.equal(raw.documents[0].totalMinor, "5200");
  const view = await loadShareView(token);
  assert.ok(view?.state === "ok" && view.category === "plumbing" && !Object.hasOwn(view, "title"));
  const html = await renderPage(token);
  assert.ok(html.includes("<h1>給排水</h1>") && !html.includes(privateTitle));
  assert.ok(html.includes("approved.jpg") && !html.includes("unapproved.jpg") && !html.includes("before.jpg"));

  const reads = storageReads;
  assert.equal((await getPhoto(token, approved)).status, 200);
  assert.equal((await getPhoto(token, unapproved)).status, 404);
  assert.equal((await getPhoto(token, before)).status, 404);
  assert.equal(storageReads, reads + 1, "only the approved completion photo reached storage");
});

test("F18 case share revoke is staff-only and immediately stops a reopened case's public content", async () => {
  const f = await fixture();
  const documentId = await issue(f, 1, new Date());
  const approved = await photo(f, "after", true, "approved.jpg");
  const token = tokenOf((await staffCaseShare(manager, f.ticket, true, origin)).url);
  const documentRequest = () => pdfRoute(new Request(`${origin}/api/vendor-documents/pdf`, {
    method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ token, documentId }),
  }));
  assert.equal((await documentRequest()).status, 404, "a live share token cannot download a vendor PDF");
  await db.query("UPDATE public.maintenance_tickets SET status='in_progress' WHERE org_id=$1 AND id=$2", [ORG_ID, f.ticket]);
  assert.equal((await loadShareView(token))?.state, "ok");
  assert.equal((await getPhoto(token, approved)).status, 200);
  for (const session of [accountant, otherOrg]) {
    await assert.rejects(staffRevokeCaseShare(session, f.ticket), (error: unknown) => error instanceof FlowError);
  }
  // The service-only gateway is not executable from a signed-in client's RLS transaction.
  await assert.rejects(tx(manager.userId, client => client.query("SELECT app.b110_staff_revoke($1,$1,'live',$2,false,$3)",
    [ORG_ID, manager.sessionId, f.ticket]), { orgId: ORG_ID }),
    (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === "42501");
  assert.equal((await loadShareView(token))?.state, "ok");

  assert.equal(await staffRevokeCaseShare(manager, f.ticket), "revoked");
  const gone = await loadShareView(token);
  assert.equal(gone?.state, "revoked");
  assert.deepEqual(Object.keys(gone ?? {}).sort(), ["company", "state"]);
  const html = await renderPage(token);
  assert.ok(html.includes("這個分享已撤銷") && !html.includes("F18-1") && !html.includes("approved.jpg") && !html.includes(privateTitle));
  const reads = storageReads;
  const response = await getPhoto(token, approved);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(storageReads, reads);
  assert.equal(existsSync("src/app/s/[token]/documents"), false, "no public document route");
  assert.equal((await documentRequest()).status, 404, "a revoked share token cannot download a vendor PDF");
  assert.equal(await staffRevokeCaseShare(manager, f.ticket), "none");
});

test("F18 migration never lengthens a legacy deadline", async () => {
  // Recreate the expiry preimage inside a transaction on the private clone,
  // apply the actual migration, and roll back to the fully migrated schema.
  await db.query("BEGIN");
  try {
    const created = new Date("2026-06-01T00:00:00Z");
    const day = 24 * 3600 * 1000;
    const short = await fixture(), long = await fixture();
    await issue(short, 1, new Date(created.getTime() - 10 * day));
    await issue(long, 1, created);
    const original = readFileSync("supabase/migrations/20261116210000_b110_case_share.sql", "utf8");
    const oldExpiry = original.match(/^CREATE FUNCTION app\.b110_expires_at\([\s\S]*?^\$\$;/m);
    assert.ok(oldExpiry, "original B-110 expiry definition");
    await db.query(oldExpiry[0].replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION"));
    await db.query("ALTER TABLE app.case_shares DROP COLUMN expires_at");
    for (const [f, lastCopy] of [[short, null], [long, new Date(created.getTime() + 10 * day)]] as const) {
      const token = randomBytes(32).toString("base64url");
      await db.query(`INSERT INTO app.case_shares(org_id,ticket_id,token_hash,token,created_by_kind,created_by,created_at,last_copied_at)
        VALUES($1,$2,$3,$4,'staff',$5,$6,$7)`, [ORG_ID, f.ticket, hashVendorToken(token), token, manager.userId, created, lastCopy]);
    }
    const expiry = async (ticket: string) => (await db.query<{ deadline: Date }>(
      "SELECT app.b110_expires_at(s) AS deadline FROM app.case_shares s WHERE s.ticket_id=$1", [ticket])).rows[0].deadline.getTime();
    const oldShort = created.getTime() + NINETY_DAYS_MS - 10 * day;
    const oldLong = created.getTime() + NINETY_DAYS_MS + 10 * day;
    assert.equal(await expiry(short.ticket), oldShort);
    assert.equal(await expiry(long.ticket), oldLong);
    const migration = readFileSync("supabase/migrations/20261231209000_f18_case_share_tighten.sql", "utf8");
    await db.query(migration.replace(/^(?:BEGIN|COMMIT);$/gm, ""));
    assert.equal(await expiry(short.ticket), oldShort, "keep the earlier existing expiry");
    assert.equal(await expiry(long.ticket), created.getTime() + NINETY_DAYS_MS, "cap the sliding expiry at creation");
  } finally {
    await db.query("ROLLBACK");
  }
});
