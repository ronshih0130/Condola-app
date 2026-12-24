import "next/dist/server/node-environment-baseline";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { svc, tx } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { completeVendorCase, loadVendorDone, staffReopenRepair } from "./b097-vendor-close";
import { vendorTenantPhone } from "./b098-vendor-phone";
import { loadVendorCase } from "./b105-vendor-case";
import { ticketDetail } from "./queries";
import { asApiRole } from "./esign/line-source-guard.test";
import { submitVendorCompletion } from "./vendor-job";
import { approveVendorSharing, loadVendorJob, streamVendorPhoto, submitVendorReport } from "./vendor-repair";
import { ticketPhotoPath } from "./repair-rules";
import { issueVendorUploadGrant } from "./ticket-photos";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

type Photos = typeof import("./b097-vendor-photos");
// Loaded where they are used, so that every test here also runs (and fails for its own reason) on code without them.
const absent = (): never => { throw new Error("photos can't be removed here yet"); };
const removeVendorPhoto = async (...args: Parameters<Photos["removeVendorPhoto"]>) => (await import("./b097-vendor-photos").catch(absent)).removeVendorPhoto(...args);
const sweepVendorPhotos = async (...args: Parameters<Photos["sweepVendorPhotos"]>) => (await import("./b097-vendor-photos").catch(absent)).sweepVendorPhotos(...args);

// VEN-29-AC4a and VEN-01: a photo of the finished work is the vendor's alone until the report is sent, the photos on the vendor's
// page end with the job, and the tenant's phone is there while that tenant lives in the home.
// Run on a cloned disposable database: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging).
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, role: "admin", kind: "staff",
  name: "Staff", email: "staff@example.test", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let lease: { id: string; property: string; unit: string | null; room: string | null; tenant: string; phone: string; user: string };
const brandEnv = process.env.BRAND_V2;
type Fixture = { ticket: string; job: string; token: string; contact: string };
const ON = { enabled: true, allowed_org_ids: [ORG_ID] }, OFF = { enabled: false, allowed_org_ids: [] };
let company: string;
const setPlatform = (key: string, value: unknown) => db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb)
  ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, JSON.stringify(value)]);

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  delete process.env.BRAND_V2;
  await db.query(`UPDATE public.organizations SET plan_tier='beta',feature_flags=feature_flags||$2::jsonb WHERE id=$1`,
    [ORG_ID, JSON.stringify({ vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true })]);
  for (const key of ["vendor_job_v3", "vendor_link"]) await setPlatform(key, ON);
  company = (await db.query("SELECT name FROM public.organizations WHERE id=$1", [ORG_ID])).rows[0].name;
  const row = (await db.query(`SELECT l.id,l.property_id,l.unit_id,l.target_room_id,c.id contact,c.phone_e164,c.user_id
    FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id AND c.is_tenant AND c.archived_at IS NULL AND c.phone_e164 IS NOT NULL
      AND c.user_id IS NOT NULL
    WHERE l.org_id=$1 AND l.status='active' ORDER BY l.id LIMIT 1`, [ORG_ID])).rows[0];
  assert.ok(row, "a seeded running lease whose tenant has an account and a phone");
  lease = { id: row.id, property: row.property_id, unit: row.unit_id, room: row.target_room_id, tenant: row.contact, phone: row.phone_e164, user: row.user_id };
  await db.query(`INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,
    [admin.sessionId, USERS.admin, createHash("sha256").update(randomUUID()).digest("hex")]);
});
test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

const vendorContact = async () => (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
  VALUES($1,true,$2,'+886900000097','plumbing') RETURNING id::text`, [ORG_ID, `Photo vendor ${randomUUID().slice(0, 8)}`])).rows[0].id as string;
