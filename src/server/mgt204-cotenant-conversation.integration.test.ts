import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { loadTenantReopenPending } from "./b097-vendor-close";
import { buildStoredConsent } from "./consent";
import { conversationHead, conversationMessages, listConversations, sharesLease } from "./conversations";
import { svc, tx } from "./db";
import { createTicket, postMessage } from "./domain";
import { captureManualReminders } from "./local-reminder-capture";
import { manualReminderStatus, queueManualReminder } from "./manual-reminders";
import { ensureThread } from "./move-in-invoice";
import { requireOrgScope } from "./org-guard";
import { tenantRepairs, ticketDetail } from "./queries";
import { addTicketComment, cancelTenantRepair, findRepairPhoto, readRepairPhoto, repairPhotoTarget } from "./repairs";
import { TODAY_REPLY_SQL_FOR_TEST } from "./b3-today-kinds";
import { cloneTestDatabase } from "./test-database-clone";
import { openTicketPhoto, ticketPhotoResponse } from "./ticket-photos";
import type { Session } from "./types";
import { tenantHomeView } from "./b090-tenant-home";
import { makeT } from "@/i18n";

// MGT-204-AC9 / AC9b, TEN-55-AC2, PLT-60-AC14f-4 and AC14f-5. Two tenants on one lease: one conversation from the moment
// each is on the lease, and only category, progress and visit time of a repair that is somebody else's. Synthetic data.
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let org: string, property: string, staff: Session, member: string, seq = 1;
type Tenant = { s: Session; contact: string; name: string };
const one = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0];
const id = async (sql: string, args: unknown[] = []) => (await one(sql, args)).id as string;

async function session(kind: "tenant" | "staff", user: string): Promise<Session> {
  const consent = buildStoredConsent("signup"), sessionId = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}',now(),'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, user, randomUUID()]);
  return { userId: user, sessionId, email: "", name: "Synthetic", kind, role: kind === "staff" ? "admin" : null, orgId: org, liveOrgId: org,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
}
async function tenant(name: string): Promise<Tenant> {
  const s = await session("tenant", randomUUID());
  return { s, name, contact: await id("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,$3) RETURNING id::text", [org, s.userId, name]) };
}
async function lease(...people: Tenant[]) {
  const unit = await id("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,$3) RETURNING id::text", [org, property, `F${seq++}`]);
  const l = await id(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2096-01-01','2096-12-31','TWD',100000) RETURNING id::text`, [org, property, unit]);
  for (const [i, p] of people.entries()) await add(l, p, i === 0 ? "primary" : "co_tenant");
  return l;
}
/** Exactly what a later page has to do to add somebody: one row. */
const add = (l: string, p: Tenant, role = "co_tenant", c: Client = db) =>
  c.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [org, l, p.contact, role]);
const thread = (l: string) => id("SELECT id::text FROM message_threads WHERE lease_id=$1", [l]);
const texts = async (p: Tenant, t: string) => (await conversationMessages(p.s, t)).map(m => m.body);

/** The tenant's own database role and rules, as every page and route has them. */
const as = <T>(p: Tenant, fn: (c: Pick<Client, "query">) => Promise<T>) => tx(p.s.userId, c => fn(c), requireOrgScope(p.s));
const seen = (p: Tenant, sql: string, args: unknown[]) => as(p, async c => (await c.query(sql, args)).rows);

