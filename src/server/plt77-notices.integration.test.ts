// PLT-77 B3 (AC3): the LINE link and everything still waiting to be sent. A private disposable clone; HTTP is blocked.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { fixture, issue, line, setup, staff, type Fixture } from "./b005-s2b-test-fixture";
import { query, tx, withClient } from "./db";
import { ORG_ID } from "./ids";
import { detachContactOn, joinVersionOn } from "./join-cancel";
import { requireOrgScope } from "./org-guard";
import { cloneTestDatabase } from "./test-database-clone";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, cleanup: Awaited<ReturnType<typeof setup>>;
test.before(async () => { clone = await cloneTestDatabase(); cleanup = await setup(); });
test.after(async () => { try { await cleanup?.(); } finally { await clone?.cleanup(); } });

const one = async (sql: string, values: unknown[] = []) => (await query(sql, values)).rows[0];
const cancel = (contact: string) => tx(staff.userId, async c => detachContactOn(c, staff, {
  contactId: contact, version: (await joinVersionOn(c, staff, contact))!, reason: "Wrong person joined", idempotencyKey: randomUUID(),
}), requireOrgScope(staff));
const linkOf = (contact: string) => one(`SELECT l.id::text,l.status::text,l.unlinked_at IS NOT NULL ended,l.notification_opt_in opt,i.status identity,i.user_id::text "user"
  FROM line_account_links l JOIN app.b033_line_identities i ON i.id=l.login_identity_id WHERE l.contact_id=$1 ORDER BY l.created_at DESC LIMIT 1`, [contact]);
async function joinedByLine(kind: Fixture["kind"] = "tenant") {
  const f = await fixture(kind);
  assert.equal(await (await line(f)).run(), 200);
  return { ...f, link: await linkOf(f.contact) };
}