/** An accepted job on a new repair of the seeded lease, reported by its tenant. */
async function fixture(decision: "accepted" | "declined" | null = "accepted"): Promise<Fixture> {
  const ticket = randomUUID(), job = randomUUID(), link = newVendorToken(), token = link, contact = await vendorContact();
  assert.equal((await db.query(`INSERT INTO public.maintenance_tickets
    (id,org_id,ticket_number,property_id,unit_id,room_id,lease_id,reported_by_contact_id,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),
      $3,$4,$5,$6,$7,category,priority,'assigned','浴室天花板滴水',cost_bearer,owner_approval,$8
    FROM public.maintenance_tickets WHERE org_id=$2 ORDER BY id LIMIT 1`,
  [ticket, ORG_ID, lease.property, lease.unit, lease.room, lease.id, lease.tenant, contact])).rowCount, 1);
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'Photo vendor','+886900000097','平日白天',$4,clock_timestamp()+interval '1 day',NULL,
     'case_collaboration',clock_timestamp(),NULL,'浴室天花板滴水',$5)`, [job, ORG_ID, ticket, hashVendorToken(token), contact]);
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  const f = { ticket, job, token, contact };
  if (decision) await decide(f, decision);
  return f;
}
const decide = (f: Fixture, decision: "accepted" | "declined") => db.query(`INSERT INTO app.b105_vendor_job_decisions(vendor_job_id,org_id,ticket_id,decision,request_id)
  VALUES($1,$2,$3,$4,$5)`, [f.job, ORG_ID, f.ticket, decision, randomUUID()]);
async function photo(f: Fixture, phase: "before" | "after" | null, own = true) {
  const file = randomUUID(), path = `org/${ORG_ID}/tickets/${f.ticket}/${file}.jpg`;
  await db.query(`INSERT INTO public.files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes)
    VALUES($1,$2,'ticket-photos-private',$3,$4,'image/jpeg',100)`, [file, ORG_ID, path, `${phase ?? "report"}-${file.slice(0, 6)}.jpg`]);
  const id = (await db.query(`INSERT INTO public.ticket_attachments(org_id,ticket_id,file_id,is_internal,vendor_job_id,phase)
    VALUES($1,$2,$3,false,$4,$5) RETURNING id::text`, [ORG_ID, f.ticket, file, own ? f.job : null, phase])).rows[0].id as string;
  return { id, file, path };
}
const share = (f: Fixture, attachment: string) => db.query("INSERT INTO public.repair_vendor_job_shared_photos(org_id,job_id,attachment_id,approved_by) VALUES($1,$2,$3,$4)", [ORG_ID, f.job, attachment, USERS.admin]);
/** Every photo row and file row one signed-in person can read on this repair. */
const readable = (user: string, f: Fixture) => tx(user, async client => {
  await asApiRole(client as unknown as Client, "authenticated");
  const rows = (await client.query("SELECT id::text,file_id::text FROM public.ticket_attachments WHERE ticket_id=$1 ORDER BY id", [f.ticket])).rows as { id: string; file_id: string }[];
  const files = (await client.query("SELECT id::text FROM public.files WHERE storage_path LIKE $1 ORDER BY id", [`org/${ORG_ID}/tickets/${f.ticket}/%`])).rows as { id: string }[];
  return { photos: rows.map(row => row.id).sort(), files: files.map(row => row.id).sort() };
});
const caseOf = async (f: Fixture) => {
  const loaded = await loadVendorCase(f.token);
  assert.ok(loaded && loaded.state === "ready");
  return loaded.value;
};
const removable = async (f: Fixture) => (await caseOf(f)).photos.filter(p => p.removable).map(p => p.id).sort();
const exists = async (id: string) => (await db.query("SELECT 1 FROM public.ticket_attachments WHERE id=$1", [id])).rowCount === 1;
const record = async (id: string) => (await db.query("SELECT removed_by,storage_path,removed_at IS NOT NULL AS dated FROM app.b097_removed_photos WHERE attachment_id=$1", [id])).rows[0];
const notFound = (error: unknown) => error instanceof FlowError && error.key === "errors.notFound";
const kept = async () => true;

test("a photo of the finished work is read by the vendor alone until the report is sent; one from before the work by everybody at once", async () => {
  const f = await fixture();
  const reported = await photo(f, null, false), before = await photo(f, "before"), after = await photo(f, "after");
  const open = [reported.id, before.id].sort(), openFiles = [reported.file, before.file].sort();
  for (const [who, user] of [["the tenant", lease.user], ["staff", USERS.admin]] as const) {
    assert.deepEqual(await readable(user, f), { photos: open, files: openFiles }, who);
  }
  assert.deepEqual((await ticketDetail(admin, f.ticket))!.photos.map(p => p.id).sort(), open, "the repair's page for staff");
  assert.deepEqual((await caseOf(f)).photos.map(p => [p.id, p.removable === true]).sort(), [[after.id, true], [before.id, false]].sort(), "the vendor's page");
  assert.deepEqual((await loadVendorDone(f.token))!.afterPhotos.map(p => p.id), [after.id]);
  const second = await photo(f, "after");
  assert.equal((await completeVendorCase(f.token, { requestId: randomUUID(), note: null })).status, "recorded");
  const all = [...open, after.id, second.id].sort();
  assert.deepEqual((await readable(lease.user, f)).photos, all, "the report makes them visible together");
  assert.deepEqual((await readable(USERS.admin, f)).photos, all);
  assert.deepEqual((await ticketDetail(admin, f.ticket))!.photos.map(p => p.id).sort(), all);
  // Taken up again: the first report's photos stay, only new ones are the vendor's to remove.
  assert.equal((await staffReopenRepair(admin, { ticketId: f.ticket, requestId: randomUUID(), reason: "還在滴水" })).status, "reopened");
  const again = await fixtureJobAfterReopen(f);
  const fresh = await photo(again, "after");
  assert.deepEqual(await removable(again), [fresh.id]);
  assert.deepEqual((await readable(lease.user, f)).photos, all, "the new one waits for the next report");
  await assert.rejects(removeVendorPhoto(again.token, reported.id, kept), notFound);
});
/** After 「重開」 the same job goes on when it is still accepted; otherwise the vendor accepts again. */
async function fixtureJobAfterReopen(f: Fixture): Promise<Fixture> {
  if ((await caseOf(f)).decision !== "accepted") await decide(f, "accepted");
  return f;
}

test("「移除」 deletes the picture and keeps that a photo was removed, and when; sent again it is the same answer", async () => {
  const f = await fixture();
  const before = await photo(f, "before"), after = await photo(f, "after"), other = await photo(f, "after");
  const asked: string[] = [];
  assert.equal(await removeVendorPhoto(f.token, after.id, async path => { asked.push(path); return true; }), "removed");
  assert.deepEqual(asked, [after.path]);
  assert.equal(await exists(after.id), false);
  assert.equal((await db.query("SELECT 1 FROM public.files WHERE id=$1", [after.file])).rowCount, 0);
  assert.deepEqual(await record(after.id), { removed_by: "vendor", storage_path: null, dated: true }, "the record forgets where the picture was");
  assert.deepEqual((await db.query(`SELECT actor_role,event_type,new_row FROM public.audit_log WHERE org_id=$1 AND row_id=$2 AND event_type='repair_photo_removed'`,
    [ORG_ID, f.ticket])).rows, [{ actor_role: "vendor", event_type: "repair_photo_removed", new_row: { vendorJobId: f.job } }]);
  assert.equal(await removeVendorPhoto(f.token, after.id, async path => { asked.push(path); return true; }), "removed", "a repeat");
  assert.equal(asked.length, 1, "nothing left to delete");
  // The picture could not be deleted: it is off the repair all the same, and the daily run tries again.
  assert.equal(await removeVendorPhoto(f.token, other.id, async () => false), "removed");
  assert.equal(await exists(other.id), false);
  assert.equal((await record(other.id)).storage_path, other.path);
  const later: string[] = [];
  assert.ok(await sweepVendorPhotos(async path => { later.push(path); return true; }) >= 1);
  assert.ok(later.includes(other.path));
  assert.equal((await record(other.id)).storage_path, null);
  // A photo from before the work was visible from the start and stays.
  assert.equal(await removeVendorPhoto(f.token, before.id, kept), "rejected_state");
  assert.equal(await exists(before.id), true);
  assert.deepEqual((await loadVendorDone(f.token))!.afterPhotos, [], "nothing to send any more");
  assert.equal((await completeVendorCase(f.token, { requestId: randomUUID(), note: null })).status, "rejected_no_photo");
});

test("only this vendor, only while the job is accepted and open, and never a photo that a report has sent", async () => {
  const f = await fixture(), g = await fixture(), waiting = await fixture(null);
  const mine = await photo(f, "after"), theirs = await photo(waiting, "after");
  await assert.rejects(removeVendorPhoto(g.token, mine.id, kept), notFound, "another vendor's link");
  await assert.rejects(removeVendorPhoto(newVendorToken(), mine.id, kept), notFound, "no job");
  await assert.rejects(removeVendorPhoto(waiting.token, theirs.id, kept), notFound, "not accepted yet");
  await assert.rejects(removeVendorPhoto(f.token, randomUUID(), kept), notFound, "no such photo");
  assert.equal((await completeVendorCase(f.token, { requestId: randomUUID(), note: null })).status, "recorded");
  await removeVendorPhoto(f.token, mine.id, kept).then(status => assert.equal(status, "rejected_state"), error => assert.ok(notFound(error)));
  assert.equal(await exists(mine.id), true, "a sent photo stays");
  assert.deepEqual(await removable(f), []);
});

/** 「移除」 as the server is asked directly, past the page. */
const askRemove = async (token: string, photoId: string) => (await (await import("../app/api/vendor-jobs/case-photos/remove/route").catch(absent)).POST(
  new Request("http://localhost/api/vendor-jobs/case-photos/remove", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ token, photoId }) }))).status;

test("asked directly, the server removes only this vendor's own unsent photo, and nothing for an old, stopped or expired link", async () => {
  const other = await fixture();
  const links: Record<string, (f: Fixture) => Promise<unknown>> = {
    stopped: f => db.query("UPDATE public.repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1", [f.job]),
    expired: f => db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [f.job]),
    "old, a new one was sent": f => db.query("UPDATE public.repair_vendor_jobs SET token_hash=$2 WHERE id=$1", [f.job, hashVendorToken(newVendorToken())]),
    "the repair is with another vendor": async f => db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [f.ticket, await vendorContact()]),
    "the repair is closed": f => db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [f.ticket]),
  };
  for (const [label, end] of Object.entries(links)) {
    const f = await fixture(), mine = await photo(f, "after");
    await end(f);
    assert.equal(await askRemove(f.token, mine.id), 404, label);
    assert.equal(await exists(mine.id), true, label);
  }
  const f = await fixture(), mine = await photo(f, "after"), first = await photo(f, "before"), tenants = await photo(f, null, false);
  assert.equal(await askRemove(other.token, mine.id), 404, "another vendor");
  assert.equal(await askRemove(f.token, tenants.id), 404, "the tenant's photo");
  assert.equal(await askRemove(f.token, first.id), 409, "from before the work");
  for (const p of [mine, first, tenants]) assert.equal(await exists(p.id), true);
  // Its own unsent photo, on the database only: this test has no storage, so the picture itself waits for the daily run.
  assert.equal(await removeVendorPhoto(f.token, mine.id, kept), "removed");
});

const sentOnes = async (f: Fixture) => (await db.query(`SELECT a.id::text,s.sent_with FROM public.ticket_attachments a JOIN app.b097_sent_photos s ON s.attachment_id=a.id
  WHERE a.ticket_id=$1 ORDER BY a.id`, [f.ticket])).rows as { id: string; sent_with: string }[];
/** The photos there at the step are sent and stay; one added later waits again. */
async function sentWith(f: Fixture, there: string[], how: string) {
  assert.deepEqual(await sentOnes(f), [...there].sort().map(id => ({ id, sent_with: how })), "exactly those that were there");
  for (const user of [lease.user, USERS.admin]) assert.deepEqual((await readable(user, f)).photos, [...there].sort());
  for (const id of there) {
    assert.equal(await askRemove(f.token, id), 409, "a sent photo can't be removed, also not by asking the server directly");
    assert.equal(await exists(id), true);
  }
  assert.equal((await loadVendorJob(f.token))!.unsentPhotos, undefined);
  const later = await photo(f, "after");
  for (const user of [lease.user, USERS.admin]) assert.deepEqual((await readable(user, f)).photos, [...there].sort(), "one added later is unsent again");
  assert.deepEqual(await removable(f), [later.id]);
  assert.equal((await loadVendorJob(f.token))!.unsentPhotos, 1);
}

test("the reported cost sends the photos that are there, with the step and only with it", async () => {
  const f = await fixture(), there = [(await photo(f, "after")).id, (await photo(f, "after")).id];
  assert.equal((await loadVendorJob(f.token))!.unsentPhotos, 2);
  const waiting = async (label: string) => {
    assert.deepEqual(await sentOnes(f), [], label);
    for (const user of [lease.user, USERS.admin]) assert.deepEqual((await readable(user, f)).photos, [], label);
    assert.equal((await db.query("SELECT reported_at FROM public.repair_vendor_jobs WHERE id=$1", [f.job])).rows[0].reported_at, null, label);
  };
  await assert.rejects(submitVendorReport(f.token, { done: false, cost: "100" }));
  await waiting("a cost while the work goes on is not taken, and sends nothing");
  // The step fails after the job's own row was written: everything of it is undone.
  await db.query("CREATE FUNCTION app.photos_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture stop'; END $$");
  await db.query("CREATE TRIGGER photos_test_fail BEFORE UPDATE ON public.maintenance_tickets FOR EACH ROW EXECUTE FUNCTION app.photos_test_fail()");
  try { await assert.rejects(submitVendorReport(f.token, { done: true, cost: "100" })); }
  finally {
    await db.query("DROP TRIGGER photos_test_fail ON public.maintenance_tickets");
    await db.query("DROP FUNCTION app.photos_test_fail()");
  }
  await waiting("the step failed");
  await submitVendorReport(f.token, { done: true, cost: "100" });
  await sentWith(f, there, "cost");
});

test("the completion of an approved estimate sends the photos that are there, with the step and only with it", async () => {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"repair_approvals\":true}' WHERE id=$1", [ORG_ID]);
  await setPlatform("repair_approvals", ON);
  try {
    const f = await fixture();
    const money = (await db.query(`SELECT btrim(p.currency::text) currency,r.minor_unit FROM public.properties p JOIN public.organizations o ON o.id=p.org_id
      JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency WHERE p.id=$1`, [lease.property])).rows[0];
    const owner = (await db.query(`SELECT po.id,po.repair_approval_threshold_minor::text threshold FROM public.property_owners po WHERE po.org_id=$1 AND po.property_id=$2`, [ORG_ID, lease.property])).rows;
    await db.query("UPDATE public.property_owners SET repair_approval_threshold_minor=500000 WHERE org_id=$1 AND property_id=$2", [ORG_ID, lease.property]);
    const estimate = await svcRow(`SELECT app.b013_submit_estimate($1::uuid,$1::uuid,'live',$2::uuid,$3::uuid,$4::uuid,NULL,100::bigint,$5::text,$6::smallint,'Repair pipe','[]'::jsonb,$7::bytea) r`,
      [ORG_ID, admin.sessionId, randomUUID(), f.ticket, money.currency, money.minor_unit, createHash("sha256").update(f.ticket).digest()]);
    assert.equal(estimate.status, "recorded");
    const there = [(await photo(f, "after")).id, (await photo(f, "after")).id], versionId = String(estimate.version_id);
    const complete = (version: string) => submitVendorCompletion(f.token, { requestId: randomUUID(), versionId: version, reason: null });
    await complete(randomUUID()).then(r => assert.notEqual(r.status, "recorded"), () => {});
    assert.deepEqual(await sentOnes(f), [], "the step was refused");
    await db.query("CREATE FUNCTION app.photos_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture stop'; END $$");
    await db.query("CREATE TRIGGER photos_test_fail BEFORE INSERT ON app.b013_repair_commands FOR EACH ROW EXECUTE FUNCTION app.photos_test_fail()");
    try { await assert.rejects(complete(versionId)); }
    finally {
      await db.query("DROP TRIGGER photos_test_fail ON app.b013_repair_commands");
      await db.query("DROP FUNCTION app.photos_test_fail()");
    }
    assert.deepEqual(await sentOnes(f), [], "the step failed");
    assert.deepEqual((await readable(USERS.admin, f)).photos, []);
    assert.equal((await complete(versionId)).status, "recorded");
    await sentWith(f, there, "completion");
    // The cost of a completed estimate can still follow: photos can be added until then, and the ones that wait go with it.
    const waiting = await sentOnes(f), more = (await loadVendorJob(f.token))!;
    assert.deepEqual([more.reported, more.unsentPhotos, more.photosOver], [false, 1, undefined]);
    await setPlatform("vendor_job_v3", OFF);
    try {
      assert.equal((await loadVendorJob(f.token))!.photosOver, undefined, "also on the earlier page");
      await submitVendorReport(f.token, { done: true, cost: "100" });
      const all = await sentOnes(f);
      assert.equal(all.length, waiting.length + 1);
      assert.equal(all.filter(p => p.sent_with === "cost").length, 1, "the later photo is sent with the later cost");
      for (const user of [lease.user, USERS.admin]) assert.deepEqual((await readable(user, f)).photos, all.map(p => p.id));
      assert.equal((await loadVendorJob(f.token))!.photosOver, company, "and now no step is left");
    } finally { await setPlatform("vendor_job_v3", ON); }
    for (const row of owner) await db.query("UPDATE public.property_owners SET repair_approval_threshold_minor=$2 WHERE id=$1", [row.id, row.threshold]);
  } finally { await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"repair_approvals\":false}' WHERE id=$1", [ORG_ID]); }
});
const svcRow = (sql: string, params: unknown[]) => svc(USERS.admin, async client => (await client.query<{ r: Record<string, unknown> }>(sql, params)).rows[0].r);

test("photos that are there when the rule begins stay visible and are kept, unless their job is open and has sent nothing yet", async () => {
  const sql = readFileSync("supabase/migrations/20261231235700_vendor_page_photos.sql", "utf8");
  const start = sql.indexOf("INSERT INTO app.b097_sent_photos(attachment_id,sent_with)\n SELECT a.id,'earlier'"), fill = sql.slice(start, sql.indexOf(";", start) + 1);
  assert.ok(start > 0);
  const going = await fixture(), waits = await photo(going, "after");
  const closed = await fixture(), ended = await photo(closed, "after");
  await db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [closed.ticket]);
  const costed = await fixture(), early = await photo(costed, "after");
  await db.query("ALTER TABLE public.repair_vendor_jobs DISABLE TRIGGER b097_cost_sends_photos");
  try { await db.query("UPDATE public.repair_vendor_jobs SET reported_at=clock_timestamp(),reported_cost_minor=100 WHERE id=$1", [costed.job]); }
  finally { await db.query("ALTER TABLE public.repair_vendor_jobs ENABLE TRIGGER b097_cost_sends_photos"); }
  const late = await photo(costed, "after");
  const reopened = await fixture(), first = await photo(reopened, "after");
  assert.equal((await completeVendorCase(reopened.token, { requestId: randomUUID(), note: null })).status, "recorded");
  assert.equal((await staffReopenRepair(admin, { ticketId: reopened.ticket, requestId: randomUUID(), reason: "還在滴水" })).status, "reopened");
  const second = await photo(reopened, "after");
  await db.query("BEGIN");
  try {
    await db.query(fill);
    const shown = async (p: { id: string }) => (await db.query("SELECT app.b097_photo_shown(a.id,a.vendor_job_id,a.phase) s FROM public.ticket_attachments a WHERE a.id=$1", [p.id])).rows[0].s;
    assert.deepEqual([await shown(ended), await shown(early), await shown(late), await shown(first), await shown(second)], [true, true, true, true, true],
      "also one added after the cost or the report that was sent already");
    assert.equal(await shown(waits), false);
    assert.equal((await db.query("SELECT app.b097_vendor_remove_photo($1,false,$2) r", [hashVendorToken(costed.token), late.id])).rows[0].r.status, "rejected_state", "it can't be removed");
    // The job ends: the one added after the cost is still there for staff, the one that never belonged to a step goes.
    await db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=ANY($1::uuid[])", [[costed.ticket, going.ticket, reopened.ticket]]);
    await db.query("SELECT * FROM app.b097_sweep_photos(200)");
    const left = (await db.query("SELECT id::text FROM public.ticket_attachments WHERE id=ANY($1::uuid[])", [[early, late, first, second, ended, waits].map(p => p.id)])).rows.map(r => r.id).sort();
    assert.deepEqual(left, [early, late, first, second, ended].map(p => p.id).sort());
    await db.query("SELECT set_config('request.jwt.claims',$1,true),set_config('request.jwt.claim.sub',$2,true)", [JSON.stringify({ sub: USERS.admin, role: "authenticated" }), USERS.admin]);
    await asApiRole(db, "authenticated");
    assert.deepEqual((await db.query("SELECT id::text FROM public.ticket_attachments WHERE ticket_id=$1 ORDER BY id", [costed.ticket])).rows.map(r => r.id), [early.id, late.id].sort(), "staff see it");
  } finally { await db.query("ROLLBACK"); }
});

test("photos no report has sent go once the job has ended; those of a job the vendor can come back to stay", async () => {
  const ended: Record<string, (f: Fixture) => Promise<unknown>> = {
    "closed by staff": f => db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [f.ticket]),
    cancelled: f => db.query("UPDATE public.maintenance_tickets SET status='cancelled' WHERE id=$1", [f.ticket]),
    "given to another vendor": async f => db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [f.ticket, await vendorContact()]),
    "link stopped": f => db.query("UPDATE public.repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1", [f.job]),
    "link expired": f => db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [f.job]),
  };
  const cases: { label: string; f: Fixture; after: Awaited<ReturnType<typeof photo>>; before: Awaited<ReturnType<typeof photo>> }[] = [];
  for (const [label, end] of Object.entries(ended)) {
    const f = await fixture();
    cases.push({ label, f, after: await photo(f, "after"), before: await photo(f, "before") });
    await end(f);
  }
  const declined = await fixture(null);
  cases.push({ label: "declined", f: declined, after: await photo(declined, "after"), before: await photo(declined, "before") });
  await decide(declined, "declined");
  const running = await fixture(), going = await photo(running, "after");
  const sent = await fixture(), done = await photo(sent, "after");
  assert.equal((await completeVendorCase(sent.token, { requestId: randomUUID(), note: null })).status, "recorded");
  // Sent with the cost: they stay, also when the repair is closed.
  const costed = await fixture(), withCost = await photo(costed, "after");
  await submitVendorReport(costed.token, { done: true, cost: "100" });
  // Added after it and never sent: it goes, the sent one of the same job stays.
  cases.push({ label: "never sent, beside a sent one", f: costed, after: await photo(costed, "after"), before: await photo(costed, "before") });
  await db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [costed.ticket]);
  // Photos of jobs that had ended before this rule stay as they were.
  const old = await fixture(), stays = await photo(old, "after");
  await db.query("INSERT INTO app.b097_sent_photos(attachment_id,sent_with) VALUES($1,'earlier')", [stays.id]);
  await db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [old.ticket]);
  assert.ok((await readable(lease.user, old)).photos.includes(stays.id));
  const deleted: string[] = [];
  const remove = async (path: string) => { deleted.push(path); return true; };
  await sweepVendorPhotos(remove);
  for (const { label, after, before } of cases) {
    assert.equal(await exists(after.id), false, label);
    assert.ok(deleted.includes(after.path), `${label}: the picture`);
    assert.deepEqual(await record(after.id), { removed_by: "job_ended", storage_path: null, dated: true }, label);
    assert.equal(await exists(before.id), true, `${label}: from before the work`);
  }
  for (const id of [going.id, done.id, withCost.id, stays.id]) assert.equal(await exists(id), true);
  // The company's switch off for a while ends nothing.
  await setPlatform("vendor_job_v3", { enabled: false, allowed_org_ids: [] });
  try { await sweepVendorPhotos(remove); assert.equal(await exists(going.id), true, "switched off"); } finally { await setPlatform("vendor_job_v3", ON); }
  const count = deleted.length;
  await sweepVendorPhotos(remove);
  assert.equal(deleted.length, count, "a second run has nothing to do");
});

/** A storage of its own for the uploads: what is in it, and what was asked of it. */
async function withStorage(work: (s: { objects: Set<string>; asked: string[]; inspected: (() => Promise<unknown>) | null; failDelete: boolean }) => Promise<void>) {
  const origin = "http://storage.test", s = { objects: new Set<string>(), asked: [] as string[], inspected: null as (() => Promise<unknown>) | null, failDelete: false };
  const env = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"].map(key => [key, process.env[key]] as const), fetchBefore = globalThis.fetch;
  process.env.SUPABASE_URL = origin; process.env.SUPABASE_SERVICE_ROLE_KEY = "photos-local-fixture-only";
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    assert.ok(url.startsWith(`${origin}/storage/v1/`), "only the storage of this test");
    s.asked.push(`${init?.method} ${url.slice(origin.length)}`);
    if (url.includes("/object/upload/sign/")) return Response.json({ url: "/object/upload/fixture", token: "fixture" });
    if (init?.method === "DELETE") { if (s.failDelete) return new Response(null, { status: 500 }); s.objects.delete(url.slice(url.indexOf("org/"))); return new Response(null, { status: 200 }); }
    if (url.includes("/object/info/")) { const then = s.inspected; s.inspected = null; await then?.(); return Response.json({ size: 4, contentType: "image/jpeg" }); }
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), { headers: { "content-type": "image/jpeg", "content-length": "4" } });
  };
  try { await work(s); } finally {
    globalThis.fetch = fetchBefore;
    for (const [key, value] of env) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
const post = async (route: "photos/sign" | "photos/confirm" | "case-photos/confirm", body: unknown) => {
  const handler = route === "photos/sign" ? await import("../app/api/vendor-jobs/photos/sign/route")
    : route === "photos/confirm" ? await import("../app/api/vendor-jobs/photos/confirm/route") : await import("../app/api/vendor-jobs/case-photos/confirm/route");
  const response = await handler.POST(new Request(`http://localhost/api/vendor-jobs/${route}`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() as { ok: boolean; error?: string; company?: string; id?: string } };
};
/** A picture that is in the storage, as a page that was opened earlier confirms it. */
function arrived(f: Fixture, objects: Set<string>, phase?: "before" | "after") {
  const file = randomUUID(), path = ticketPhotoPath(ORG_ID, f.ticket, file, "image/jpeg");
  objects.add(path);
  return { file, path, body: { token: f.token, path, fileName: "a.jpg", mime: "image/jpeg", size: 4, uploadToken: issueVendorUploadGrant(hashVendorToken(f.token), f.ticket, path), ...(phase ? { phase } : {}) } };
}
const saved = async (file: string) => (await db.query("SELECT a.id::text FROM public.files f LEFT JOIN public.ticket_attachments a ON a.file_id=f.id WHERE f.id=$1", [file])).rowCount;
const OVER = "errors.vendorPhotosOver";

