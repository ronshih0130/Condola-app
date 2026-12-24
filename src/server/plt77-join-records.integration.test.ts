// PLT-77 B1 (AC1, AC3, AC4, AC7, AC9). A private disposable clone; HTTP is blocked and nothing is sent.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fixture, issue, line, setup, staff, web, type Fixture } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { query, svc, tx, withClient } from "./db";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { joinStateOn } from "./join-records";
import { requireOrgScope } from "./org-guard";
import { cloneTestDatabase } from "./test-database-clone";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
test.before(async () => {
  clone = await cloneTestDatabase();
  cleanup = await setup();
  staff.consent = buildStoredConsent("reconsent");
});
test.after(async () => { try { await cleanup?.(); } finally { await clone?.cleanup(); } });

const state = async (contact: string) => (await svc(USERS.admin, c => joinStateOn(c, ORG_ID, contact)))!;
const userOf = async (contact: string) =>
  (await query<{ user_id: string }>("SELECT user_id::text FROM contacts WHERE id=$1", [contact])).rows[0].user_id;
const closed = (error: unknown) => error instanceof FlowError && error.key === "errors.joinInviteClosed";
const gated = (error: unknown) => (error as { code?: string }).code === "P0077";
async function joined(kind: Fixture["kind"] = "tenant") {
  const f = await fixture(kind);
  assert.equal((await web(f)).ok, true);
  return { ...f, user: await userOf(f.contact) };
}
type Joined = Awaited<ReturnType<typeof joined>>;
async function alone(f: Joined): Promise<Joined> {
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Fixture','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'A')", [unit, ORG_ID, property]);
  await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$4,$4,'active',current_date,'TWD',1000,1)`, [lease, ORG_ID, property, unit]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, f.contact]);
  return { ...f, lease };
}

/** This layer has no command yet, so the record and the detach are written directly. */
async function cancelled(f: Joined) {
  await query(`WITH x AS (
    INSERT INTO app.plt77_join_cancellations(org_id,contact_id,join_id,user_id,cancelled_by,reason,request_id,left_kinds)
    SELECT $1,$2,app.plt77_current_join($1,$2),$3,$4,'Wrong person',$5,app.plt77_left_data($1,$2,$3,'infinity') RETURNING contact_id)
    UPDATE contacts SET user_id=NULL WHERE id=(SELECT contact_id FROM x)`, [ORG_ID, f.contact, f.user, USERS.admin, randomUUID()]);
}
const leave = {
  message: async (f: Joined) => {
    const old = (await query("SELECT id FROM message_threads WHERE lease_id=$1 LIMIT 1", [f.lease])).rows[0]?.id;
    const thread = old ?? (await query(`INSERT INTO message_threads(org_id,kind,lease_id,property_id)
      SELECT org_id,'lease',id,property_id FROM leases WHERE id=$1 RETURNING id`, [f.lease])).rows[0].id;
    await query("INSERT INTO messages(org_id,thread_id,sender_user_id,sender_contact_id,body) VALUES($1,$2,$3,$4,'Fixture')", [ORG_ID, thread, f.user, f.contact]);
  },
  // Already deleted: sending an ID once is enough.
  id: async (f: Joined) => { await query(`INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,storage_path,encryption_key_ref,number_masked,created_by,deleted_at)
    VALUES($1,$2,$3,'passport','fixture','fixture','A***1',$4,now())`, [ORG_ID, f.contact, f.lease, f.user]); },
  payment: async (f: Joined) => { await query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    SELECT org_id,property_id,id,$2,currency,100,current_date,'bank_transfer','submitted','tenant_portal',$3 FROM leases WHERE id=$1`, [f.lease, f.contact, f.user]); },
  repair: async (f: Joined) => { await ticket(f, f.user, f.contact, "closed"); },
};
async function ticket(f: Joined, user: string, contact: string | null, status = "open"): Promise<string> {
  return (await query(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,lease_id,status,title,reported_by_user,reported_by_contact_id)
    SELECT org_id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),property_id,id,$3::ticket_status,'Fixture',$4,$5
      FROM leases WHERE id=$1 RETURNING id::text`, [f.lease, ORG_ID, status, user, contact])).rows[0].id;
}
const comment = (on: string, author: string) =>
  query("INSERT INTO ticket_comments(org_id,ticket_id,author_user_id,body) VALUES($1,$2,$3,'Fixture')", [ORG_ID, on, author]);
/** Everything else an account can leave that the next person on the contact would see. Rows as the app writes them. */
const also: Record<string, { kind: Fixture["kind"]; as: string; leave: (f: Joined) => Promise<unknown> }> = {
  "a comment on a repair staff opened": { kind: "tenant", as: "repair", leave: async f => comment(await ticket(f, USERS.admin, null), f.user) },
  "a photo on a repair staff opened": { kind: "tenant", as: "repair", leave: async f => {
    const file = randomUUID(), on = await ticket(f, USERS.admin, null);
    await query("INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,$2,'ticket-photos-private',$3,'a.jpg','image/jpeg',4,$4)",
      [file, ORG_ID, `org/${ORG_ID}/tickets/${on}/${file}.jpg`, f.user]);
    await query("INSERT INTO ticket_attachments(org_id,ticket_id,file_id) VALUES($1,$2,$3)", [ORG_ID, on, file]);
  } },
  "a tenant's renewal answer": { kind: "tenant", as: "renewal", leave: f => query(`WITH h AS (
    INSERT INTO app.lease_party_intents(org_id,lease_id,answerer_user_id,answerer_contact_id,current_revision) VALUES($1,$2,$3,$4,1)
    ON CONFLICT DO NOTHING) INSERT INTO app.lease_party_intent_versions(org_id,lease_id,revision,choice,operation,source,recorder_user_id,stated_on)
    VALUES($1,$2,1,'undecided','answer','tenant_app',$3,current_date)`, [ORG_ID, f.lease, f.user, f.contact]) },
  "an answer to the handover record": { kind: "tenant", as: "handover", leave: async f => {
    const record = (await query("INSERT INTO app.handover_records(org_id,lease_id,phase) VALUES($1,$2,'move_in') RETURNING id", [ORG_ID, f.lease])).rows[0].id;
    const v = (await query("INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by) VALUES($1,$2,$3,1,'',$4) RETURNING id", [ORG_ID, f.lease, record, USERS.admin])).rows[0].id;
    await query(`INSERT INTO app.handover_replies(org_id,lease_id,version_id,actor_id,actor_kind,response,note,request_id)
      VALUES($1,$2,$3,$4,'tenant','disagree','Fixture',$5)`, [ORG_ID, f.lease, v, f.user, randomUUID()]);
  } },
  "a signature on the lease": { kind: "tenant", as: "signature", leave: async f => {
    const g = (await query(`INSERT INTO lease_signatures(org_id,lease_id,signer_role,contact_id,status,signed_name,signed_at,document_sha256,consent_text_key)
      VALUES($1,$2,'tenant',$3,'signed','Fixture',now(),repeat('a',64),'lease.consent') RETURNING id`, [ORG_ID, f.lease, f.contact])).rows[0].id;
    await query("INSERT INTO lease_signature_events(org_id,signature_id,event,actor_user_id) VALUES($1,$2,'signed',$3)", [ORG_ID, g, f.user]);
  } },
  "an owner's receipt title": { kind: "owner", as: "owner_setting", leave: f => query(
    "INSERT INTO app.b022_receipt_title_revisions(org_id,owner_contact_id,request_id,title,actor_user_id) VALUES($1,$2,$3,'Fixture',$4)", [ORG_ID, f.contact, randomUUID(), f.user]) },
  "an owner's renewal rule": { kind: "owner", as: "owner_setting", leave: f => query(`INSERT INTO app.b091_owner_rule_revisions(org_id,owner_contact_id,revision,renewal_rule,previous_rule,request_id,created_by)
    VALUES($1,$2,1,'ask_every_time','delegate_notify',$3,$4)`, [ORG_ID, f.contact, randomUUID(), f.user]) },
  "an owner's bank account": { kind: "owner", as: "payee", leave: f => svc(f.user, c => c.query(
    "INSERT INTO bank_accounts(org_id,owner_contact_id,nickname,account_last5,currency) VALUES($1,$2,'Fixture','00000','TWD')", [ORG_ID, f.contact])) },
  "an owner's confirmed report": { kind: "owner", as: "statement", leave: async f => {
    const s = (await query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end)
      VALUES($1,$2,'TWD','2026-01-01','2026-01-31') RETURNING id`, [ORG_ID, f.contact])).rows[0].id;
    await query("INSERT INTO app.b022_report_replies(org_id,statement_id,owner_contact_id,request_id,kind,actor_user_id) VALUES($1,$2,$3,$4,'confirm',$5)", [ORG_ID, s, f.contact, randomUUID(), f.user]);
  } },
};

