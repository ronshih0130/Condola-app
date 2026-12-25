import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { centerSessionItems, centerSessionOpen, centerSessionPage, centerVendorAccountOpen, centerVendorAccountPage, centerVendorItems } from "./notification-center";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// PLT-43-AC9: the newest entry stands first in 通知 and 「下一頁」 leads to older ones, for the tenant, the owner, staff and the vendor.
// Nothing is left out and nothing comes twice, also when many entries have the same time or a new one arrives between two pages.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
/** The functions' texts before the migration, read from a database that has all earlier ones. */
const BEFORE = [
  "5579615e1c90cc8ff9aee5006f211a76baedf2feebacff971067d3b4df8cf0f6",
  "5613226e6dc0f139bd65364447704c49a44a3b03f1cd15e4a2232f4b708d7903",
  "6734fd46b7c0e57756f96e0bca150a6b0030fa5957e4049dfa539e4e4526d0b3",
  "b75a1a69fedcce9dd9f0e081fb6e71478f50acd9c95821da4a0952e058dd0317",
];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type Page = { items: { recipient_id: string; read_at: string | null }[]; continuation: string | null };
type Party = { read: (cursor?: string) => Promise<Page>; where: string; who: string; oldPlace: string; placeOf: unknown[] };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, parties: Record<string, Party>, credential: string, staff: Session, tenant: Session, owner: Session;
let at: { property_id: string; unit_id: string; lease_id: string; tenant_id: string; tenant_user: string; owner_id: string; owner_user: string }, vendor: string, vendorUser: string, member: string;
const q = async <T extends object>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const add = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo; if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  for (const flag of ["notification_center_v2", "vendor_account", "vendor_link"])
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [flag, ORG_ID]);
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"notification_center_v2":true,"vendor_link":true,"vendor_account":true,"vendor_workbench":true}'::jsonb,plan_tier='beta' WHERE id=$1`, [ORG_ID]);
  [at] = await q<typeof at>(`SELECT l.property_id::text,l.unit_id::text,l.id::text lease_id,ct.id::text tenant_id,ct.user_id::text tenant_user,oc.id::text owner_id,oc.user_id::text owner_user
    FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN contacts ct ON ct.id=lp.contact_id JOIN property_owners po ON po.property_id=l.property_id JOIN contacts oc ON oc.id=po.owner_contact_id
    WHERE l.org_id=$1 AND ct.user_id IS NOT NULL AND oc.user_id IS NOT NULL ORDER BY l.id LIMIT 1`, [ORG_ID]);
  const session = async (userId: string, kind: Session["kind"], role: Session["role"]): Promise<Session> => ({ userId, kind, role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "", name: "Synthetic",
    sessionId: await add("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [randomUUID(), userId, sha(randomUUID())]) });
  staff = await session(USERS.manager, "staff", "manager"); tenant = await session(at.tenant_user, "tenant", null); owner = await session(at.owner_user, "owner", null);
  member = (await q<{ id: string }>("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active'", [ORG_ID, USERS.manager]))[0].id;
  vendorUser = randomUUID(); credential = randomUUID();
  await q("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [vendorUser, `${vendorUser}@example.test`]);
  const account = await add("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [randomUUID(), vendorUser, sha(credential)]);
  vendor = await add("INSERT INTO contacts(org_id,is_vendor,display_name,phone_e164) VALUES($1,true,'Synthetic vendor','+886900111333')", [ORG_ID]);
  const invite = await add("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 day')", [ORG_ID, vendor, vendorUser, sha(randomUUID()), USERS.admin]);
  await q("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, vendor, vendorUser, invite]);
  const person = (s: Session): Party => ({ read: (cursor) => centerSessionPage(s, cursor), where: `ent.persona='${s.kind}' AND ent.principal_user_id=$2`, who: s.userId,
    oldPlace: "app.b028_center_cursors(org_id,actor_id,session_id,persona,after_time,after_id) VALUES($1,$4,$5,$6,$2,$3)", placeOf: [s.userId, s.sessionId, s.kind] });
  parties = { tenant: person(tenant), owner: person(owner), staff: person(staff), vendor: { read: (cursor) => centerVendorAccountPage(credential, ORG_ID, cursor), who: vendorUser,
    where: "ent.persona='vendor_job' AND ent.job_id IN (SELECT job_id FROM app.b026_vendor_job_accounts WHERE user_id=$2)",
    oldPlace: "app.b064_center_cursors(org_id,actor_id,session_id,after_time,after_id) VALUES($1,$4,$5,$2,$3)", placeOf: [vendorUser, account] } };
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** One repair handed to the vendor at each of these times, written in this order: an entry for all four. Rows only, no notices. */
let number = 880_000;
async function handed(times: string[]) {
  const TABLES = ["maintenance_tickets", "repair_vendor_jobs", "app.b026_vendor_job_accounts", "app.b028_center_events", "app.b028_center_recipients"];
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try {
    const rows = JSON.stringify(times.map((time) => ({ time, n: number++, t: randomUUID(), j: randomUUID(), e: randomUUID() }))), R = "jsonb_to_recordset($1::jsonb) AS r(time timestamptz,n int,t uuid,j uuid,e uuid)";
    await q(`INSERT INTO maintenance_tickets(id,org_id,ticket_number,property_id,unit_id,lease_id,title,status,reported_by_user,reported_by_contact_id,assigned_vendor_contact_id) SELECT r.t,$2,r.n,$3,$4,$5,'Synthetic','open',$6,$7,$8 FROM ${R}`,
      [rows, ORG_ID, at.property_id, at.unit_id, at.lease_id, at.tenant_user, at.tenant_id, vendor]);
    await q(`INSERT INTO repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,vendor_contact_id,sharing_approved_at,created_at) SELECT r.j,$2,r.t,'Synthetic','+886900111333','day',encode(sha256(r.j::text::bytea),'hex'),now()+interval '1 day',$3,now(),r.time FROM ${R}`, [rows, ORG_ID, vendor]);
    await q(`INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id) SELECT r.j,$2,$3,$4 FROM ${R}`, [rows, ORG_ID, vendor, vendorUser]);
    await q(`INSERT INTO app.b028_center_events(id,org_id,kind,ticket_id,job_id,occurred_at) SELECT r.e,$2,'vendor_job_assigned',r.t,r.j,r.time FROM ${R}`, [rows, ORG_ID]);
    await q(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,member_id,contact_id,ticket_id,job_id)
      SELECT $2::uuid,r.e,x.persona,x.principal,x.member,x.contact,CASE WHEN x.persona='vendor_job' THEN r.t END,CASE WHEN x.persona='vendor_job' THEN r.j END
      FROM ${R}, (VALUES('staff',$3::uuid,$4::uuid,NULL::uuid),('tenant',$5,NULL,$6),('owner',$7,NULL,$8),('vendor_job',NULL,NULL,NULL)) x(persona,principal,member,contact)`,
      [rows, ORG_ID, USERS.manager, member, at.tenant_user, at.tenant_id, at.owner_user, at.owner_id]);
  } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
}
/** All of a person's entries as the table has them, newest first. */
const wanted = async (p: Party) => (await q<{ id: string }>(`SELECT ent.id::text FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id WHERE ent.org_id=$1 AND ${p.where} ORDER BY e.occurred_at DESC,ent.id DESC`, [ORG_ID, p.who])).map((r) => r.id);
const ids = (page: Page) => page.items.map((i) => i.recipient_id);
/** Presses 「下一頁」 until there is none. */
async function walk(read: Party["read"], cursor?: string) {
  const pages: string[][] = [];
  do { const page = await read(cursor); pages.push(ids(page)); cursor = page.continuation ?? undefined; } while (cursor && pages.length < 20);
  return pages;
}
const minute = (n: number) => new Date(Date.UTC(2026, 5, 1, 8, n)).toISOString();

test("the newest stands first and 「下一頁」 leads to older ones, for all four, also with many entries of the same moment", async () => {
  // 230 entries at only five moments, so both page ends are in the middle of one; written in a mixed order.
  await handed(Array.from({ length: 230 }, (_, k) => minute((k * 7) % 5)));
  for (const [name, p] of Object.entries(parties)) {
    const all = await wanted(p), pages = await walk(p.read);
    assert.equal(all.length, 230, name);
    assert.equal(pages[0][0], all[0], `${name}: the newest entry stands first`);
    assert.deepEqual(pages.map((page) => page.length), [100, 100, 30], name);
    assert.deepEqual(pages.flat(), all, `${name}: every entry once, newest first`);
  }
  // The list of the pages before 3.0 reads the same function.
  for (const [name, s] of Object.entries({ tenant, owner, staff })) assert.deepEqual(await walk((cursor) => centerSessionItems(s, null, cursor)), await walk(parties[name].read), name);
});

test("an entry that arrives between two pages moves nothing, and stands first when the list is opened again", async () => {
  for (const [k, [name, p]] of Object.entries(parties).entries()) {
    const before = await wanted(p), first = await p.read();
    await handed([minute(60 + k), minute(60 + k)]);
    assert.deepEqual([ids(first), ...(await walk(p.read, first.continuation!))].flat(), before, `${name}: the pages go on where they were`);
    const now = await wanted(p); assert.equal(now.length, before.length + 2);
    assert.deepEqual(ids(await p.read()).slice(0, 2), now.slice(0, 2), name);
    assert.deepEqual(now.slice(2), before, name);
  }
});

test("「下一頁」 of a page from before the release starts at the newest entry, so nothing is left out", async () => {
  for (const [name, p] of Object.entries(parties)) {
    const all = await wanted(p), last = all.at(-100)!; // The old order showed the oldest hundred first.
    const [{ time }] = await q<{ time: string }>("SELECT e.occurred_at::text AS time FROM app.b028_center_recipients ent JOIN app.b028_center_events e ON e.id=ent.event_id WHERE ent.id=$1", [last]);
    const old = await add(`INSERT INTO ${p.oldPlace}`, [ORG_ID, time, last, ...p.placeOf]); // Word for word what the old function wrote.
    assert.deepEqual((await walk(p.read, old)).flat(), all, `${name}: from the newest to the oldest`);
  }
});

test("read and unread stay as they were: opening one entry marks that one, and it keeps its place", async () => {
  const reads = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM app.b028_center_reads"))[0].n;
  const open: Record<string, (id: string) => Promise<unknown>> = { tenant: (id) => centerSessionOpen(tenant, id), owner: (id) => centerSessionOpen(owner, id), staff: (id) => centerSessionOpen(staff, id), vendor: (id) => centerVendorAccountOpen(credential, ORG_ID, id) };
  for (const [name, p] of Object.entries(parties)) {
    const first = await p.read(), second = await p.read(first.continuation!), target = ids(second)[5], from = await reads();
    assert.ok([...first.items, ...second.items].every((i) => i.read_at === null), `${name}: listing marks nothing`);
    assert.ok(await open[name](target)); assert.equal(await reads(), from + 1);
    const again = await p.read((await p.read()).continuation!);
    assert.deepEqual(ids(again), ids(second), `${name}: read or unread, the order is the same`);
    assert.deepEqual(again.items.filter((i) => i.read_at !== null).map((i) => i.recipient_id), [target], name);
  }
});

test("the vendor's link: the same order while the repair runs and after it is finished", async () => {
  // Today a repair is handed over once, so its link has one entry. The functions behind it list as all the others.
  await q("DROP INDEX app.b120_center_legacy_job_once");
  await handed([minute(0)]);
  const [job] = await q<{ job: string; ticket: string }>("SELECT id::text AS job,ticket_id::text AS ticket FROM repair_vendor_jobs WHERE org_id=$1 ORDER BY (SELECT ticket_number FROM maintenance_tickets t WHERE t.id=ticket_id) DESC LIMIT 1", [ORG_ID]);
  const token = newVendorToken(); await q("UPDATE repair_vendor_jobs SET token_hash=$2 WHERE id=$1", [job.job, hashVendorToken(token)]);
  for (const t of ["app.b028_center_events", "app.b028_center_recipients"]) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  await q(`WITH e AS (INSERT INTO app.b028_center_events(org_id,kind,ticket_id,job_id,occurred_at) SELECT $1::uuid,'vendor_job_assigned',$2::uuid,$3::uuid,$4::timestamptz+make_interval(mins=>(k*7)%5) FROM generate_series(1,129) k RETURNING id)
    INSERT INTO app.b028_center_recipients(org_id,event_id,persona,ticket_id,job_id) SELECT $1,id,'vendor_job',$2,$3 FROM e`, [ORG_ID, job.ticket, job.job, minute(1)]);
  for (const t of ["app.b028_center_events", "app.b028_center_recipients"]) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
  const all = await wanted({ ...parties.vendor, where: "ent.job_id=$2", who: job.job }), read = (cursor?: string) => centerVendorItems(token, null, cursor);
  assert.equal(all.length, 130);
  assert.deepEqual((await walk(read)).map((page) => page.length), [100, 30]); assert.deepEqual((await walk(read)).flat(), all);
  const place = "INSERT INTO app.b028_center_cursors(org_id,job_id,after_time,after_id) VALUES($1,$2,$3,$4)", old = await add(place, [ORG_ID, job.job, minute(1), all.at(-1)]);
  assert.deepEqual((await walk(read, old)).flat(), all, "a page from before the release starts at the newest");
  const next = (await read()).continuation!;
  await q("ALTER TABLE maintenance_tickets DISABLE TRIGGER USER"); await q("UPDATE maintenance_tickets SET status='closed' WHERE id=$1", [job.ticket]); await q("ALTER TABLE maintenance_tickets ENABLE TRIGGER USER");
  assert.deepEqual(await walk(read), [all.slice(0, 100)], "a finished repair has one page, with the newest");
  assert.deepEqual([await walk(read, next), await walk(read, old)], [[all.slice(100)], [all.slice(0, 100)]], "and follows the page that was open");
});

test("the way back: the oldest stands first again, an open page leaves nothing out, and the migration can be applied once more", async () => {
  const SIGS = ["app.b028_center_session(uuid,uuid,text,uuid,text,text,uuid,uuid)", "app.b064_center_vendor_account(text,uuid,uuid,uuid)", "app.b028_center_vendor(text,uuid,uuid)", "app.b026_center_vendor(text,uuid,uuid)"];
  const texts = async () => (await q<{ d: string; acl: string; owner: string }>("SELECT pg_get_functiondef(p.oid) AS d,p.proacl::text AS acl,p.proowner::regrole::text AS owner FROM unnest($1::text[]) WITH ORDINALITY s(sig,n) JOIN pg_proc p ON p.oid=s.sig::regprocedure ORDER BY s.n", [SIGS]));
  const run = async (folder: string) => { await db.query(readFileSync(`${folder}/20261231235875_bell_newest_first.sql`, "utf8")); };
  const now = await texts(), open: Record<string, string> = {};
  for (const [name, p] of Object.entries(parties)) open[name] = (await p.read()).continuation!;
  await run("scripts/rollback");
  const before = await texts();
  for (const [k, f] of before.entries()) {
    assert.doesNotMatch(f.d, /newest_first|occurred_at DESC|v_zone/, SIGS[k]);
    assert.deepEqual([f.acl, f.owner], [now[k].acl, now[k].owner], SIGS[k]);
  }
  assert.deepEqual(before.map((f) => sha(f.d)), BEFORE, "the four texts of the migration before this one, to the byte");
  for (const [name, p] of Object.entries(parties)) {
    const oldest = (await wanted(p)).reverse();
    assert.deepEqual((await walk(p.read)).flat(), oldest, `${name}: the oldest first`);
    assert.deepEqual((await walk(p.read, open[name])).flat(), oldest, `${name}: a page that was open starts at the oldest`);
  }
  await run("supabase/migrations");
  assert.deepEqual(await texts(), now);
  for (const [name, p] of Object.entries(parties)) assert.deepEqual((await walk(p.read)).flat(), await wanted(p), name);
});