test("once no step is left that would send a photo, the server refuses more and keeps nothing of them: the earlier page", () => withStorage(async s => {
  await setPlatform("vendor_job_v3", OFF);
  try {
    const f = await fixture(null), signing = { token: f.token, fileName: "a.jpg", mime: "image/jpeg", size: 4 };
    assert.equal((await loadVendorJob(f.token))!.photosOver, undefined);
    assert.equal((await post("photos/sign", signing)).status, 200);
    const one = arrived(f, s.objects);
    assert.equal((await post("photos/confirm", one.body)).status, 200, "before the cost it is saved");
    await submitVendorReport(f.token, { done: true, cost: "100" });
    assert.equal((await loadVendorJob(f.token))!.photosOver, company);
    s.asked.length = 0;
    assert.deepEqual(await post("photos/sign", signing), { status: 400, body: { ok: false, error: OVER, company } });
    assert.deepEqual(s.asked, [], "nothing is asked of the storage");
    // Signed before the cost, sent after it.
    const late = arrived(f, s.objects);
    assert.deepEqual(await post("photos/confirm", late.body), { status: 400, body: { ok: false, error: OVER, company } });
    assert.deepEqual([await saved(late.file), s.objects.has(late.path)], [0, false]);
    // The one that was saved is answered as before, and stays.
    assert.equal((await post("photos/confirm", one.body)).status, 200);
    assert.deepEqual([await saved(one.file), s.objects.has(one.path)], [1, true]);
    // The storage doesn't answer: the daily run deletes the picture.
    const stuck = arrived(f, s.objects); s.failDelete = true;
    assert.equal((await post("photos/confirm", stuck.body)).body.error, OVER);
    assert.equal(s.objects.has(stuck.path), true);
    s.failDelete = false; await sweepVendorPhotos();
    assert.equal(s.objects.has(stuck.path), false);
    // The cost is reported while the picture is being looked at.
    const g = await fixture(null), racing = arrived(g, s.objects);
    s.inspected = () => submitVendorReport(g.token, { done: true, cost: "100" });
    assert.equal((await post("photos/confirm", racing.body)).body.error, OVER);
    assert.deepEqual([await saved(racing.file), s.objects.has(racing.path)], [0, false]);
    // Another link never learns of it, and a stopped one gets the usual answer.
    const other = await fixture(null), stolen = arrived(f, s.objects);
    assert.deepEqual(await post("photos/confirm", { ...stolen.body, token: other.token }), { status: 404, body: { ok: false, error: "errors.forbidden" } });
    assert.equal(s.objects.has(stolen.path), true, "not this link's to delete");
    await db.query("UPDATE public.repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1", [f.job]);
    assert.equal((await post("photos/confirm", arrived(f, s.objects).body)).body.error, "errors.notFound");
  } finally { await setPlatform("vendor_job_v3", ON); }
}));