test("PLT-77-AC1/AC4: Email and LINE joins are recorded once, with how and when", async () => {
  // Spec-Change: PLT-74-AC5, an owner joins by Email and connects LINE after signing in.
  for (const [method, kind] of [["email", "tenant"], ["email", "owner"], ["line", "tenant"]] as const) {
    const f = await fixture(kind);
    assert.equal((await state(f.contact)).joined, false);
    if (method === "email") assert.equal((await web(f)).ok, true);
    else assert.equal(await (await line(f)).run(), 200);
    const now = await state(f.contact);
    assert.deepEqual([now.joined, now.method, now.inviteClosed, now.cancellations], [true, method, false, []]);
    assert.ok(now.joinedAt);
    const rows = (await query("SELECT user_id::text,source,invitation_id::text FROM app.plt77_contact_joins WHERE contact_id=$1", [f.contact])).rows;
    assert.deepEqual(rows, [{ user_id: await userOf(f.contact), source: "invitation", invitation_id: f.id }]);
  }
});

test("PLT-77-AC1: a room link join is recorded, and an existing login is told apart from LINE", async () => {
  for (const [method, digest] of [["account", (u: string) => createHash("sha256").update(`existing-login:${u}`).digest("hex")],
    ["line", () => "f".repeat(64)]] as const) {
    const f = await joined();
    await query("DELETE FROM app.plt77_contact_joins WHERE contact_id=$1", [f.contact]);
    const unit = (await query("INSERT INTO units(org_id,property_id,label) SELECT org_id,property_id,$2 FROM leases WHERE id=$1 RETURNING id", [f.lease, randomUUID()])).rows[0].id;
    await query(`INSERT INTO app.unit_bindings(org_id,unit_id,contact_id,user_id,line_identity_hash,status) VALUES($1,$2,$3,$4,$5,'pending')`,
      [ORG_ID, unit, f.contact, f.user, digest(f.user)]);
    assert.equal((await state(f.contact)).method, method);
  }
});