const photo = { name: "synthetic-photo.jpg", path: "" };
async function repair(l: string, name: string, over: { contact?: string; user?: string | null; status?: string; category?: string } = {}) {
  const title = `${name} #${seq}`; // its own, so that a leak names the repair
  const t = await id(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,lease_id,title,description,status,category,reported_by_user,reported_by_contact_id)
    VALUES($1,$2,$3,$4,$5,'Synthetic private description',$6::ticket_status,$7::ticket_category,$8,$9) RETURNING id::text`,
  [org, seq++, property, l, title, over.status ?? "open", over.category ?? "plumbing", over.user === undefined ? staff.userId : over.user, over.contact ?? null]);
  const comment = await id("INSERT INTO ticket_comments(org_id,ticket_id,body,is_internal) VALUES($1,$2,'Synthetic private reply',false) RETURNING id::text", [org, t]);
  const file = randomUUID(), path = `org/${org}/tickets/${t}/${file}.jpg`;
  await db.query("INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,$2,'ticket-photos-private',$3,$4,'image/jpeg',10,$5)", [file, org, path, photo.name, staff.userId]);
  const attachment = await id("INSERT INTO ticket_attachments(org_id,ticket_id,file_id,is_internal) VALUES($1,$2,$3,false) RETURNING id::text", [org, t, file]);
  return { id: t, title, comment, file, path, attachment };
}
const reporter = async (t: string) => (await one("SELECT reported_by_contact_id::text AS c FROM maintenance_tickets WHERE id=$1", [t])).c as string | null;

/** Every way to a repair by its address. */
async function closedTo(p: Tenant, l: string, r: Awaited<ReturnType<typeof repair>>) {
  const view = await tenantRepairView(p.s, l, r.id);
  assert.equal(view.state, "list", "the page address shows the list");
  assert.equal(await ticketDetail(p.s, r.id), null);
  assert.ok(!(await tenantRepairs(p.s, l)).some(x => x.id === r.id));
  for (const [table, key] of [["maintenance_tickets", r.id], ["ticket_comments", r.comment], ["ticket_attachments", r.attachment], ["files", r.file]]) {
    assert.deepEqual(await seen(p, `SELECT id FROM ${table} WHERE id=$1`, [key]), [], table);
  }
  for (const fn of ["tenant_owns_ticket", "can_see_ticket"]) assert.deepEqual(await seen(p, `SELECT app.${fn}($1) AS yes`, [r.id]), [{ yes: false }], fn);
  assert.equal((await ticketPhotoResponse(() => openTicketPhoto(p.s, r.attachment))).status, 404, "the photo route");
  assert.equal(await readRepairPhoto(p.s, r.attachment), null);
  assert.equal(await findRepairPhoto(p.s, r.id, r.path), null);
  assert.equal(await repairPhotoTarget(p.s, r.id), null);
  assert.equal(await loadTenantReopenPending(p.s, l, r.id).catch(() => null), null);
  await assert.rejects(addTicketComment(p.s, r.id, "Synthetic", false), /errors\.notFound/);
  await assert.rejects(cancelTenantRepair(p.s, r.id), /errors\.notFound/);
  const json = JSON.stringify(view);
  for (const hidden of [r.id, r.title, r.attachment, r.file, photo.name, "Synthetic private description", "Synthetic private reply", "Main tenant", "Second tenant"]) assert.ok(!json.includes(hidden), hidden);
  return view.state === "list" ? view : assert.fail();
}
async function openTo(p: Tenant, l: string, r: Awaited<ReturnType<typeof repair>>) {
  const view = await tenantRepairView(p.s, l, r.id);
  assert.ok(view.state === "progress");
  assert.equal(view.repair.description, "Synthetic private description");
  assert.deepEqual(view.photos.map(f => f.id), [r.attachment]);
  assert.equal((await readRepairPhoto(p.s, r.attachment))?.name, photo.name);
}
/** Waits until a query of `c` is blocked by a lock, so the other side is really in the way. */
async function blocked(c: Client) {
  const pid = (c as unknown as { processID: number }).processID;
  for (let i = 0; i < 200; i++) {
    if ((await one("SELECT cardinality(pg_blocking_pids($1)) > 0 AS yes", [pid])).yes) return;
    await new Promise(done => setTimeout(done, 25));
  }
  assert.fail("not waiting");
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  org = await id("INSERT INTO organizations(name,country_code,default_currency) VALUES('MGT-207 company','TW','TWD') RETURNING id::text");
  property = await id("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'MGT-204','TW','TWD','Asia/Taipei') RETURNING id::text", [org]);
  staff = await session("staff", randomUUID());
  member = await id("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active') RETURNING id::text", [org, staff.userId]);
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });

test("after-start 12/24: 首頁 names a finished repair to whoever reported it, and only its category to the roommate", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant"), other = await tenant("Other tenant");
  const a = await lease(main, second), elsewhere = await lease(other);
  const r = await repair(a, "Synthetic leak", { contact: main.contact, user: main.s.userId, status: "closed", category: "plumbing" });
  const home = async (p: Tenant, l: string, today: string) => {
    const view = await tenantHomeView(p.s, l, { today: () => today,
      read: (async () => ({ state: "ready", bill: { state: "no_invoice", overdue: false, balanceMinor: 0, paidMinor: 0, currency: "TWD" }, facts: { pendingMinor: 0, nextDue: null, overdue: null, paidMonth: null }, redo: false })) as never });
    return view.state === "ready" ? view.finished : assert.fail(view.state);
  };
  assert.equal(await home(main, a, "2096-02-10"), undefined, "no day it was finished");
  await db.query("UPDATE maintenance_tickets SET completed_on='2096-02-10' WHERE id=$1", [r.id]);
  assert.deepEqual(await home(main, a, "2096-02-16"), [{ id: r.id, name: r.title }]);
  assert.deepEqual(await home(second, a, "2096-02-16"), [{ name: makeT("zh-TW")("i_cat_plumbing") }]);
  for (const p of [main, second]) assert.equal(await home(p, a, "2096-02-17"), undefined);
  assert.equal(await home(other, elsewhere, "2096-02-10"), undefined);
  assert.equal(await home(other, a, "2096-02-10"), undefined, "somebody else's lease");
  // Opened again: it is no longer finished.
  await db.query("UPDATE maintenance_tickets SET status='in_progress' WHERE id=$1", [r.id]);
  for (const p of [main, second]) assert.equal(await home(p, a, "2096-02-10"), undefined);
});

test("MGT-204-AC9: a conversation the company starts has every tenant in it, and each reads and writes", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const a = await lease(main, second);
  await ensureThread(db, a);
  // The other starter named only the main tenant. An app version from before this change still does.
  const b = await lease(main, second);
  const t = await id("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [org, b, property]);
  await db.query("INSERT INTO thread_participants(org_id,thread_id,contact_id) VALUES($1,$2,$3)", [org, t, main.contact]);
  for (const l of [a, b]) {
    const conversation = await thread(l);
    await postMessage(staff, conversation, "From the company");
    await postMessage(second.s, conversation, "From the second");
    await postMessage(main.s, conversation, "From the main");
    for (const p of [main, second]) assert.deepEqual(await texts(p, conversation), ["From the company", "From the second", "From the main"]);
    assert.equal((await one("SELECT count(*)::int AS n FROM thread_participants WHERE thread_id=$1 AND contact_id IS NOT NULL", [conversation])).n, 2);
  }
  const stranger = await tenant("Stranger");
  await lease(stranger);
  assert.deepEqual(await texts(stranger, t), []);
  await assert.rejects(postMessage(stranger.s, t, "Synthetic"), /errors\.forbidden/);
});

test("MGT-204-AC9: somebody added later never gets an earlier message or attachment, by page or by address", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const l = await lease(main);
  const t = await ensureThread(db, l);
  await postMessage(staff, t, "Earlier from the company");
  await postMessage(main.s, t, "Earlier from the main");
  const attach = async (body: string) => {
    const message = await id("SELECT id::text FROM messages WHERE thread_id=$1 AND body=$2", [t, body]);
    const file = await id("INSERT INTO files(org_id,storage_bucket,storage_path,file_name,uploaded_by) VALUES($1,'message-files',$2,'synthetic.pdf',$3) RETURNING id::text", [org, randomUUID(), staff.userId]);
    return { message, file: await id("INSERT INTO message_attachments(org_id,message_id,file_id) VALUES($1,$2,$3) RETURNING id::text", [org, message, file]) };
  };
  const before = await attach("Earlier from the main");
  await add(l, second);

  const earlierIsClosed = async () => {
    assert.ok(!(await texts(second, t)).some(body => body?.startsWith("Earlier")));
    assert.ok(!JSON.stringify(await listConversations(second.s)).includes("Earlier"), "the inbox preview");
    assert.deepEqual(await seen(second, "SELECT id FROM messages WHERE id=$1", [before.message]), []);
    assert.deepEqual(await seen(second, "SELECT id FROM message_attachments WHERE id=$1", [before.file]), []);
    assert.deepEqual(await seen(second, "SELECT id FROM messages WHERE body ILIKE '%earlier%'", []), [], "a search");
    assert.deepEqual(await seen(second, "SELECT count(*)::int AS n FROM messages WHERE thread_id=$1 AND body LIKE 'Earlier%'", [t]), [{ n: 0 }], "a count");
  };
  await earlierIsClosed();
  assert.deepEqual(await texts(second, t), []);
  await postMessage(main.s, t, "Later from the main");
  await postMessage(second.s, t, "Later from the second");
  const after = await attach("Later from the main");
  await earlierIsClosed();
  assert.deepEqual(await texts(second, t), ["Later from the main", "Later from the second"]);
  assert.equal((await seen(second, "SELECT id FROM message_attachments WHERE id=$1", [after.file])).length, 1);
  assert.deepEqual(await texts(main, t), ["Earlier from the company", "Earlier from the main", "Later from the main", "Later from the second"]);
  assert.deepEqual((await conversationMessages(staff, t)).length, 4);

  // The tenant's own way to start a conversation doesn't open the earlier part either.
  await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='tenant_thread_create'`, [org]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_thread_create":true}' WHERE id=$1`, [org]);
  assert.deepEqual(await as(second, async c => {
    await c.query("SELECT app.b019_start_tenant_thread($1,$2,'Synthetic')", [l, randomUUID()]);
    return (await c.query("SELECT body FROM messages WHERE body LIKE 'Earlier%'")).rows;
  }), []);
  // Whether and when another person read the conversation stays with that person.
  assert.deepEqual(await seen(second, "SELECT contact_id::text AS c FROM thread_participants WHERE thread_id=$1", [t]), [{ c: second.contact }]);
});