test("the same on a case page that was opened before the report, for both kinds of photo; after 「重開」 photos can be added again", () => withStorage(async s => {
  const f = await fixture();
  await photo(f, "after");
  const refused: ReturnType<typeof arrived>[] = [];
  assert.equal((await completeVendorCase(f.token, { requestId: randomUUID(), note: null })).status, "recorded");
  for (const phase of ["before", "after"] as const) {
    const late = arrived(f, s.objects, phase); refused.push(late);
    assert.equal((await post("photos/sign", { token: f.token, fileName: "a.jpg", mime: "image/jpeg", size: 4 })).body.error, OVER);
    assert.deepEqual(await post("case-photos/confirm", late.body), { status: 400, body: { ok: false, error: OVER } }, phase);
    assert.deepEqual([await saved(late.file), s.objects.has(late.path)], [0, false], phase);
  }
  assert.equal((await staffReopenRepair(admin, { ticketId: f.ticket, requestId: randomUUID(), reason: "還在滴水" })).status, "reopened");
  const again = await fixtureJobAfterReopen(f);
  for (const phase of ["before", "after"] as const) {
    assert.equal((await post("photos/sign", { token: f.token, fileName: "a.jpg", mime: "image/jpeg", size: 4 })).status, 200);
    const fresh = arrived(again, s.objects, phase);
    assert.equal((await post("case-photos/confirm", fresh.body)).status, 200, phase);
    assert.equal(await saved(fresh.file), 1);
  }
  for (const late of refused) assert.equal((await post("case-photos/confirm", late.body)).status, 404, "a refused upload is never attached later");
  // The cost was reported, but 「送出完工」 is still there and sends them: photos can be added.
  const costed = await fixture();
  await submitVendorReport(costed.token, { done: true, cost: "100" });
  assert.equal((await loadVendorJob(costed.token))!.photosOver, undefined);
  const more = arrived(costed, s.objects, "after");
  assert.equal((await post("case-photos/confirm", more.body)).status, 200);
  assert.equal((await completeVendorCase(costed.token, { requestId: randomUUID(), note: null })).status, "recorded");
  assert.equal((await readable(USERS.admin, costed)).files.includes(more.file), true, "sent with the report");
  // Closed by staff without any report: nothing was reported, so the usual answer.
  const closed = await fixture();
  await db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [closed.ticket]);
  assert.equal((await post("case-photos/confirm", arrived(closed, s.objects, "after").body)).status, 404);
}));

