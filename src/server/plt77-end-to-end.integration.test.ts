// PLT-77-AC10 and its handoff test, whole: a wrong person joins, leaves things, staff cancel, the right person gets in.
// A private disposable clone through the real server functions; HTTP is blocked.
import { provedJoin } from "./join-code-test-helper";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { password, setup, staff, web, type Fixture } from "./b005-s2b-test-fixture";
import { acceptInvite } from "./auth";
import { tenantRepairView } from "./b090-tenant-lease-repair";
import { buildStoredConsent } from "./consent";
import { query, tx, withClient } from "./db";
import { createLease, createTicket, postMessage, recordPayment } from "./domain";
import { FlowError } from "./errors";
import { ORG_ID } from "./ids";
import { cancelJoin } from "./join-cancel";
import { joinCard } from "./join-card";
import { cancelLease } from "./mgt190";
import { readMgt180Lease } from "./mgt180-lease-page";
import { requireOrgScope } from "./org-guard";
import { issuePortalInvite } from "./portal-invite";
import { tenantRepairs, threadMessages, ticketDetail } from "./queries";
import { addTicketComment, readRepairPhoto } from "./repairs";
import { tenantHomeLeases } from "./tenant-account";
import { directoryContactEditView, editDirectoryContact } from "./tenant-directory-edit";
import { tenantCancelledThreads } from "./tenant-lease-history";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
const esignEnv = process.env.ESIGN_ENABLED;
const one = async (sql: string, values: unknown[] = []) => (await query(sql, values)).rows[0];
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  process.env.ESIGN_ENABLED = "true";
  staff.consent = buildStoredConsent("reconsent");
  await query("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify({
    brand_v2: true, brand_v3: true, esign: true, tenant_directory_edit: true, room_invite_v1: true, tenant_visit: true })]);
  for (const key of ["tenant_directory_edit", "room_invite_v1", "tenant_visit"])
    await query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
      [key, JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
});
test.after(async () => {
  if (esignEnv === undefined) delete process.env.ESIGN_ENABLED; else process.env.ESIGN_ENABLED = esignEnv;
  try { await cleanup?.(); } finally { await clone?.cleanup(); }
});

const address = () => `${randomUUID()}@example.com`;
async function newRoom() {
  const property = randomUUID(), unit = randomUUID(), room = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'U','by_room')", [unit, ORG_ID, property]);
  await query("INSERT INTO rooms(id,org_id,unit_id,label,room_type) VALUES($1,$2,$3,'R','suite')", [room, ORG_ID, unit]);
  return room;
}
/** The create-lease wizard, then 「邀請租客」 on the lease. */
async function rent(roomId: string, tenantEmail: string, tenantPhone: string): Promise<Fixture> {
  const { leaseId: lease } = await createLease(staff, { roomId, tenantContactId: "new", tenantName: "Fixture", tenantPhone, tenantEmail, lineUserId: "",
    startDate: "2027-03-01", endDate: "2028-02-29", rentMajor: 9000, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even",
    periodStart: "2027-03-01", periodEnd: "2027-03-31", billTotalMajor: null, usageKwh: null, rateMajor: null, rateSource: "fixed_rate",
    overrideReason: "", subUsages: [], idempotencyKey: randomUUID() }, undefined, true);
  const contact = (await one("SELECT contact_id::text c FROM lease_parties WHERE lease_id=$1", [lease])).c;
  return { ...await invite(contact, lease), lease, email: tenantEmail };
}
async function invite(contact: string, lease: string): Promise<Fixture> {
  const sent = await issuePortalInvite(staff, { kind: "tenant", contactId: contact, pageId: lease, leaseId: lease }, "https://app.condola.app");
  assert.ok(!sent.activated);
  const id = (await one("SELECT id::text FROM invitations WHERE contact_id=$1 AND status='pending'", [contact])).id;
  return { id, token: sent.token, contact, lease, email: sent.email ?? "", kind: "tenant" };
}
async function person(f: Fixture): Promise<Session> {
  const { user, email } = await one("SELECT c.user_id::text \"user\",u.email FROM contacts c JOIN auth.users u ON u.id=c.user_id WHERE c.id=$1", [f.contact]);
  return { ...staff, userId: user, email, kind: "tenant", role: null, leaseId: f.lease, sessionId: await withClient(c => insertTestAuthSession(c, user)) };
}
async function cancelJoinAsStaff(contact: string) {
  const offer = (await joinCard(staff, contact))?.joined?.offer;
  assert.ok(offer, "the administrator is offered the cancellation");
  await cancelJoin(staff, { contactId: contact, reason: "Wrong person", idempotencyKey: randomUUID(), version: offer.version });
  return offer;
}
/** How many of these rows this account can read, straight through the database's own rules. */
const rows = (who: Session, table: string, ids: string[]) => tx(who.userId, async c =>
  (await c.query(`SELECT 1 FROM ${table} WHERE id=ANY($1::uuid[])`, [ids])).rowCount, requireOrgScope(who));