test("MGT-204-AC9: a message that is being written while somebody is added counts as earlier", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const l = await lease(main), t = await ensureThread(db, l);
  const writer = new Client({ connectionString: clone.url }), adder = new Client({ connectionString: clone.url });
  await writer.connect(); await adder.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("INSERT INTO messages(org_id,thread_id,sender_user_id,sender_member_id,body) VALUES($1,$2,$3,$4,'Earlier, not saved yet')", [org, t, staff.userId, member]);
    const adding = add(l, second, "co_tenant", adder);
    await blocked(adder);
    await writer.query("COMMIT");
    await adding;
  } finally { await writer.end(); await adder.end(); }
  assert.deepEqual(await texts(second, t), []);
  assert.deepEqual(await texts(main, t), ["Earlier, not saved yet"]);
});

test("MGT-204-AC9: a conversation started while somebody is added has that person in it", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const l = await lease(main);
  const starter = new Client({ connectionString: clone.url }), adder = new Client({ connectionString: clone.url });
  await starter.connect(); await adder.connect();
  try {
    await adder.query("BEGIN");
    await add(l, second, "co_tenant", adder);
    const starting = starter.query("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3)", [org, l, property]);
    await blocked(starter);
    await adder.query("COMMIT");
    await starting;
  } finally { await starter.end(); await adder.end(); }
  const t = await thread(l);
  await postMessage(second.s, t, "Synthetic");
  assert.deepEqual(await texts(main, t), ["Synthetic"]);
});

test("MGT-204-AC9: taken off the lease, a person is out of the conversation; added again, they start again", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const l = await lease(main, second), t = await ensureThread(db, l);
  await postMessage(main.s, t, "While on the lease");
  await db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [l, second.contact]);
  assert.deepEqual(await texts(second, t), []);
  await assert.rejects(postMessage(second.s, t, "Synthetic"), /errors\.forbidden/);
  await postMessage(main.s, t, "While away");
  await add(l, second);
  await postMessage(main.s, t, "Back again");
  assert.deepEqual(await texts(second, t), ["Back again"]);
});

