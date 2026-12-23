import "next/dist/server/node-environment-baseline";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { tx } from "./db";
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
import { loadVendorJob, streamVendorPhoto } from "./vendor-repair";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

type Photos = typeof import("./b097-vendor-photos");
// Loaded where it is used, so that every test here also runs (and fails for its own reason) on code without it.
const removeVendorPhoto = async (...args: Parameters<Photos["removeVendorPhoto"]>) => (await import("./b097-vendor-photos")).removeVendorPhoto(...args);
const sweepVendorPhotos = async (...args: Parameters<Photos["sweepVendorPhotos"]>) => (await import("./b097-vendor-photos")).sweepVendorPhotos(...args);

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
const ON = { enabled: true, allowed_org_ids: [ORG_ID] };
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
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken(), contact = await vendorContact();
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
  // Photos of jobs that had ended before this rule stay as they were.
  const old = await fixture(), stays = await photo(old, "after");
  await db.query("INSERT INTO app.b097_kept_photos(attachment_id) VALUES($1)", [stays.id]);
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
  for (const id of [going.id, done.id, stays.id]) assert.equal(await exists(id), true);
  // The company's switch off for a while ends nothing.
  await setPlatform("vendor_job_v3", { enabled: false, allowed_org_ids: [] });
  try { await sweepVendorPhotos(remove); assert.equal(await exists(going.id), true, "switched off"); } finally { await setPlatform("vendor_job_v3", ON); }
  const count = deleted.length;
  await sweepVendorPhotos(remove);
  assert.equal(deleted.length, count, "a second run has nothing to do");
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
  for (const table of ["b097_kept_photos", "b097_removed_photos"]) {
    const { rows } = await db.query(`SELECT c.relrowsecurity rls,(SELECT count(*)::int FROM information_schema.role_table_grants g WHERE g.table_schema='app' AND g.table_name=$1
      AND g.grantee IN ('anon','authenticated','service_role','PUBLIC')) grants FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relname=$1`, [table]);
    assert.deepEqual(rows, [{ rls: true, grants: 0 }], table);
  }
  const may: Record<string, string[]> = {
    "app.b097_photo_shown(uuid,uuid,text)": ["authenticated", "service_role"], "app.b097_file_shown(uuid)": ["authenticated"],
    "app.b097_photos_open(uuid)": ["service_role"], "app.b097_job_ended(uuid)": [], "app.b097_drop_photo(uuid,text)": [],
    "app.b097_vendor_remove_photo(text,boolean,uuid)": ["service_role"], "app.b097_sweep_photos(integer)": ["service_role"], "app.b097_photo_deleted(uuid)": ["service_role"],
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