type Left = Awaited<ReturnType<typeof leaveThings>>;
async function leaveThings(f: Fixture, who: Session) {
  const thread = (await one(`INSERT INTO message_threads(org_id,kind,lease_id,property_id) SELECT org_id,'lease',id,property_id FROM leases WHERE id=$1 RETURNING id::text`, [f.lease])).id;
  await query("INSERT INTO thread_participants(org_id,thread_id,contact_id) VALUES($1,$2,$3)", [ORG_ID, thread, f.contact]);
  await postMessage(who, thread, "Fixture message");
  // 「我不在也可以進來（授權進入）」, a comment and a photo.
  const ticket = await createTicket(who, { leaseId: f.lease, category: "other", title: "Fixture repair", description: "Fixture" },
    { choice: "authorised_entry", slots: [], requestId: randomUUID() });
  await addTicketComment(who, ticket, "Fixture comment", false);
  const file = randomUUID(), photo = randomUUID();
  await query(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by)
    VALUES($1,$2,'ticket-photos-private',$3,'a.jpg','image/jpeg',4,$4)`, [file, ORG_ID, `org/${ORG_ID}/tickets/${ticket}/${file}.jpg`, who.userId]);
  await query("INSERT INTO ticket_attachments(id,org_id,ticket_id,file_id,is_internal) VALUES($1,$2,$3,$4,false)", [photo, ORG_ID, ticket, file]);
  const idDoc = (await one(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,storage_path,encryption_key_ref,number_masked,created_by)
    VALUES($1,$2,$3,'passport','fixture','fixture','A***1',$4) RETURNING id::text`, [ORG_ID, f.contact, f.lease, who.userId])).id;
  // An unsigned lease has no bill, so there is nothing to report a payment on. Any payment row would close step 2.
  await assert.rejects(recordPayment(who, { leaseId: f.lease, amountMajor: 1, paidOn: "2026-12-01", last5: "12345", reference: "" }),
    (e: FlowError) => e.key === "errors.noInvoice");
  const ids = async (sql: string, value: string) => (await query(sql, [value])).rows.map(r => r.id as string);
  const things: [table: string, ids: string[]][] = [
    ["leases", [f.lease]], ["contacts", [f.contact]], ["message_threads", [thread]],
    ["messages", await ids("SELECT id::text FROM messages WHERE thread_id=$1", thread)],
    ["maintenance_tickets", [ticket]], ["ticket_comments", await ids("SELECT id::text FROM ticket_comments WHERE ticket_id=$1", ticket)],
    ["ticket_attachments", [photo]], ["files", [file]], ["identity_documents", [idDoc]],
  ];
  for (const [table, list] of things) assert.ok(list.length > 0, table);
  return { thread, ticket, photo, things };
}
/** Neither a page, an API nor the database gives this account any of it. */
async function seesNone(who: Session, f: Fixture, left: Left) {
  for (const [table, ids] of left.things) assert.equal(await rows(who, table, ids), 0, table);
  const none = async (read: () => Promise<unknown>) => {
    const got = await read().catch(e => { if (e instanceof FlowError) return null; throw e; });
    assert.ok(got === null || (Array.isArray(got) && !got.length), JSON.stringify(got));
  };
  await none(() => tenantRepairs(who, f.lease));
  await none(() => ticketDetail(who, left.ticket));
  await none(() => threadMessages(who, left.thread));
  await none(() => readRepairPhoto(who, left.photo));
  await assert.rejects(addTicketComment(who, left.ticket, "Again", false), FlowError);
  await assert.rejects(postMessage(who, left.thread, "Again"), FlowError);
}