test("MGT-204-AC9: a conversation started while somebody is taken off the lease is without that person, whichever comes first", async () => {
  const elsewhere = await lease(await tenant("Elsewhere"));
  const row = "WHERE lease_id=$1 AND contact_id=$2";
  const changes: [string, (c: Client, l: string, p: Tenant) => Promise<unknown>][] = [
    ["taken off", (c, l, p) => c.query(`DELETE FROM lease_parties ${row}`, [l, p.contact])],
    ["now a guarantor", (c, l, p) => c.query(`UPDATE lease_parties SET rent_share_bp=NULL, role='guarantor' ${row}`, [l, p.contact])],
    ["moved to another lease", (c, l, p) => c.query(`UPDATE lease_parties SET lease_id=$3 ${row}`, [l, p.contact, elsewhere])],
    ["replaced by another person", async (c, l, p) => c.query(`UPDATE lease_parties SET contact_id=$3 ${row}`, [l, p.contact, (await tenant("Another")).contact])],
  ];
  // The ID check notice starts a conversation and adds a person it read before that.
  const start = async (c: Client, l: string, p: Tenant) => {
    const t = (await c.query("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [org, l, property])).rows[0].id;
    await c.query("INSERT INTO thread_participants(org_id,thread_id,contact_id) VALUES($1,$2,$3)", [org, t, p.contact]);
  };
  const first = new Client({ connectionString: clone.url }), next = new Client({ connectionString: clone.url });
  await first.connect(); await next.connect();
  try {
    for (const [name, change] of changes) for (const changeFirst of [true, false]) {
      const label = `${name}, ${changeFirst ? "then started" : "after the start"}`;
      const main = await tenant("Main tenant"), second = await tenant("Second tenant"), l = await lease(main, second);
      const [begin, follow] = changeFirst ? [change, start] : [start, change];
      await first.query("BEGIN");
      await begin(first, l, second);
      const waiting = follow(next, l, second);
      await blocked(next);
      await first.query("COMMIT");
      await waiting;
      const t = await thread(l);
      assert.equal((await one("SELECT count(*)::int AS n FROM thread_participants WHERE thread_id=$1 AND contact_id=$2 AND left_at IS NULL", [t, second.contact])).n, 0, label);
      await postMessage(main.s, t, "Synthetic");
      assert.deepEqual(await texts(second, t), [], label);
      await assert.rejects(postMessage(second.s, t, "Synthetic"), /errors\.forbidden/, label);
    }
  } finally { await first.end(); await next.end(); }
});

test("MGT-204-AC9: who is no tenant of the lease doesn't join: a guarantor, an archived contact, a contact that is no tenant", async () => {
  const main = await tenant("Main tenant"), guarantor = await tenant("Guarantor"), archived = await tenant("Archived"), other = await tenant("Other");
  await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [archived.contact]);
  await db.query("UPDATE contacts SET is_tenant=false WHERE id=$1", [other.contact]);
  const l = await lease(main), t = await ensureThread(db, l);
  await add(l, guarantor, "guarantor"); await add(l, archived); await add(l, other);
  assert.deepEqual((await db.query("SELECT contact_id::text AS c FROM thread_participants WHERE thread_id=$1 AND contact_id IS NOT NULL", [t])).rows, [{ c: main.contact }]);
});

test("MGT-207-AC1/AC2: a tenant sees the company, no name on their own messages and a masked roommate; staff see full names", async () => {
  const main = await tenant("測試甲乙"), second = await tenant("Synthetic Second"), stranger = await tenant("Stranger");
  await db.query("UPDATE contacts SET phone_e164='+886900000001' WHERE id=$1", [main.contact]);
  await db.query("INSERT INTO profiles(id,display_name,locale) VALUES($1,'Synthetic Staff','zh-TW') ON CONFLICT (id) DO UPDATE SET display_name=excluded.display_name", [staff.userId]);
  const l = await lease(main, second), t = await ensureThread(db, l);
  await postMessage(main.s, t, "From the main");
  await postMessage(staff, t, "From the company");
  await postMessage(second.s, t, "From the second");
  const names = async (s: Session) => (await conversationMessages(s, t)).map(m => [m.from, m.roommate, m.mine]);
  assert.deepEqual(await names(second.s), [["測○乙", true, false], ["MGT-207 company", false, false], [null, false, true]]);
  assert.deepEqual(await names(main.s), [[null, false, true], ["MGT-207 company", false, false], ["S○d", true, false]]);
  assert.deepEqual(await names(staff), [["測試甲乙", false, false], ["Synthetic Staff", false, true], ["Synthetic Second", false, false]]);
  for (const m of await conversationMessages(second.s, t)) assert.match(`${m.at} ${m.timezone}`, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ Asia\/Taipei$/);

  // PLT-60-AC14f-5: nothing of another tenant, also after they have read the conversation, and also from the function itself.
  await db.query("UPDATE thread_participants SET last_read_at='2096-05-05T05:05:05Z' WHERE thread_id=$1", [t]);
  const answers = JSON.stringify([await conversationMessages(second.s, t), await conversationHead(second.s, t), await sharesLease(second.s, l),
    await seen(second, "SELECT * FROM app.mgt207_message_senders($1)", [t])]);
  for (const hidden of ["測試甲乙", main.contact, main.s.userId, "+886900000001", "900000001", "2096-05-05", "Synthetic Staff"]) assert.ok(!answers.includes(hidden), hidden);

  assert.equal(await sharesLease(main.s, l), true);
  assert.equal(await sharesLease(stranger.s, l), false);
  assert.equal(await sharesLease(stranger.s, await lease(stranger)), false, "alone on a lease");
  assert.deepEqual(await conversationMessages(stranger.s, t), []);
  assert.deepEqual(await seen(stranger, "SELECT * FROM app.mgt207_message_senders($1)", [t]), []);
  assert.deepEqual(await conversationMessages(second.s, "not-an-id"), []);
  await assert.rejects(seen(second, "SELECT app.mgt207_masked_name('Synthetic')", []));
  for (const [name, masked] of [["王明", "王○"], ["王", "○"], ["", "○"], ["歐陽小美", "歐○美"], ["王小明〔範例資料〕", "王○明"]]) {
    assert.equal((await one("SELECT app.mgt207_masked_name($1) AS m", [name])).m, masked, name);
  }
});

test("MGT-207: names stay right after somebody left, and a later tenant gets neither the earlier messages nor who wrote them", async () => {
  const main = await tenant("Main tenant"), left = await tenant("Left tenant"), later = await tenant("Later tenant");
  const l = await lease(main, left), t = await ensureThread(db, l);
  await postMessage(left.s, t, "Before leaving");
  await db.query("DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2", [l, left.contact]);
  assert.deepEqual((await conversationMessages(main.s, t)).map(m => [m.from, m.roommate]), [["L○t", true]]);
  assert.deepEqual((await conversationMessages(staff, t)).map(m => m.from), ["Left tenant"]);
  assert.deepEqual((await conversationHead(staff, t))?.tenants, ["Main tenant"]);
  assert.equal(await sharesLease(main.s, l), false, "alone again");
  assert.equal(await sharesLease(left.s, l), false);
  await add(l, later);
  assert.deepEqual(await conversationMessages(later.s, t), []);
  assert.deepEqual(await seen(later, "SELECT * FROM app.mgt207_message_senders($1)", [t]), []);
  assert.equal(await sharesLease(main.s, l), true);
});

test("MGT-207-AC3/AC4: staff see whose conversation it is; the latest message comes first, and who waits is marked as in 今天", async () => {
  const people = [await tenant("First tenant"), await tenant("Second tenant"), await tenant("Roommate")];
  const a = await lease(people[0], people[2]), b = await lease(people[1]);
  const ta = await ensureThread(db, a), tb = await ensureThread(db, b);
  const rows = async () => (await listConversations(staff)).filter(r => r.id === ta || r.id === tb).map(r => [r.id, r.waiting, r.preview]);
  await postMessage(people[0].s, ta, "Question");
  await postMessage(staff, tb, "Company");
  assert.deepEqual(await rows(), [[tb, false, "Company"], [ta, true, "Question"]]);
  await postMessage(people[2].s, ta, "Another question");
  assert.deepEqual(await rows(), [[ta, true, "Another question"], [tb, false, "Company"]], "a tenant's message moves it up");
  await postMessage(staff, ta, "Answer");
  assert.deepEqual(await rows(), [[ta, false, "Answer"], [tb, false, "Company"]]);
  const waiting = (await listConversations(staff)).filter(r => r.waiting).length;
  assert.equal((await db.query(TODAY_REPLY_SQL_FOR_TEST, [org])).rows[0].threads, waiting, "the same count as 今天");

  // An occupant writes in the same conversation, so their question waits too.
  const occupant = await tenant("Occupant"), c = await lease();
  await add(c, occupant, "occupant");
  const tc = await ensureThread(db, c);
  await postMessage(occupant.s, tc, "Occupant's question");
  const waits = async () => (await listConversations(staff)).find(r => r.id === tc)?.waiting;
  assert.equal(await waits(), true);
  await postMessage(staff, tc, "Answer");
  assert.equal(await waits(), false);

  const head = await conversationHead(staff, ta);
  assert.deepEqual([head?.leaseId, head?.tenants], [a, ["First tenant", "Roommate"]]);
  assert.match(head?.place ?? "", /^MGT-204 F\d+$/);
  assert.equal(await conversationHead(staff, randomUUID()), null);
  assert.equal(await conversationHead(people[0].s, ta), null, "a tenant has no staff header");
});

test("MGT-204-AC9b: a repair staff entered is the main tenant's once a second person is added, and closed to that person by address", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const l = await lease(main);
  const early = await repair(l, "Synthetic private title"), done = await repair(l, "Synthetic private title 2", { status: "closed", category: "other" });
  assert.equal(await reporter(early.id), null, "one tenant: as today");
  await openTo(main, l, early);
  await add(l, second);
  for (const r of [early, done]) {
    assert.equal(await reporter(r.id), main.contact);
    await openTo(main, l, r);
    await closedTo(second, l, r);
  }
  const view = await closedTo(second, l, early);
  assert.deepEqual(view.repairs, []);
  assert.deepEqual(view.shared?.map(r => [r.repairCategory, r.category, r.stage, r.when, r.steps.map(s => s.state).join()]).sort(), [
    [null, "other", "done", null, "done,done,done,done"], [null, "plumbing", "reported", null, "now,todo,todo,todo"]]);
  const own = await tenantRepairView(main.s, l, undefined);
  assert.ok(own.state === "list" && own.repairs.length === 2 && !own.shared, "the main tenant has them once");
});