/** One waiting notice in every queue that can hold one for this contact. */
async function waiting(contact: string, lease: string, persona: "tenant" | "owner" | "vendor") {
  const vendor = persona === "vendor";
  const notice = async (key: string) => (await one(`INSERT INTO notifications(org_id,event_type,template_key,recipient_contact_id,lease_id,locale,related_table,related_id,dedupe_key)
    VALUES($1,$2,'fixture',$3,$4,'zh-TW',$5,$6,$7) RETURNING id::text`,
  [ORG_ID, vendor ? "dispatch_assigned" : "ticket_update", contact, vendor ? null : lease, vendor ? "repair_vendor_jobs" : null, vendor ? randomUUID() : null, `${key}:${randomUUID()}`])).id as string;
  const attempt = async (kind: string, source: string, key: string) => (await one(
    `INSERT INTO app.b028_delivery_attempts(org_id,source_kind,source_id,recipient_key,channel) VALUES($1,$2,$3,$4,'email') RETURNING id::text`, [ORG_ID, kind, source, key])).id as string;
  const pushed = await notice("push"), repair = await notice("repair"), rent = await notice("rent");
  const delivery = (await one(`INSERT INTO deliveries(org_id,notification_id,channel,recipient_contact_id) VALUES($1,$2,'line',$3) RETURNING id::text`, [ORG_ID, pushed, contact])).id as string;
  const channel = (await one("SELECT id FROM line_channels WHERE mode='platform_default' AND is_active")).id as string;
  const month = (await one("SELECT date_trunc('month',now())::date::text m")).m as string, claim = randomUUID();
  await query("INSERT INTO app.b033_org_push_budgets(line_channel_id,org_id,period_month,budget) VALUES($1,$2,$3,50) ON CONFLICT DO NOTHING", [channel, ORG_ID, month]);
  await query("INSERT INTO line_push_usage(line_channel_id,period_month) VALUES($1,$2) ON CONFLICT DO NOTHING", [channel, month]);
  await query("UPDATE app.b033_org_push_budgets SET reserved=reserved+1 WHERE line_channel_id=$1 AND org_id=$2 AND period_month=$3", [channel, ORG_ID, month]);
  await query("UPDATE line_push_usage SET reserved_count=reserved_count+1 WHERE line_channel_id=$1 AND period_month=$2", [channel, month]);
  await query(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,notification_deadline)
    VALUES($1,$2,$3,$4,$5,now()+interval '5 minutes')`, [claim, channel, ORG_ID, pushed, month]);
  const event = (await one(`INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id) VALUES($1,'tenant_joined','invitations',$2) RETURNING id::text`, [ORG_ID, randomUUID()])).id;
  const recipient = (await one(`INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,preference_key) VALUES($1,$2,$3,$4,'handoff_action') RETURNING id::text`,
    [ORG_ID, event, persona, contact])).id as string;
  const handoff = await attempt("b120_handoff", recipient, `handoff:${recipient}`);
  await query("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id,email_attempt_id,status) VALUES($1,$2,$3,'email')", [ORG_ID, recipient, handoff]);
  const attempts = [handoff, await attempt("line_notification", pushed, `contact:${contact}`)];
  if (!vendor) {
    attempts.push(await attempt("b028_event", randomUUID(), `${persona}:${contact}`));
    await query(`INSERT INTO app.b038_repair_pushes(notification_id,org_id,source_kind,source_id,ticket_id,version_id,persona,recipient_contact_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [repair, ORG_ID, persona === "tenant" ? "ticket_status" : "approval_requested", randomUUID(), randomUUID(),
      persona === "tenant" ? null : randomUUID(), persona, contact]);
  }
  if (persona === "tenant") {
    const invoice = await one("SELECT id,lease_id FROM invoices WHERE org_id=$1 ORDER BY id LIMIT 1", [ORG_ID]);
    const due = (await one(`INSERT INTO app.b010_source_events(org_id,lease_id,invoice_id,kind,occurrence_key,local_date)
      VALUES($1,$2,$3,'rent_due',$4,current_date) RETURNING id::text`, [ORG_ID, invoice.lease_id, invoice.id, randomUUID()])).id;
    await query(`INSERT INTO app.b037_rent_push_claims(org_id,event_id,kind,version,recipient_contact_id,reminder_offset,lease_id,notification_id)
      VALUES($1,$2,'rent_due',1,$3,-3,$4,$5)`, [ORG_ID, due, contact, invoice.lease_id, rent]);
    await query("INSERT INTO app.b028_recipient_claims(org_id,event_id,contact_id,channel) VALUES($1,$2,$3,'email')", [ORG_ID, due, contact]);
  }
  return { notices: [pushed, repair, rent], attempts, delivery, claim, channel, month, recipient };
}
type Waiting = Awaited<ReturnType<typeof waiting>>;
const states = async (w: Waiting, contact: string) => ({
  notices: (await query("SELECT status::text s FROM notifications WHERE id=ANY($1::uuid[]) ORDER BY 1", [w.notices])).rows.map(r => r.s),
  attempts: (await query("SELECT status s,failure_code c FROM app.b028_delivery_attempts WHERE id=ANY($1::uuid[])", [w.attempts])).rows.map(r => [r.s, r.c].join()),
  delivery: (await one("SELECT status::text s FROM deliveries WHERE id=$1", [w.delivery])).s,
  push: (await one("SELECT status s FROM app.b033_push_reservations WHERE claim_id=$1", [w.claim])).s,
  handoff: (await one("SELECT status s FROM app.b120_handoff_deliveries WHERE recipient_id=$1", [w.recipient])).s,
  repair: (await query("SELECT state s,outcome o FROM app.b038_repair_pushes WHERE recipient_contact_id=$1", [contact])).rows.map(r => [r.s, r.o].join()),
  rent: (await query("SELECT state s,reason r FROM app.b037_rent_push_claims WHERE recipient_contact_id=$1", [contact])).rows.map(r => [r.s, r.r].join()),
  reminder: (await query("SELECT state s FROM app.b028_recipient_claims WHERE contact_id=$1", [contact])).rows.map(r => r.s),
});
const reserved = async (w: Waiting) => (await one(`SELECT b.reserved::int b,u.reserved_count::int u FROM app.b033_org_push_budgets b JOIN line_push_usage u USING(line_channel_id,period_month)
  WHERE b.line_channel_id=$1 AND b.org_id=$2 AND b.period_month=$3`, [w.channel, ORG_ID, w.month]));