for (const kind of ["message", "id", "payment", "repair"] as const)
  test(`PLT-77-AC9: a ${kind} left by the cancelled account closes every way to invite again`, async () => {
    const f = await joined();
    await leave[kind](f);
    await cancelled(f);
    const now = await state(f.contact);
    assert.deepEqual([now.joined, now.inviteClosed, now.cancellations.length], [false, true, 1]);
    await assert.rejects(issue(f, false), closed);
    const insert = (status: string) => query(`INSERT INTO invitations(org_id,kind,contact_id,lease_id,email,code_hash,expires_at,invited_by,status,accepted_by,accepted_at)
      VALUES($1,'tenant',$2,$3,$4,$5,now()+interval '1 day',$6,$7::invitation_status,CASE WHEN $7='accepted' THEN $6::uuid END,CASE WHEN $7='accepted' THEN now() END)`,
    [ORG_ID, f.contact, f.lease, f.email, randomUUID(), USERS.admin, status]);
    await assert.rejects(insert("pending"), gated);
    await assert.rejects(insert("accepted"), gated);
    // What createLease and every acceptance do to the contact.
    await assert.rejects(query("UPDATE contacts SET user_id=$2 WHERE id=$1", [f.contact, f.user]), gated);
    await assert.rejects(query(`INSERT INTO app.unit_bindings(org_id,unit_id,contact_id,user_id,line_identity_hash,status)
      SELECT $1,target_unit_id,$3,$4,'x','pending' FROM leases WHERE id=$2`, [ORG_ID, f.lease, f.contact, f.user]), gated);
    assert.equal(await userOf(f.contact), null);
    assert.equal((await query("SELECT count(*)::int n FROM invitations WHERE contact_id=$1 AND status='pending'", [f.contact])).rows[0].n, 0);
  });