test("an upload at the moment of the last step is sent with it or refused, never saved and left behind", () => withStorage(async s => {
  const blocked = async () => { for (let i = 0; i < 200; i++) {
    await db.query("SELECT pg_stat_clear_snapshot()");
    if ((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount) return;
    await new Promise(resolve => setTimeout(resolve, 25)); } assert.fail("nothing waited"); };
  const attach = (f: Fixture, a: ReturnType<typeof arrived>) => ["SELECT app.b105_vendor_attach_photo($1,false,$2,$3,'a.jpg','image/jpeg',4,'after') r", [hashVendorToken(f.token), a.file, a.path]] as [string, unknown[]];
  // The step is first: the upload waits for it and is refused.
  const f = await fixture(); await photo(f, "after");
  const late = arrived(f, s.objects, "after");
  await db.query("BEGIN");
  assert.equal((await db.query("SELECT app.b097_vendor_complete($1,false,$2,NULL) r", [hashVendorToken(f.token), randomUUID()])).rows[0].r.status, "recorded");
  const waits = post("case-photos/confirm", late.body);
  try { await blocked(); } finally { await db.query("COMMIT"); }
  assert.equal((await waits).body.error, OVER);
  assert.deepEqual([await saved(late.file), s.objects.has(late.path)], [0, false]);
  // The report is sent while the picture is being looked at.
  const g = await fixture(); await photo(g, "after");
  const during = arrived(g, s.objects, "after");
  s.inspected = () => completeVendorCase(g.token, { requestId: randomUUID(), note: null });
  assert.equal((await post("case-photos/confirm", during.body)).body.error, OVER);
  assert.deepEqual([await saved(during.file), s.objects.has(during.path)], [0, false]);
  // The upload is first: the step waits for it and sends it.
  const h = await fixture(), early = arrived(h, s.objects, "after");
  await db.query("BEGIN");
  assert.equal((await db.query(...attach(h, early))).rows[0].r.status, "recorded");
  const step = completeVendorCase(h.token, { requestId: randomUUID(), note: null });
  try { await blocked(); } finally { await db.query("COMMIT"); }
  assert.equal((await step).status, "recorded");
  assert.ok((await readable(USERS.admin, h)).files.includes(early.file));
}));
test("between the migration and the new app the earlier app's photos follow the same rule", async () => {
  const save = (f: Fixture, file: string) => db.query("SELECT app.b105_vendor_attach_photo($1,false,$2,$3,'a.jpg','image/jpeg',4,'after') r", [hashVendorToken(f.token), file, ticketPhotoPath(ORG_ID, f.ticket, file, "image/jpeg")]);
  // On an open job that has sent nothing: the vendor's alone until the next step, which sends it.
  const open = await fixture(), one = randomUUID();
  assert.equal((await save(open, one)).rows[0].r.status, "recorded");
  assert.deepEqual((await readable(USERS.admin, open)).files, []);
  await db.query("UPDATE public.repair_vendor_jobs SET reported_at=clock_timestamp(),reported_cost_minor=100 WHERE id=$1", [open.job]);
  assert.deepEqual((await readable(USERS.admin, open)).files, [one]);
  // On a job that is over the database refuses it, and notes the picture for the daily run.
  await completeVendorCase(open.token, { requestId: randomUUID(), note: null });
  const two = randomUUID();
  assert.deepEqual((await save(open, two)).rows[0].r, { status: "rejected_reported", company });
  assert.equal(await saved(two), 0);
  assert.equal((await record(two)).removed_by, "refused");
  // The 2.0 page writes its photos without a kind: visible at once as before, also after the cost, and kept when the job ends.
  const plain = await photo(open, null);
  assert.ok((await readable(USERS.admin, open)).photos.includes(plain.id));
  await sweepVendorPhotos(kept);
  assert.equal(await exists(plain.id), true);
});

test("photos on the vendor's page, their own and the ticked ones, end with a decline and with closing", async () => {
  for (const end of ["declined", "closed"] as const) {
    const f = await fixture(end === "declined" ? null : "accepted");
    const ticked = await photo(f, null, false), hidden = await photo(f, null, false), own = await photo(f, "before");
    await share(f, ticked.id);
    const page = await loadVendorJob(f.token);
    assert.deepEqual([page!.issuePhotos.map(p => p.id), page!.donePhotos.map(p => p.id)], [[ticked.id], [own.id]], "while the job is theirs");
    assert.ok(!JSON.stringify(page).includes(hidden.id));
    if (end === "declined") await decide(f, "declined");
    else await db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [f.ticket]);
    const after = await loadVendorJob(f.token);
    assert.deepEqual([after?.issuePhotos ?? [], after?.donePhotos ?? []], [[], []], end);
    for (const id of [ticked.id, own.id, hidden.id]) assert.equal(await streamVendorPhoto(f.token, id), null, `${end}: the picture itself`);
    assert.ok((await caseOf(f)).photos.every(p => !p.viewable && !p.removable), end);
    assert.deepEqual((await readable(USERS.admin, f)).photos, [ticked.id, hidden.id, own.id].sort(), "staff keep them");
  }
});

