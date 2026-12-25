// MGT-160-AC10. Disposable DB only. setup blocks outbound HTTP.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { describeInviteForPage } from "./auth";
import { blocked, fixture, issue, line, pid, setup, staff, web, type Fixture } from "./b005-s2b-test-fixture";
import { query, withClient } from "./db";
import { FlowError } from "./errors";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { inviteCardV3 } from "./invite-card";
import { inviteJoinViewOn, lineTransaction } from "./line/login-link";
import { LineError } from "./line/login-token";
import { lineInviteEntry } from "./line/tenant-entry";
import { updateOwner } from "./portfolio";
import { hashInviteToken, issuePortalInvite, lockPortalContact, newInviteToken } from "./portal-invite";
import { portalResendControl } from "./portal-resend";
import { ownerEditor } from "./queries";
import { ownerInviteState } from "./owner-invite-state";
import { directoryContactEditView, editDirectoryContact } from "./tenant-directory-edit";
import { insertTestAuthSession } from "./test-auth-session";

let cleanup: () => Promise<void>;
test.before(async () => { cleanup = await setup(); });
test.after(async () => { await cleanup?.(); });

const address = () => `${randomUUID()}@example.test`;
const edit = (email: string, phone = "", propertyIds: string[] = []) => ({ name: "Owner", email, phone, propertyIds });
const card = (f: Fixture) => inviteCardV3(staff, { kind: "owner", contactId: f.contact });