test("PLT-77-AC10: after the wrong person left things, the right person gets a new record and lease in the same room and sees none of it", async () => {
  const room = await newRoom(), email = address(), phone = "+12025550117";
  // The record had the right phone and somebody else's Email, so the invitation reached the wrong person.
  const old = await rent(room, address(), phone);
  assert.equal((await web(old)).ok, true);
  const wrong = await person(old), left = await leaveThings(old, wrong);
  assert.equal((await tenantRepairs(wrong, old.lease)).length, 1);
  assert.equal(await rows(wrong, "files", left.things.find(([t]) => t === "files")![1]), 1);

  // 1. 取消這次加入
  const offer = await cancelJoinAsStaff(old.contact);
  assert.deepEqual([offer.closes, offer.signing, offer.signed], [true, false, false]);
  await seesNone(wrong, old, left);
  assert.deepEqual((await joinCard(staff, old.contact))!.visits, [{ ticketId: left.ticket, title: "Fixture repair" }]);
  assert.deepEqual(await one("SELECT choice,slots,reason FROM app.b088_visit_events WHERE ticket_id=$1 ORDER BY occurred_at DESC,id DESC LIMIT 1", [left.ticket]),
    { choice: "home", slots: [], reason: "join_cancelled" });
  // The plain way is closed for this contact, whatever the page shows.
  await assert.rejects(invite(old.contact, old.lease), (e: FlowError) => e.key === "errors.joinInviteClosed");

  // 2. 取消尚未簽完的租約
  const page = await readMgt180Lease(staff, old.lease);
  assert.ok(page.state === "ready" && page.lease.cancel && !("blocked" in page.lease.cancel), "the unsigned lease can be cancelled");
  await cancelLease(staff, { leaseId: old.lease, version: page.lease.cancel.version, idempotencyKey: randomUUID(), reason: "Wrong person" });

  // 3. 編輯公司聯絡資料: clear the phone and the Email
  const view = await directoryContactEditView(staff, old.contact, "v3");
  assert.equal(view.state, "enabled");
  assert.ok(view.state === "enabled");
  const saved = await editDirectoryContact(staff, { contactId: old.contact, requestId: randomUUID(), expected: view.expected, name: view.name, email: "", phone: "" }, "v3");
  assert.ok(saved.status === "recorded" && saved.outcome === "changed", JSON.stringify(saved));

  // 4 and 5. A new record with the right details, a new lease in the same room, and the invitation
  const next = await rent(room, email, phone);
  assert.notEqual(next.contact, old.contact);
  assert.notEqual(next.lease, old.lease);
  const accepted = await acceptInvite(next.token, "", `${password}2`, "", { ua: "right", ip: null }, "", next.email, true, false, await provedJoin(next.token));
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const right = await person(next);
  assert.notEqual(right.userId, wrong.userId);
  assert.deepEqual((await tenantHomeLeases(right)).leases.map(l => l.lease_id), [next.lease]);
  await seesNone(right, old, left);
  assert.deepEqual(await tenantRepairs(right, next.lease), []);
  assert.deepEqual(await tenantCancelledThreads(right), []);
  const repairs = await tenantRepairView(right, next.lease, left.ticket);
  assert.ok(!JSON.stringify(repairs).includes("Fixture repair"), "the old repair's own link shows this person's own list");
  // Their own lease works like any other, and the first account still has nothing.
  const mine = await createTicket(right, { leaseId: next.lease, category: "other", title: "Own repair", description: "" });
  assert.deepEqual((await tenantRepairs(right, next.lease)).map(t => t.id), [mine]);
  await seesNone(wrong, next, left);
  assert.equal(await rows(wrong, "maintenance_tickets", [mine]), 0);
  // The company keeps everything the first account left, under the old record.
  const kept = await ticketDetail(staff, left.ticket);
  assert.equal(kept?.ticket.title, "Fixture repair");
  assert.equal((await one("SELECT reported_by_contact_id::text c FROM maintenance_tickets WHERE id=$1", [left.ticket])).c, old.contact);
  await assert.rejects(recordPayment(wrong, { leaseId: next.lease, amountMajor: 1, paidOn: "2027-03-02", last5: "12345", reference: "" }), FlowError);
});

test("PLT-77-AC4: with nothing left behind, the same contact is invited again and the right person joins", async () => {
  const room = await newRoom(), f = await rent(room, address(), "+12025550118");
  assert.equal((await web(f)).ok, true);
  const wrong = await person(f);
  assert.deepEqual((await tenantHomeLeases(wrong)).leases.map(l => l.lease_id), [f.lease]);
  const offer = await cancelJoinAsStaff(f.contact);
  assert.equal(offer.closes, false);
  assert.equal(await rows(wrong, "leases", [f.lease]), 0);

  const card = (await joinCard(staff, f.contact))!;
  assert.deepEqual([card.joined, card.closed, card.promise, card.records.length, card.visits], [null, false, true, 1, []]);
  // The company corrects the Email first: the old one still belongs to the first account's login.
  const view = await directoryContactEditView(staff, f.contact, "v3");
  assert.ok(view.state === "enabled");
  const email = address();
  const saved = await editDirectoryContact(staff, { contactId: f.contact, requestId: randomUUID(), expected: view.expected, name: view.name, email, phone: view.phone ?? "" }, "v3");
  assert.ok(saved.status === "recorded" && saved.outcome === "changed", JSON.stringify(saved));
  const again = await invite(f.contact, f.lease);
  assert.notEqual(again.token, f.token);
  assert.equal((await web({ ...f, token: f.token })).ok, false, "the first link stays used");
  assert.equal((await web(again)).ok, true);
  const right = await person(again);
  assert.notEqual(right.userId, wrong.userId);
  assert.deepEqual((await tenantHomeLeases(right)).leases.map(l => l.lease_id), [f.lease]);
  assert.equal(await rows(wrong, "leases", [f.lease]), 0);
  // The page shows the new join, keeps the record, and can cancel this one too.
  const after = (await joinCard(staff, f.contact))!;
  assert.ok(after.joined?.offer);
  assert.equal(after.records.length, 1);
});