/** The vendor's job page as the server sends it, outside Next, with the cookies it reads. */
async function jobPage(token: string): Promise<string> {
  const React = await import("react");
  (globalThis as Record<string, unknown>).React ??= React;
  const [{ default: Page }, { workAsyncStorage }, { workUnitAsyncStorage }, { RequestCookies }, { RequestCookiesAdapter }, { AppRouterContext }, { renderToReadableStream }] = await Promise.all([
    import("../app/v/[token]/page"), import("next/dist/server/app-render/work-async-storage.external"), import("next/dist/server/app-render/work-unit-async-storage.external"),
    import("next/dist/server/web/spec-extension/cookies"), import("next/dist/server/web/spec-extension/adapters/request-cookies"),
    import("next/dist/shared/lib/app-router-context.shared-runtime"), import("react-dom/server.edge")]);
  const cookies = RequestCookiesAdapter.seal(new RequestCookies(new Headers({ cookie: "condola_locale=zh-TW" })));
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  return workAsyncStorage.run({ route: "/v/[token]" } as never, () => workUnitAsyncStorage.run({ type: "private-cache", cookies } as never, async () => {
    const element = await Page({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) });
    const stream = await renderToReadableStream(React.createElement(AppRouterContext.Provider, { value: router as never }, element));
    await stream.allReady;
    return new Response(stream).text();
  }));
}
/** The pictures the page asks for, and what the photo route itself answers for each of these photos. */
const pictures = async (f: Fixture) => [...(await jobPage(f.token)).matchAll(/<img src="\/api\/vendor-jobs\/[^/"]+\/photos\/([0-9a-f-]{36})"/g)].map(m => m[1]);
/** Only yes or no: the page's text has the vendor's link in it. */
const says = async (f: Fixture, what: RegExp) => what.test(await jobPage(f.token));
const answers = async (f: Fixture, ids: string[]) => {
  const { GET } = await import("../app/api/vendor-jobs/[token]/photos/[id]/route");
  return Promise.all(ids.map(async id => (await GET(new Request("http://localhost/photo"), { params: Promise.resolve({ token: f.token, id }) })).status));
};

test("MGT-184-AC2: the job page shows the photos staff ticked, in the approval that counts now, and the photo route refuses every other", () => withStorage(async () => {
  const f = await fixture(null), first = await photo(f, null, false), second = await photo(f, null, false), inside = await photo(f, null, false);
  await db.query("UPDATE public.ticket_attachments SET is_internal=true WHERE id=$1", [inside.id]);
  await db.query("UPDATE public.repair_vendor_jobs SET sharing_approved_at=NULL WHERE id=$1", [f.job]);
  const all = [first.id, second.id, inside.id];
  const approve = (ids: string[]) => approveVendorSharing(admin, f.ticket, f.job, { description: "浴室天花板滴水", attachmentIds: ids });

  // Before the approval nothing, also when a tick is already stored.
  await share(f, first.id);
  assert.deepEqual([await pictures(f), await answers(f, all)], [[], [404, 404, 404]], "before the approval");

  await approve([first.id]);
  assert.deepEqual([await pictures(f), await answers(f, all)], [[first.id], [200, 404, 404]], "one ticked, before the vendor answers");
  assert.ok(await says(f, /<h3[^>]*>工作照片<\/h3>/), "the part has its title");
  await decide(f, "accepted");
  assert.deepEqual(await pictures(f), [first.id], "accepted");
  // Their own photo of the work stays on 「現場照片」.
  const own = await photo(f, "before");
  assert.deepEqual([await pictures(f), await answers(f, [own.id])], [[first.id], [200]]);

  await approve([second.id]);
  assert.deepEqual([await pictures(f), await answers(f, all)], [[second.id], [404, 200, 404]], "a second approval: only the new choice");
  await approve([first.id, second.id]);
  assert.deepEqual([(await pictures(f)).sort(), await answers(f, all)], [[first.id, second.id].sort(), [200, 200, 404]]);

  // Never an internal photo: it can't be approved, and one that is made internal later is gone at once.
  await assert.rejects(approve([inside.id]), notFound);
  await db.query("UPDATE public.ticket_attachments SET is_internal=true WHERE id=$1", [first.id]);
  assert.deepEqual([await pictures(f), await answers(f, all)], [[second.id], [404, 200, 404]], "made internal after the approval");

  await approve([]);
  assert.deepEqual([await pictures(f), await answers(f, all)], [[], [404, 404, 404]], "none ticked");
  assert.equal(await says(f, /工作照片|vendor-case-shared/), false, "the part is left out");
  // The vendor's own photo can be ticked too; it stays where it is, on 「處理前 / 後照片」, and is not shown twice.
  await approve([own.id]);
  assert.deepEqual([await pictures(f), await says(f, /工作照片/), await answers(f, [own.id])], [[], false, [200]]);
}));

test("MGT-184-AC2: a stopped, expired or reassigned link and a job that has ended show no shared photo, and the route refuses it", () => withStorage(async () => {
  for (const [label, change] of Object.entries({
    stopped: (f: Fixture) => db.query("UPDATE public.repair_vendor_jobs SET active=false,revoked_at=now() WHERE id=$1", [f.job]),
    expired: (f: Fixture) => db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job]),
    reassigned: async (f: Fixture) => db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [f.ticket, await vendorContact()]),
    declined: (f: Fixture) => decide(f, "declined"),
    closed: (f: Fixture) => db.query("UPDATE public.maintenance_tickets SET status='closed' WHERE id=$1", [f.ticket]),
    cancelled: (f: Fixture) => db.query("UPDATE public.maintenance_tickets SET status='cancelled' WHERE id=$1", [f.ticket]),
  })) {
    const f = await fixture(label === "declined" ? null : "accepted"), ticked = await photo(f, null, false);
    await share(f, ticked.id);
    assert.deepEqual([await pictures(f), await answers(f, [ticked.id])], [[ticked.id], [200]], `${label}: before`);
    await change(f);
    assert.deepEqual([await pictures(f), await answers(f, [ticked.id])], [[], [404]], label);
  }
  // Another vendor's link never opens it.
  const mine = await fixture(), other = await fixture(), ticked = await photo(mine, null, false);
  await share(mine, ticked.id);
  assert.deepEqual([await answers(mine, [ticked.id]), await answers(other, [ticked.id])], [[200], [404]]);
}));