test("MGT-204-AC9b: on a lease with two people, each repair belongs to one and the other gets the short form", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const l = await lease(main, second);
  const byStaff = await repair(l, "Synthetic private title"), byNobody = await repair(l, "Synthetic private title", { user: null });
  for (const r of [byStaff, byNobody]) { assert.equal(await reporter(r.id), main.contact); await openTo(main, l, r); await closedTo(second, l, r); }
  // A repair that names no contact but was filed by a tenant is that tenant's.
  const bySecond = await repair(l, "Synthetic private title", { user: second.s.userId });
  assert.equal(await reporter(bySecond.id), second.contact);
  await openTo(second, l, bySecond);
  assert.equal((await closedTo(main, l, bySecond)).shared?.length, 1);
  // The staff form today, through the app.
  const entered = await createTicket(staff, { leaseId: l, category: "electrical", title: "Synthetic private title", description: "Synthetic private description" });
  assert.equal(await reporter(entered), main.contact);
  assert.equal(await ticketDetail(second.s, entered), null);

  const shared = "SELECT * FROM app.mgt204_shared_repairs($1,$2,false)";
  assert.equal((await seen(second, shared, [org, l])).length, 3);
  const stranger = await tenant("Stranger"), otherLease = await lease(stranger);
  assert.deepEqual(await seen(stranger, shared, [org, l]), []);
  assert.deepEqual(await seen(second, shared, [org, otherLease]), []);
  assert.deepEqual(await seen(second, shared, [randomUUID(), l]), []);
  assert.equal((await one("SELECT has_function_privilege('anon','app.mgt204_shared_repairs(uuid,uuid,boolean)','EXECUTE') AS yes")).yes, false);
});