for (const [what, { kind, as, leave: write }] of Object.entries(also))
  test(`PLT-77-AC9: ${what} closes inviting again too`, async () => {
    const f = await joined(kind);
    assert.deepEqual((await state(f.contact)).left, []);
    await write(f);
    assert.deepEqual((await state(f.contact)).left, [as]);
    await cancelled(f);
    assert.equal((await state(f.contact)).inviteClosed, true);
    await assert.rejects(issue(f, false), closed);
  });

test("PLT-77-AC9: what someone else wrote, and a staff member's own work, leave inviting open", async () => {
  // A lease with only this tenant on it, so nothing decides whose repair it is.
  const f = await alone(await joined());
  await comment(await ticket(f, USERS.admin, null), USERS.admin);
  assert.deepEqual((await state(f.contact)).left, []);
  await query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')", [ORG_ID, f.user]);
  await comment(await ticket(f, f.user, null), f.user);
  assert.deepEqual((await state(f.contact)).left, []);
  await ticket(f, f.user, f.contact);
  assert.deepEqual((await state(f.contact)).left, ["repair"]);
});

test("PLT-77-AC3/AC9: with nothing left behind another account joins, and its own data does not close the gate", async () => {
  const f = await joined();
  await cancelled(f);
  assert.equal((await web(f)).ok, false, "the used invitation stays used");
  const email = `${randomUUID()}@example.com`;
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [f.contact, email]);
  const sent = await issue({ ...f, email }, false);
  assert.ok(!sent.activated);
  assert.equal((await web({ ...f, email, token: sent.token })).ok, true);
  const next = { ...f, email, user: await userOf(f.contact) };
  assert.notEqual(next.user, f.user);
  await leave.message(next);
  const now = await state(f.contact);
  assert.deepEqual([now.joined, now.inviteClosed, now.cancellations.length, now.left], [true, false, 1, ["message"]]);
  await cancelled(next);
  assert.equal((await state(f.contact)).inviteClosed, true);
});

test("PLT-77-AC9: a message that arrives after the cancellation stops an invitation already sent", async () => {
  const f = await joined();
  await cancelled(f);
  const email = `${randomUUID()}@example.com`;
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [f.contact, email]);
  const sent = await issue({ ...f, email }, false);
  assert.ok(!sent.activated);
  await leave.message(f);
  assert.deepEqual(await web({ ...f, email, token: sent.token }), { ok: false, error: "invalid", kind: "tenant" });
  assert.equal(await userOf(f.contact), null);
});

test("PLT-77-AC4: existing joins are backfilled only from what the rows prove", async () => {
  const known = await joined(), unknown = await joined();
  const file = readFileSync("supabase/migrations/20261231235400_plt77_join_records.sql", "utf8");
  const backfill = file.slice(file.indexOf("-- Existing joins:"), file.lastIndexOf("COMMIT;"));
  await withClient(async c => {
    await c.query("BEGIN");
    try {
      await c.query("DELETE FROM app.plt77_contact_joins");
      await c.query("UPDATE invitations SET status='revoked' WHERE contact_id=$1", [unknown.contact]);
      await c.query(backfill);
      const rows = (await c.query("SELECT contact_id::text,user_id::text,method,invitation_id::text FROM app.plt77_contact_joins WHERE contact_id=ANY($1::uuid[])",
        [[known.contact, unknown.contact]])).rows;
      assert.deepEqual(rows, [{ contact_id: known.contact, user_id: known.user, method: "email", invitation_id: known.id }]);
      assert.equal((await joinStateOn(c, ORG_ID, unknown.contact))?.method, "unknown");
    } finally { await c.query("ROLLBACK"); }
  });
});

test("PLT-77-AC2: a signed-in person cannot read the records or ask the gate", async () => {
  const f = await joined();
  for (const sql of ["SELECT 1 FROM app.plt77_contact_joins", "SELECT 1 FROM app.plt77_join_cancellations",
    `SELECT app.plt77_join_state('${ORG_ID}','${f.contact}')`, `SELECT app.plt77_reinvite_closed('${ORG_ID}','${f.contact}')`])
    await assert.rejects(tx(f.user, c => c.query(sql), requireOrgScope(staff)), (e: { cause?: { code?: string } }) => e.cause?.code === "42501", sql);
});