test("the tenant's phone is on the vendor's page while that tenant lives there, also in a new lease of the same home", async () => {
  const f = await fixture();
  const day = (offset: number) => `((clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.properties WHERE id='${lease.property}'))::date${offset < 0 ? offset : `+${offset}`})`;
  const saved = (await db.query("SELECT status::text,start_date::text,end_date::text,terminated_on::text,moved_out_on::text FROM public.leases WHERE id=$1", [lease.id])).rows[0];
  await db.query("ALTER TABLE public.leases DISABLE TRIGGER USER");
  try {
    await db.query(`UPDATE public.leases SET start_date=${day(-200)},end_date=${day(100)},terminated_on=NULL,moved_out_on=NULL WHERE id=$1`, [lease.id]);
    assert.deepEqual(await vendorTenantPhone(f.token), { phone: lease.phone });
    await db.query(`UPDATE public.leases SET moved_out_on=${day(0)} WHERE id=$1`, [lease.id]);
    assert.deepEqual(await vendorTenantPhone(f.token), { phone: lease.phone }, "the last day");
    await db.query(`UPDATE public.leases SET moved_out_on=${day(-1)} WHERE id=$1`, [lease.id]);
    assert.deepEqual(await vendorTenantPhone(f.token), { phone: null }, "the day after");
    await db.query(`UPDATE public.leases SET end_date=${day(-2)},moved_out_on=${day(-2)} WHERE id=$1`, [lease.id]);
    assert.deepEqual(await vendorTenantPhone(f.token), { phone: null }, "the lease is over");
    const next = randomUUID();
    const cols = (await db.query(`SELECT string_agg(quote_ident(column_name),',') c FROM information_schema.columns WHERE table_schema='public' AND table_name='leases'
      AND is_generated='NEVER' AND identity_generation IS NULL
      AND column_name NOT IN ('id','start_date','end_date','previous_lease_id','renewal_status','moved_out_on','terminated_on','status','created_at')`)).rows[0].c as string;
    await db.query(`INSERT INTO public.leases(id,start_date,end_date,previous_lease_id,renewal_status,status,${cols})
      SELECT $2,${day(-1)},${day(300)},id,'none','active',${cols} FROM public.leases WHERE id=$1`, [lease.id, next]);
    await db.query("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, next, lease.tenant]);
    assert.deepEqual(await vendorTenantPhone(f.token), { phone: lease.phone }, "a new lease of the same home");
    await db.query("DELETE FROM public.lease_parties WHERE lease_id=$1", [next]);
    await db.query("DELETE FROM public.leases WHERE id=$1", [next]);
  } finally {
    await db.query("UPDATE public.leases SET status=$2,start_date=$3,end_date=$4,terminated_on=$5,moved_out_on=$6 WHERE id=$1",
      [lease.id, saved.status, saved.start_date, saved.end_date, saved.terminated_on, saved.moved_out_on]);
    await db.query("ALTER TABLE public.leases ENABLE TRIGGER USER");
  }
});

test("privileges: two private tables without grants, the internal functions for nobody, the others for the service or for reading only", async () => {
  for (const table of ["b097_sent_photos", "b097_removed_photos"]) {
    const { rows } = await db.query(`SELECT c.relrowsecurity rls,(SELECT count(*)::int FROM information_schema.role_table_grants g WHERE g.table_schema='app' AND g.table_name=$1
      AND g.grantee IN ('anon','authenticated','service_role','PUBLIC')) grants FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relname=$1`, [table]);
    assert.deepEqual(rows, [{ rls: true, grants: 0 }], table);
  }
  const may: Record<string, string[]> = {
    "app.b097_photo_shown(uuid,uuid,text)": ["authenticated", "service_role"], "app.b097_file_shown(uuid)": ["authenticated"],
    "app.b097_photos_open(uuid)": ["service_role"], "app.b097_job_ended(uuid)": [], "app.b097_send_photos(uuid,text)": [], "app.b097_cost_sends_photos()": [], "app.b097_drop_photo(uuid,text)": [],
    "app.b097_vendor_remove_photo(text,boolean,uuid)": ["service_role"], "app.b097_sweep_photos(integer)": ["service_role"], "app.b097_photo_deleted(uuid)": ["service_role"],
    "app.b097_upload_over(text,boolean)": ["service_role"], "app.b097_refuse_upload(text,boolean,uuid,text)": ["service_role"],
  };
  for (const [fn, roles] of Object.entries(may)) for (const role of ["anon", "authenticated", "service_role"]) {
    assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok", [role, fn])).rows[0].ok, roles.includes(role), `${role} ${fn}`);
  }
});

test("the lock on the repair: 「移除」 and 「送出完工」 at the same moment leave either a sent photo or a removed one", async () => {
  const f = await fixture();
  await photo(f, "after");
  const one = await photo(f, "after");
  const [removed, completed] = await Promise.allSettled([removeVendorPhoto(f.token, one.id, kept), completeVendorCase(f.token, { requestId: randomUUID(), note: null })]);
  assert.equal(completed.status, "fulfilled");
  const sent = (await db.query("SELECT $2::uuid=ANY(after_photo_ids) named FROM app.b097_completions WHERE vendor_job_id=$1", [f.job, one.id])).rows[0].named as boolean;
  assert.equal(await exists(one.id), sent, `${removed.status}: what the report names is there, what was removed isn't named`);
});