test("PLT-77-AC3: this contact's LINE link ends, the LINE login stays, and the right person can join by LINE", async () => {
  const f = await joinedByLine();
  assert.deepEqual([f.link.status, f.link.ended, f.link.opt, f.link.identity], ["linked", false, true, "linked"]);
  const result = await cancel(f.contact);
  assert.equal(result.inviteClosed, false);
  assert.deepEqual(await linkOf(f.contact), { ...f.link, status: "unlinked", ended: true, opt: false });
  assert.equal((await one("SELECT count(*)::int n FROM app.b137_line_recipients WHERE link_id=$1", [f.link.id])).n, 0);
  assert.deepEqual(await one("SELECT actor_user_id::text actor,reason FROM audit_log WHERE event_type='line_unlink' AND row_id=$1", [f.link.id]),
    { actor: staff.userId, reason: "join_cancelled" });

  // Another person, another LINE account, the same contact.
  const again = await issue(f);
  assert.ok(!again.activated);
  const { token } = again;
  const email = `right-${randomUUID()}@local.test`;
  await query("UPDATE contacts SET email=$2 WHERE id=$1", [f.contact, email]);
  await query("UPDATE invitations SET email=$2 WHERE contact_id=$1 AND status='pending'", [f.contact, email]);
  assert.equal(await (await line({ ...f, token, email })).run(), 200);
  const next = await linkOf(f.contact);
  assert.equal(next.status, "linked");
  assert.notEqual(next.user, f.link.user);
});

test("PLT-77-AC3: the helper's group link of this tenant ends in the same step, someone else's stays", async () => {
  // One waiting and one linked setup are the most the whole database holds.
  const f = await joinedByLine(), other = await joinedByLine();
  const group = async (who: typeof f, linked: boolean) => (await one(`INSERT INTO app.helper_group_setups(org_id,lease_id,line_channel_id,line_identity_id,phrase_hash,expires_at,used_at,group_hash)
    SELECT l.org_id,$2,l.line_channel_id,l.login_identity_id,$3,now()+interval '1 day',CASE WHEN $4 THEN now() END,CASE WHEN $4 THEN $3 END
      FROM line_account_links l WHERE l.id=$1 RETURNING id::text`, [who.link.id, who.lease, randomBytes(32).toString("hex"), linked])).id as string;
  const ended = async (id: string) => (await one("SELECT ended_at IS NOT NULL e FROM app.helper_group_setups WHERE id=$1", [id])).e;
  const mine = await group(f, true), theirs = await group(other, false);
  // The helper holds the row and may still need the lease: the cancel gives up at once and changes nothing.
  await withClient(async c => {
    await c.query("BEGIN");
    try {
      await c.query("SELECT 1 FROM app.helper_group_setups WHERE id=$1 FOR UPDATE", [mine]);
      const asked = Date.now();
      await assert.rejects(cancel(f.contact), (e: { cause?: { code?: string } }) => e.cause?.code === "55P03");
      assert.ok(Date.now() - asked < 2500, "refused at once, not after the 3 seconds a lock may take");
      await c.query("INSERT INTO app.helper_urgent_items(org_id,lease_id,setup_id,word) VALUES($1,$2,$3,'漏水')", [ORG_ID, f.lease, mine]);
      await c.query("COMMIT");
    } catch (error) { await c.query("ROLLBACK"); throw error; }
  });
  assert.deepEqual([(await linkOf(f.contact)).status, await ended(mine)], ["linked", false]);
  await cancel(f.contact);
  assert.deepEqual([await ended(mine), await ended(theirs)], [true, false]);
  await cancel(other.contact);
  assert.equal(await ended(theirs), true, "a phrase nobody used yet");
});