async function withFeature(key: "INVITE_RESEND_RESULTS" | "tenant_directory_edit", run: () => Promise<void>) {
  const prior = (await query(`SELECT value::text, (SELECT feature_flags::text FROM organizations WHERE id=$2) AS flags
      FROM platform_settings WHERE key=$1`, [key, ORG_ID])).rows[0];
  try {
    await query("UPDATE platform_settings SET value=$2::jsonb WHERE key=$1", [key, JSON.stringify({enabled:true, allowed_org_ids:[ORG_ID]})]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($1::text,true) WHERE id=$2", [key, ORG_ID]);
    await run();
  } finally {
    await query("UPDATE platform_settings SET value=$2::jsonb WHERE key=$1", [key, prior.value]);
    await query("UPDATE organizations SET feature_flags=$1::jsonb WHERE id=$2", [prior.flags, ORG_ID]);
  }
}

async function state(f: Fixture) {
  return (await query(`SELECT i.status, c.email::text, c.phone_e164, c.user_id,
      EXISTS (SELECT 1 FROM portal_invite_secrets s WHERE s.invitation_id=i.id) AS secret,
      (SELECT count(*)::int FROM audit_log a WHERE a.org_id=i.org_id AND a.table_name='invitations'
        AND a.row_id=i.id::text AND a.reason='owner_contact_corrected' AND a.actor_user_id=$3
        AND a.occurred_at IS NOT NULL AND a.old_row->>'status'='pending' AND a.new_row->>'status'='revoked'
        AND NOT (a.new_row ? 'code_hash' OR a.old_row ? 'code_hash')
        AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY[i.email::text, c.email::text, i.phone_e164, c.phone_e164]) d(value)
          WHERE d.value IS NOT NULL AND (strpos(a.old_row::text,d.value)>0 OR strpos(a.new_row::text,d.value)>0))) AS withdrawals
    FROM invitations i JOIN contacts c ON c.id=i.contact_id AND c.org_id=i.org_id
    WHERE i.org_id=$1 AND i.id=$2`, [ORG_ID, f.id, staff.userId])).rows[0];
}

test("MGT-160-AC10 Email correction kills the link, QR and started LINE joins for all properties", async () => {
  const f = await fixture("owner"), email = address();
  // New properties: one that already has an owner refuses a second (errors.ownerReplace).
  const properties = (await query<{ id: string }>(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    SELECT $1,'Synthetic '||n,'TW','TWD','Asia/Taipei' FROM generate_series(1,2) n RETURNING id::text`, [ORG_ID])).rows.map(p => p.id);
  assert.equal(properties.length, 2);
  await updateOwner(staff, f.contact, edit(f.email, "", properties));
  assert.equal((await card(f))?.state, "pending");
  const handoff = await line(f), verified = await line(f), opened = await line(f);
  const started = await handoff.start();
  await verified.callback(await verified.start());
  assert.equal((await ownerInviteState(staff, f.contact))?.open, true);
  await updateOwner(staff, f.contact, edit(email, "", properties));
  const after = await state(f);
  assert.equal(after.withdrawals, 1);
  assert.equal(after.secret, false);
  assert.equal(after.email, email);
  assert.equal(after.user_id, null);
  assert.deepEqual(await describeInviteForPage(f.token), { view: { state: "revoked", kind: "owner" }, page: null });
  assert.deepEqual(await web(f), { ok: false, error: "revoked", kind: "owner" });
  assert.equal(await lineInviteEntry(f.token), null);
  const refused = (error: unknown) => error instanceof LineError && error.status === 404;
  await assert.rejects(line(f), refused);
  await assert.rejects(opened.start(), refused);
  await assert.rejects(handoff.callback(started), refused);
  assert.equal(await verified.run(true), 404);
  assert.deepEqual(await lineTransaction(c => inviteJoinViewOn(c, verified.flow, verified.proof)), { lineJoin: true, joinDead: true });
  assert.equal((await state(f)).user_id, null);
  assert.deepEqual(await card(f), { state: "none", lapsed: true });
  const editor = await ownerEditor(staff, f.contact);
  assert.equal((await ownerInviteState(staff, f.contact))?.withdrawn, true);
  assert.equal(editor?.invitePending, false);
  assert.deepEqual(editor?.propertyIds.sort(), properties.sort());
  await updateOwner(staff, f.contact, edit(email));
  assert.equal((await ownerInviteState(staff, f.contact))?.withdrawn, true);
  const next = await issue(f, false);
  assert.ok(!next.activated && next.email === email && next.token !== f.token);
  assert.equal((await ownerInviteState(staff, f.contact))?.withdrawn, false);
  assert.equal((await web({ ...f, token: next.token })).ok, true);
  assert.equal((await state(f)).status, "revoked");
});

test("MGT-160-AC10 first fills, formatting, casing and name changes preserve the original secret", async () => {
  const f = await fixture("owner");
  await query("UPDATE contacts SET email=NULL WHERE id=$1", [f.contact]);
  await query("UPDATE invitations SET email=NULL WHERE id=$1", [f.id]);
  await updateOwner(staff, f.contact, edit("", "0900-000-201"));
  await updateOwner(staff, f.contact, edit(f.email, "+886 900-000-201"));
  await updateOwner(staff, f.contact, { ...edit(" " + f.email.toUpperCase() + " ", "0900 000 201"), name: "Edited" });
  const before = await state(f);
  assert.equal(before.status, "pending");
  assert.equal(before.secret, true);
  assert.equal(before.withdrawals, 0);
  await updateOwner(staff, f.contact, edit(f.email, "0900-000-210"));
  assert.equal((await state(f)).status, "revoked");
  assert.equal((await state(f)).withdrawals, 1);
  assert.equal((await web(f)).ok, false);
  const next = await issue(f, false);
  assert.ok(!next.activated);
  // Spec-Change: PLT-74-AC2, an owner joins with LINE like a tenant.
  assert.equal(await (await line({ ...f, token: next.token })).run(), 200);
});

test("MGT-160-AC10 a failed property save rolls back the correction, withdrawal, audit and secret removal", async () => {
  const f = await fixture("owner");
  const before = await state(f);
  await assert.rejects(updateOwner(staff, f.contact, edit(address(), "", [randomUUID()])));
  assert.deepEqual(await state(f), before);
  assert.equal((await web(f)).ok, true);
});

test("MGT-160-AC10 another company's admin and staff without props.edit cannot withdraw", async () => {
  const f = await fixture("owner");
  const before = await state(f);
  for (const actor of [
    { ...staff, orgId: ORG2_ID, liveOrgId: ORG2_ID, userId: USERS.coastAdmin },
    { ...staff, userId: USERS.accountant, role: "accountant" as const },
  ]) {
    actor.sessionId = await withClient(c => insertTestAuthSession(c, actor.userId));
    await assert.rejects(updateOwner(actor, f.contact, edit(address())), (e: unknown) =>
      e instanceof FlowError && e.key === (actor.role === "accountant" ? "errors.forbidden" : "errors.notFound"));
    assert.deepEqual(await state(f), before);
  }
});

test("MGT-160-AC10 a joined owner with a residual pending link keeps both login and link", async () => {
  const f = await fixture("owner");
  assert.ok((await web(f)).ok);
  const id = (await query(`INSERT INTO invitations(org_id, kind, contact_id, email, code_hash, invited_by)
    VALUES ($1,'owner',$2,$3,$4,$5) RETURNING id`, [ORG_ID, f.contact, f.email, hashInviteToken(newInviteToken()), staff.userId])).rows[0].id;
  const pending = { ...f, id };
  const before = await state(pending);
  assert.ok(before.user_id);
  assert.equal((await ownerInviteState(staff, f.contact))?.open, false);
  assert.deepEqual(await updateOwner(staff, f.contact, edit(address())), { withdrawn: false });
  const after = await state(pending);
  assert.equal(after.user_id, before.user_id);
  assert.equal(after.status, "pending");
  assert.equal(after.withdrawals, 0);
});

test("MGT-160-AC10 a manager can correct the phone and see the notice while legacy resend is enabled", async () => {
  await withFeature("INVITE_RESEND_RESULTS", async () => {
    const manager = { ...staff, role: "manager" as const, userId: USERS.manager,
      sessionId: await withClient(c => insertTestAuthSession(c, USERS.manager)) };
    const f = await fixture("owner");
    await updateOwner(manager, f.contact, edit(f.email, "0900-000-201"));
    assert.equal((await portalResendControl(manager, f.contact, "owner"))?.id, f.id);
    await updateOwner(manager, f.contact, edit(f.email, "0900-000-210"));
    assert.equal(await portalResendControl(manager, f.contact, "owner"), null);
    assert.equal((await ownerInviteState(manager, f.contact))?.withdrawn, true);
    assert.deepEqual(await card(f), { state: "none", lapsed: true });
  });
});

test("MGT-160-AC10 shared directory contact is all-or-nothing under contention and retry", async () => {
  await withFeature("tenant_directory_edit", async () => {
    const f = await fixture("owner");
    await query("UPDATE contacts SET is_tenant=true WHERE id=$1", [f.contact]);
    const view = await directoryContactEditView(staff, f.contact);
    assert.ok(view.state === "enabled" && view.isOwner);
    const intent = { requestId: randomUUID(), contactId: f.contact, expected: view.expected, name: view.name, email: address(), phone: "" };
    const before = await state(f);
    await withClient(async observer => {
      await observer.query("BEGIN");
      try {
        await lockPortalContact(observer, f.contact);
        assert.deepEqual(await editDirectoryContact(staff, intent), { status: "busy" });
        assert.deepEqual(await state(f), before);
      } finally { await observer.query("ROLLBACK"); }
    });
    const result = await editDirectoryContact(staff, intent);
    assert.ok(result.status === "recorded" && result.outcome === "changed");
    assert.equal((await state(f)).withdrawals, 1);
    assert.equal((await state(f)).email, intent.email);
    const next = await issue(f, false);
    assert.ok(!next.activated);
    assert.deepEqual(await editDirectoryContact(staff, intent), result);
    assert.equal((await web({ ...f, token: next.token })).ok, true);
  });
});

// Spec-Change: 07-brand/brand-3.0-1113/stories.md — MGT-177-AC9 covers a tenant correction through the shared owner edit.
test("MGT-160-AC10 / MGT-177-AC9 keep expired links and withdraw a shared contact's live tenant link", async () => {
  const expired = await fixture("owner"), elsewhere = await fixture("tenant");
  await query("UPDATE invitations SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [expired.id]);
  await query("UPDATE contacts SET is_owner=true WHERE id=$1", [elsewhere.contact]);
  for (const f of [expired, elsewhere]) {
    assert.equal((await ownerInviteState(staff, f.contact))?.open, f === elsewhere);
    await updateOwner(staff, f.contact, edit(address()));
    assert.equal((await state(f)).status, f === elsewhere ? "revoked" : "pending");
    assert.equal((await ownerInviteState(staff, f.contact))?.withdrawn, false);
  }
});

test("MGT-177-AC9 owner correction updates a shared tenant login and leaves a notice without directory editing",async()=>{
  const before=`${randomUUID()}@example.com`, after=`${randomUUID()}@example.com`, contact=randomUUID();
  const user=(await query("SELECT app.provision_portal_user($1,'Fixture',NULL) AS id",[before])).rows[0].id;
  const lease=(await query("SELECT lease_id FROM lease_parties WHERE org_id=$1 AND role='primary' LIMIT 1",[ORG_ID])).rows[0].lease_id;
  await query(`INSERT INTO contacts(id,org_id,is_owner,is_tenant,display_name,email,user_id)
    VALUES($1,$2,true,true,'Fixture',$3,$4)`,[contact,ORG_ID,before,user]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')",[ORG_ID,lease,contact]);
  const invite=await issuePortalInvite(staff,{kind:"tenant",contactId:contact,pageId:lease,leaseId:lease},"https://example.com");
  assert.ok(!invite.activated);
  const id=(await query("SELECT id FROM invitations WHERE contact_id=$1 AND status='pending'",[contact])).rows[0].id;
  const f:Fixture={contact,lease,id,email:before,token:invite.token,kind:"tenant"};
  await assert.rejects(updateOwner(staff,f.contact,edit(after,"",[randomUUID()])));
  assert.equal((await state(f)).status,"pending");
  assert.ok((await query("SELECT 1 FROM auth.users u JOIN profiles p USING(id) WHERE u.id=$1 AND u.email=$2 AND p.email=$2",
    [user,before])).rowCount);
  assert.deepEqual(await updateOwner(staff,f.contact,edit(after)),{withdrawn:true,tenant:true});
  assert.ok((await query(`SELECT 1 FROM auth.users u JOIN profiles p USING(id) JOIN contacts c ON c.user_id=u.id
    JOIN invitations i ON i.contact_id=c.id WHERE u.id=$1 AND u.email=$2 AND p.email=$2 AND c.email=$2
      AND i.id=$3 AND i.status='revoked'`,[user,after,f.id])).rowCount);
  const view=await directoryContactEditView(staff,f.contact,"v3");
  assert.ok(view.state==="notice" && view.withdrawn && view.inviteHref===`/m/leases/${f.lease}`);
  const next=await issue(f,false);
  assert.ok(!next.activated && next.email===after && (await web({...f,token:next.token})).ok);
  assert.equal((await state(f)).user_id,user);
});

for (const mode of ["web", "LINE"] as const) for (const first of ["join", "correction"] as const) {
  test(`MGT-160-AC10 ${mode} race, ${first} locks first`, async () => {
    const f = await fixture("owner"), email = address();
    const flow = mode === "LINE" ? await line(f) : null;
    const join = async () => flow ? await flow.run() === 200 : (await web(f)).ok;
    // A join with LINE first asks, in a short transaction, whether the account needs a code. It is held where it makes the account.
    const byLine = mode === "LINE" && first === "join";
    const save = () => updateOwner(staff, f.contact, edit(email));
    await withClient(async observer => {
      await observer.query("BEGIN");
      const tasks: Promise<unknown>[] = [];
      try {
        await observer.query(byLine ? "LOCK TABLE auth.users IN SHARE MODE" : "SELECT id FROM contacts WHERE id=$1 FOR NO KEY UPDATE", byLine ? [] : [f.contact]);
        const a = first === "join" ? join() : save();
        tasks.push(a);
        const holder = await blocked(await pid(observer), byLine ? /INSERT INTO auth.users|app.provision_portal_user/ : /FROM contacts/);
        const b = first === "join" ? save() : join();
        tasks.push(b);
        await blocked(holder, /pg_advisory_xact_lock/);
        await observer.query("COMMIT");
        const results = await Promise.all([a, b]);
        assert.equal(results[first === "join" ? 0 : 1], first === "join");
      } finally {
        await observer.query("ROLLBACK");
        await Promise.allSettled(tasks);
      }
    });
    const after = await state(f);
    assert.equal(after.email, email);
    assert.equal(after.status, first === "join" ? "accepted" : "revoked");
    assert.equal(Boolean(after.user_id), first === "join");
    assert.equal(after.withdrawals, first === "join" ? 0 : 1);
    if (first === "join") {
      await updateOwner(staff, f.contact, edit(address()));
      assert.equal((await state(f)).user_id, after.user_id);
      assert.equal((await ownerInviteState(staff, f.contact))?.withdrawn, false);
    }
  });
}