test("MGT-204-AC9b: a guarantor is no second tenant: the repair and the conversation stay the one tenant's", async () => {
  const main = await tenant("Main tenant"), guarantor = await tenant("Guarantor"), second = await tenant("Second tenant");
  const l = await lease(main);
  await add(l, guarantor, "guarantor");
  const byStaff = await repair(l, "Synthetic private title");
  assert.equal(await reporter(byStaff.id), null, "one tenant: as today");
  assert.equal(await sharesLease(main.s, l), false);
  await add(l, second);
  assert.equal(await reporter(byStaff.id), main.contact);
  // Also on a lease without a main tenant, it is never the guarantor's.
  await db.query("UPDATE lease_parties SET rent_share_bp=NULL, role='co_tenant' WHERE lease_id=$1 AND contact_id=$2", [l, main.contact]);
  assert.equal(await reporter((await repair(l, "Synthetic private title")).id), main.contact);
});

test("MGT-204-AC9b: a repair being entered while somebody is added is the main tenant's", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const l = await lease(main);
  const clerk = new Client({ connectionString: clone.url }), adder = new Client({ connectionString: clone.url });
  await clerk.connect(); await adder.connect();
  const insert = "INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,lease_id,title,reported_by_user) VALUES($1,$2,$3,$4,'Synthetic',$5) RETURNING id::text";
  try {
    await clerk.query("BEGIN");
    const t = (await clerk.query(insert, [org, seq++, property, l, staff.userId])).rows[0].id;
    const adding = add(l, second, "co_tenant", adder);
    await blocked(adder);
    await clerk.query("COMMIT");
    await adding;
    assert.equal(await reporter(t), main.contact);
  } finally { await clerk.end(); await adder.end(); }
});