test("PLT-77-AC3: a half-finished LINE join of this contact cannot be completed afterwards", async () => {
  const f = await joinedByLine();
  const flow = (await one(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,org_id,contact_id,user_id)
    SELECT $1,'bind',line_channel_id,'tenant',$1,$1,now()+interval '10 minutes',org_id,contact_id,$3 FROM line_account_links WHERE id=$2 RETURNING id::text`,
  [randomBytes(32).toString("hex"), f.link.id, f.link.user])).id;
  await cancel(f.contact);
  assert.equal((await one("SELECT consumed_at IS NOT NULL done FROM app.b033_line_flows WHERE id=$1", [flow])).done, true);
});

test("PLT-77-AC3: every waiting notice for this contact is dropped, a sent one and other people's stay", async () => {
  for (const kind of ["tenant", "owner"] as const) {
    const f = await joinedByLine(kind), other = await joinedByLine(kind);
    const mine = await waiting(f.contact, f.lease, kind), theirs = await waiting(other.contact, other.lease, kind);
    const sent = (await one(`INSERT INTO notifications(org_id,event_type,template_key,recipient_contact_id,lease_id,locale,status)
      VALUES($1,'ticket_update','fixture',$2,$3,'zh-TW','succeeded') RETURNING id::text`, [ORG_ID, f.contact, f.lease])).id;
    await query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action) VALUES($1,$2,$3,false),($1,$2,$4,false)", [ORG_ID, kind, f.contact, other.contact]);
    const before = await states(theirs, other.contact), held = await reserved(mine);
    await cancel(f.contact);
    const tenant = kind === "tenant";
    assert.deepEqual(await states(mine, f.contact), {
      notices: ["cancelled", "cancelled", "cancelled"], attempts: ["failed,join_cancelled", "failed,join_cancelled", "failed,join_cancelled"],
      delivery: "skipped", push: "released", handoff: "suppressed", repair: ["done,withheld"],
      rent: tenant ? ["suppressed,join_cancelled"] : [], reminder: tenant ? ["skipped"] : [],
    });
    assert.deepEqual(await reserved(mine), { b: held.b - 1, u: held.u - 1 });
    assert.deepEqual(await states(theirs, other.contact), before);
    assert.equal((await one("SELECT status::text s FROM notifications WHERE id=$1", [sent])).s, "succeeded");
    // The switches were the first person's; the next one starts with the usual ones.
    assert.deepEqual((await query("SELECT contact_id::text c FROM app.b120_handoff_preferences WHERE contact_id=ANY($1::uuid[])", [[f.contact, other.contact]])).rows, [{ c: other.contact }]);
  }
});

test("PLT-77-AC3: a contact that is also a vendor keeps its vendor link and vendor notices", async () => {
  const f = await joinedByLine();
  await query("UPDATE contacts SET is_vendor=true WHERE id=$1", [f.contact]);
  const w = await waiting(f.contact, f.lease, "vendor");
  const before = await states(w, f.contact);
  await cancel(f.contact);
  assert.deepEqual(await states(w, f.contact), before);
  assert.equal((await linkOf(f.contact)).status, "unlinked");
});

test("PLT-77-AC3: if a notice cannot be dropped, the access is not cut either", async () => {
  const f = await joinedByLine(), w = await waiting(f.contact, f.lease, "tenant");
  const before = await states(w, f.contact);
  await query(`CREATE FUNCTION app.plt77_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture stop'; END $$`);
  await query("CREATE TRIGGER plt77_test_fail BEFORE UPDATE ON app.b033_push_reservations FOR EACH ROW EXECUTE FUNCTION app.plt77_test_fail()");
  try {
    await assert.rejects(cancel(f.contact), (e: { cause?: { code?: string } }) => e.cause?.code === "P0001");
  } finally {
    await query("DROP TRIGGER plt77_test_fail ON app.b033_push_reservations");
    await query("DROP FUNCTION app.plt77_test_fail()");
  }
  assert.deepEqual(await linkOf(f.contact), f.link);
  assert.deepEqual(await states(w, f.contact), before);
  assert.equal((await one("SELECT user_id::text u FROM contacts WHERE id=$1", [f.contact])).u, f.link.user);
  assert.equal((await one("SELECT count(*)::int n FROM app.plt77_join_cancellations WHERE contact_id=$1", [f.contact])).n, 0);
});

test("PLT-77-AC3: a notice a sender holds right now does not hold up the cancel, and cannot reach the next person", async () => {
  const f = await joinedByLine(), w = await waiting(f.contact, f.lease, "tenant");
  await withClient(async held => {
    await held.query("BEGIN");
    try {
      await held.query("SELECT 1 FROM app.b037_rent_push_claims WHERE recipient_contact_id=$1 FOR UPDATE", [f.contact]);
      await cancel(f.contact);
    } finally { await held.query("ROLLBACK"); }
  });
  assert.deepEqual((await states(w, f.contact)).rent, ["claimed,"]);
  // The sender's own check: the contact's account is no longer the one the notice was made for.
  assert.equal((await linkOf(f.contact)).status, "unlinked");
});