test("PLT-60-AC14f-4: the agreed visit time reaches the other tenant, an open question does not", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant");
  const l = await lease(main, second);
  await repair(l, "Synthetic private title", { status: "assigned" });
  const read = () => tenantRepairView(second.s, l, undefined, { visitFlag: async () => true });
  // Stands in for the visit rules, which have their own tests, in this copy of the database only.
  const rules = async (state: string) => {
    const source = (await one("SELECT pg_get_functiondef('app.b088_time_state(uuid,uuid)'::regprocedure) AS def")).def as string;
    await db.query(source.slice(0, source.indexOf("AS $function$")) + `AS $function$ BEGIN state:='${state}'; IF state IN ('question','agreed') THEN appointment_id:=gen_random_uuid(); END IF;
      start_at:='2096-02-03T02:30:00Z'; END $function$`);
  };
  const visit = async (state: string) => {
    await rules(state);
    const view = await read();
    return view.state === "list" ? view.shared?.map(r => [r.when, r.steps.map(s => `${s.id}:${s.state}`).join()]) : view.state;
  };
  assert.deepEqual(await visit("agreed"), [[{ date: "2/3（五）", time: "10:30" }, "reported:done,dispatched:done,scheduled:done,working:todo,done:todo"]]);
  for (const state of ["question", "waiting", "informed", "none"]) {
    assert.deepEqual(await visit(state), [[null, "reported:done,dispatched:now,scheduled:todo,working:todo,done:todo"]], state);
  }

  // A reopened repair is in progress again and has a new time: both tenants see it, or neither does.
  await db.query(`UPDATE organizations SET plan_tier='beta',feature_flags=feature_flags||'{"vendor_dispatch":true,"vendor_link":true,"brand_v2":true,"brand_v3":true,"vendor_job_v3":true,"tenant_visit":true}' WHERE id=$1`, [org]);
  for (const key of ["vendor_job_v3", "vendor_link", "tenant_visit"]) await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, org]);
  const other = await lease(main, second);
  const again = await repair(other, "Synthetic private title", { status: "in_progress" });
  const job = await id(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at)
    VALUES($1,$2,'Synthetic vendor','+886900000095','Synthetic',$3,now()+interval '1 day') RETURNING id::text`, [org, again.id, (randomUUID() + randomUUID()).replaceAll("-", "")]);
  const completed = (hoursAgo: number, reopened: boolean) => db.query(`INSERT INTO app.b097_completions(org_id,ticket_id,vendor_job_id,request_id,after_photo_ids,from_status,closed_at,reopen_until,reopened_at,reopened_by,reopen_reason,reopen_request,superseded_at)
    SELECT $1,$2,$3,gen_random_uuid(),ARRAY[gen_random_uuid()],'in_progress',c.at,c.at+interval '168 hours',CASE WHEN $5 THEN c.at+interval '1 minute' END,
      CASE WHEN $5 THEN $6::uuid END,CASE WHEN $5 THEN 'Synthetic' END,CASE WHEN $5 THEN gen_random_uuid() END,CASE WHEN NOT $5 THEN now() END
      FROM (SELECT now()-make_interval(hours=>$4) AS at) c`, [org, again.id, job, hoursAgo, reopened, staff.userId]);
  const both = async (state: string) => {
    await rules(state);
    const flag = { visitFlag: async () => true };
    const own = await tenantRepairView(main.s, other, again.id, flag), shared = await tenantRepairView(second.s, other, undefined, flag);
    assert.ok(own.state === "progress" && shared.state === "list" && shared.shared?.length === 1);
    return { own: own.repair.visit?.when ?? null, roommate: shared.shared[0].when, stage: shared.shared[0].stage };
  };
  const time = { date: "2/3（五）", time: "10:30" };
  assert.deepEqual(await both("agreed"), { own: null, roommate: null, stage: "working" }, "work has started, not reopened");
  // Spec-Change: VEN-29-AC6 / TEN-56-AC12 (CoS 2026-12-22): a reopen is noted when the closed repair opens again, whoever does it, so
  // the fixture closes and reopens the repair. Staff reopening it without a vendor's completion shows the time as well.
  const reopen = async () => { for (const status of ["resolved", "in_progress"]) await db.query("UPDATE maintenance_tickets SET status=$2 WHERE id=$1", [again.id, status]); };
  await reopen();
  assert.deepEqual(await both("agreed"), { own: time, roommate: time, stage: "working" }, "reopened by staff, no vendor completion");
  await completed(3, true);
  assert.deepEqual(await both("agreed"), { own: time, roommate: time, stage: "working" });
  await db.query("UPDATE maintenance_tickets SET status='on_hold' WHERE id=$1", [again.id]);
  assert.deepEqual(await both("agreed"), { own: time, roommate: time, stage: "working" });
  assert.equal((await both("question")).roommate, null);
  assert.deepEqual(await both("waiting"), { own: null, roommate: null, stage: "working" });
  await completed(1, false);
  // Spec-Change: as above. A repair that was completed again is closed, so it shows no visit time to either.
  await db.query("UPDATE maintenance_tickets SET status='closed' WHERE id=$1", [again.id]);
  assert.deepEqual(await both("agreed"), { own: null, roommate: null, stage: "done" }, "the latest completion was not reopened");
});

test("MGT-204-AC9b: a repair by a tenant who is not on the lease stays closed when somebody is added", async () => {
  const main = await tenant("Main tenant"), gone = await tenant("Gone"), later = await tenant("Later tenant");
  const l = await lease(main);
  // An old row: it names the login that filed it and no contact.
  const theirs = await repair(l, "Synthetic private title", { user: gone.s.userId });
  await closedTo(main, l, theirs);
  await add(l, later);
  assert.equal(await reporter(theirs.id), null);
  for (const p of [main, later]) await closedTo(p, l, theirs);
  // One entered by staff is still the main tenant's, also when that person rents from the company elsewhere.
  assert.equal(await reporter((await repair(l, "Synthetic private title")).id), main.contact);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [org, gone.s.userId]);
  assert.equal(await reporter((await repair(l, "Synthetic private title", { user: gone.s.userId })).id), main.contact);
});

test("MGT-204: only a changed lease, person or role holds the lease; an update that changes none of them lets others by", async () => {
  const main = await tenant("Main tenant"), l = await lease(main);
  const writer = new Client({ connectionString: clone.url });
  await writer.connect();
  const held = async (set: string) => {
    await writer.query("BEGIN");
    try {
      await writer.query(`UPDATE lease_parties SET ${set} WHERE lease_id=$1`, [l]);
      return await db.query("SELECT 1 FROM leases WHERE id=$1 FOR SHARE NOWAIT", [l]).then(() => false, e => { assert.equal(e.code, "55P03"); return true; });
    } finally { await writer.query("ROLLBACK"); }
  };
  try {
    for (const set of ["role=role", "role=role, lease_id=lease_id, contact_id=contact_id", "rent_share_bp=5000"]) assert.equal(await held(set), false, set);
    assert.equal(await held("role='occupant'"), true);
  } finally { await writer.end(); }
});

test("MGT-204: a reminder that staff send while a tenant is added or taken off waits for that and then sees it; neither side blocks the other for good", async () => {
  await db.query("INSERT INTO platform_settings(key,value) VALUES('rent_reminders_v2',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify({ enabled: true, allowed_org_ids: [org] })]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"rent_reminders_v2":true}' WHERE id=$1`, [org]);
  await db.query(`INSERT INTO reminder_rules(org_id,event_type,offsets_days,channels,is_enabled) VALUES($1,'rent_overdue','{1}','{email}',true)
    ON CONFLICT(org_id,event_type) DO UPDATE SET channels=excluded.channels,is_enabled=true`, [org]);
  const main = await tenant("Main tenant"), second = await tenant("Second tenant"), third = await tenant("Third tenant");
  for (const p of [main, second, third]) await db.query("UPDATE contacts SET email=$2 WHERE id=$1", [p.contact, `${p.contact}@example.invalid`]);
  const l = await lease(main);
  const invoice = await id(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,period_end,status,source)
    VALUES($1,$2,$3,'SYNTHETIC-1','TWD','2096-01-05','2096-01-01','2096-01-31','open','one_off') RETURNING id::text`, [org, property, l]);
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Rent',100000,100000)", [org, invoice]);
  const change = new Client({ connectionString: clone.url });
  await change.connect();
  /** Runs `work` on connections of its own while `change` holds the lease, and lets `change` go once something waits for it. */
  const during = async <T>(work: () => Promise<T>) => {
    const pid = (change as unknown as { processID: number }).processID, working = work();
    const waits = async () => (await one("SELECT EXISTS(SELECT 1 FROM pg_stat_activity a WHERE a.datname=current_database() AND $1 = ANY(pg_blocking_pids(a.pid))) AS yes", [pid])).yes;
    for (let i = 0; !await waits(); i++) { assert.ok(i < 200, "not waiting"); await new Promise(done => setTimeout(done, 25)); }
    await change.query("COMMIT");
    return working;
  };
  const off = "DELETE FROM lease_parties WHERE lease_id=$1 AND contact_id=$2";
  try {
    // The change first: the reminder is planned for the person who was being added, and none goes to the one being taken off.
    await change.query("BEGIN");
    await add(l, second, "co_tenant", change);
    const event = await during(() => queueManualReminder(staff, l, invoice, randomUUID()));
    assert.deepEqual({ ...await manualReminderStatus(staff, l, event) }, { queued: "2", claimed: "0", captured: "0", failed: "0" });
    await change.query("BEGIN");
    await change.query(off, [l, second.contact]);
    const sent: string[] = [];
    assert.equal(await during(() => captureManualReminders(staff, l, event, m => sent.push(m.to))), 1);
    assert.deepEqual(sent, [`${main.contact}@example.invalid`]);

    // The reminder first: the change waits for it. What the reminder needs from the change it asks for without waiting,
    // so there is no circle: that person's reminder is refused and stays queued, the others go out.
    await add(l, second);
    const args = [org, org, "live", staff.sessionId, l];
    const plan = async (c: Client) => (await c.query("SELECT app.b010_manual_reminder($1,$2,$3,$4,$5,$6,$7)::text AS id", [...args, invoice, randomUUID()])).rows[0].id as string;
    const claim = (c: Client, skip: string[]) => c.query("SELECT * FROM app.b028_claim_manual($1,$2,$3,$4,$5,$6,$7)", [...args, next, skip]);
    const next = await svc(staff.userId, plan);
    const claimOf = (p: Tenant) => id("SELECT id::text FROM app.b028_recipient_claims WHERE event_id=$1 AND contact_id=$2", [next, p.contact]);
    let altering: Promise<unknown> = Promise.resolve();
    await svc(staff.userId, async c => {
      await plan(c); // holds the lease
      altering = add(l, third, "co_tenant", change);
      await blocked(change);
      const got = (await claim(c, [await claimOf(second)])).rows[0];
      await c.query("SELECT app.b028_finish_manual($1,$2,$3,$4,$5,$6,$7,$8,$9)", [...args, next, got.claim_id, got.claim_token, "a".repeat(64)]);
    });
    await altering;
    await svc(staff.userId, async c => {
      await plan(c);
      altering = change.query(off, [l, second.contact]);
      await blocked(change);
      await c.query("SAVEPOINT s");
      await assert.rejects(claim(c, []), { code: "55P03" });
      await c.query("ROLLBACK TO s");
    });
    await altering;
    assert.deepEqual((await db.query("SELECT contact_id::text AS c FROM lease_parties WHERE lease_id=$1", [l])).rows.map(r => r.c).sort(), [main.contact, third.contact].sort());
  } finally { await change.end(); }
});

test("MGT-204: what the migration does to a lease that has two people already", async () => {
  const main = await tenant("Main tenant"), second = await tenant("Second tenant"), alone = await tenant("Alone");
  // The rows as they are before the migration: its triggers have not touched them.
  const triggers = async (state: "DISABLE" | "ENABLE") => {
    for (const [table, name] of [["lease_parties", "aa_mgt204_party_changed"], ["message_threads", "mgt204_thread_started"],
      ["thread_participants", "mgt204_participant_once"], ["maintenance_tickets", "mgt204_repair_named"]]) await db.query(`ALTER TABLE ${table} ${state} TRIGGER ${name}`);
  };
  await triggers("DISABLE");
  const outside = await lease(main, second), inside = await lease(main, second), single = await lease(alone);
  const start = async (l: string, people: Tenant[]) => {
    const t = await id("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [org, l, property]);
    for (const p of people) await db.query("INSERT INTO thread_participants(org_id,thread_id,contact_id) VALUES($1,$2,$3)", [org, t, p.contact]);
    return t;
  };
  const a = await start(outside, [main]), b = await start(inside, [main, second]);
  const shared = await repair(outside, "Synthetic private title"), own = await repair(single, "Synthetic private title");
  await triggers("ENABLE");
  for (const t of [a, b]) await postMessage(main.s, t, "Before");
  assert.equal(await reporter(shared.id), null);

  const sql = readFileSync(new URL("../../supabase/migrations/20261231235465_mgt204_cotenant_conversation.sql", import.meta.url), "utf8");
  await db.query(sql.slice(sql.indexOf("-- BACKFILL"), sql.indexOf("-- END BACKFILL")));
  for (const t of [a, b]) await postMessage(main.s, t, "After");
  assert.deepEqual(await texts(second, a), ["After"], "could read nothing: joins now");
  assert.deepEqual(await texts(second, b), ["Before", "After"], "was in it: keeps what they could read");
  for (const t of [a, b]) assert.deepEqual(await texts(main, t), ["Before", "After"]);
  assert.equal(await reporter(shared.id), main.contact);
  await closedTo(second, outside, shared);
  assert.equal(await reporter(own.id), null, "one tenant: unchanged");
});
