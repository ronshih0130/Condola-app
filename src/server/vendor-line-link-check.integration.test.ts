import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { recordProxyAcceptance } from "./b119-vendor-acceptance";
import { ORG_ID, ORG2_ID } from "./ids";
import { admin, asIfOpen, confirmed, cutOff, cutOffAfterRequest, db, finishAndReopen, LATE1, LATE2, line, lineNowWorld, linkIs, linkIsWell, lost, nextRun,
  note, NOT_SENT, ON, onItsWay, orgFlags, propose, repair, respond, row, rows, run, sentence, setPlatform, settled, staffPhone, tenant, toTenant, toVendor, UNSURE, type Repair } from "./test-line-now";
import { cancelVendorLine, vendorPage } from "./line/vendor-staff";
import { approveVendorSharing, loadVendorDispatch } from "./vendor-repair";

// VEN-33: nothing goes out to a vendor while the company's vendor_link isn't in effect, because the link in the message wouldn't open.
// One check at the moment of sending, for LINE and Email. And PLT-55-AC16a: staff read when a vendor doesn't know the confirmed time.
lineNowWorld();
const origin = "https://staging.condola.app";
/** The three ways in which vendor_link isn't in effect. */
const OFF: [string, () => Promise<unknown>][] = [
  ["the company's switch is off", () => orgFlags({ vendor_link: false })],
  ["our switch is off", () => setPlatform("vendor_link", { ...ON, enabled: false })],
  ["the company isn't on the list", () => setPlatform("vendor_link", { enabled: true, allowed_org_ids: [ORG2_ID] })],
];
const linkOn = async () => { await orgFlags({ vendor_link: true }); await setPlatform("vendor_link", ON); };
test.afterEach(linkOn);
const timeLine = (lead: string, r: Repair) => `${lead}請直接告知${r.vendorName}到場時間已確認。`;
const jobMessage = async (r: Repair, who = admin) => (await loadVendorDispatch(who, r.ticket, origin))?.job?.lineMessage;
/** A new job as staff give it: the vendor's link is approved in the page. */
async function newJob(work: (save: () => Promise<unknown>) => Promise<unknown> = save => save()) {
  const r = await repair({ shared: false, accepted: false });
  await work(async () => { await approveVendorSharing(admin, r.ticket, r.job, { description: "廚房水龍頭漏水", attachmentIds: [] }); await settled(); });
  return r;
}
/** The tenant accepts the vendor's time, so the vendor is to be told. */
async function timeAccepted(before: () => Promise<unknown> = async () => {}, start = LATE1) {
  const r = await repair(), id = await cutOff(() => propose(r, start));
  await settled();
  line.pushes = [];
  await before();
  await respond(r, id, "accepted");
  await settled();
  return r;
}

test("vendor_link in effect: the vendor gets the new job and the confirmed time, and staff read no line about it", async () => {
  const job = await newJob();
  assert.equal(toVendor(job).length, 1);
  assert.equal(await jobMessage(job), "sent");
  const visit = await timeAccepted();
  assert.deepEqual(toVendor(visit).map(sentence), [await confirmed(LATE1)]);
  assert.equal(await note.confirmed(visit), undefined);
});

for (const [name, off] of OFF) test(`${name}: nothing goes to the vendor, staff read the line, and it goes out once the link opens again`, async () => {
  const r = await timeAccepted(off);
  assert.deepEqual(toVendor(r), []);
  assert.deepEqual(await rows({ ticket: r.ticket }, "vendor"), ["vendor_time_confirmed:pending"]);
  assert.equal(await note.confirmed(r), timeLine(NOT_SENT, r));
  assert.equal(await note.confirmed(r, { ...admin, locale: "en" }), `The LINE message wasn't sent. Please tell ${r.vendorName} directly that the visit time is confirmed.`);
  await nextRun({ ticket: r.ticket });
  assert.deepEqual(toVendor(r), [], "the next run doesn't send it either");
  await linkOn();
  await nextRun({ ticket: r.ticket });
  assert.deepEqual(toVendor(r).map(sentence), [await confirmed(LATE1)]);
  assert.equal(await note.confirmed(r), undefined, "sent after all");
});

test("the tenant's messages about the same repair don't depend on vendor_link", async () => {
  const r = await repair();
  await cutOff(() => propose(r, LATE1));
  await orgFlags({ vendor_link: false });
  await run();
  assert.deepEqual([toTenant().length, toVendor(r).length], [1, 0]);
});

test("switched off between writing and sending: a new job that waits isn't sent, and the page doesn't say it was", async () => {
  const r = await newJob(cutOff);
  assert.deepEqual(await rows({ ticket: r.ticket }, "vendor"), ["dispatch_assigned:pending"]);
  await orgFlags({ vendor_link: false });
  await run();
  assert.deepEqual(toVendor(r), []);
  assert.equal((await row({ ticket: r.ticket }, "vendor")).held_reason, "switch");
  await linkOn();
  assert.equal(await jobMessage(r), "refused", "not sent yet: staff send the link");
  await nextRun({ ticket: r.ticket });
  assert.equal(toVendor(r).length, 1);
  assert.equal(await jobMessage(r), "sent");
});

test("switched off after LINE was asked and didn't answer: it isn't asked again, and staff read that it is unclear", async () => {
  const r = await repair(), id = await cutOff(() => propose(r, LATE1));
  await cutOffAfterRequest(() => respond(r, id, "accepted"));
  assert.equal(toVendor(r).length, 1);
  await orgFlags({ vendor_link: false });
  await nextRun({ ticket: r.ticket });
  assert.equal(toVendor(r).length, 1);
  assert.equal(await note.confirmed(r), timeLine(UNSURE, r));
});

/** One open message of each kind for a vendor, as a sender finds it. */
const KINDS: [string, () => Promise<Repair>][] = [
  ["dispatch_assigned", () => newJob(cutOff)],
  ["vendor_time_confirmed", async () => { const r = await repair(), id = await cutOff(() => propose(r, LATE1)); await cutOff(() => respond(r, id, "accepted")); return r; }],
  ["vendor_case_reopened", async () => {
    const r = await repair();
    await finishAndReopen(r);
    await asIfOpen((await db.query("SELECT source_id FROM app.b120_handoff_events WHERE ticket_id=$1 AND kind='vendor_case_reopened'", [r.ticket])).rows[0].source_id);
    return r;
  }],
  ["vendor_acceptance_recorded", async () => {
    await setPlatform("vendor_proxy_acceptance", ON); await orgFlags({ vendor_proxy_acceptance: true });
    const r = await repair({ accepted: false });
    await cutOff(() => recordProxyAcceptance(admin, { ticketId: r.ticket, jobId: r.job, requestId: randomUUID(), source: "phone", agreedOn: null, note: null }));
    return r;
  }],
];
for (const [kind, make] of KINDS) test(`${kind}: the check stands before LINE and before Email, also for an Email that is already waiting`, async () => {
  const r = await make();
  await db.query("UPDATE contacts SET email='vendor@example.invalid' WHERE id=$1", [r.vendor]);
  const message = (await db.query(`SELECT h.id,d.claim_id FROM app.b120_handoff_events e JOIN app.b120_handoff_recipients h ON h.event_id=e.id
    JOIN app.b120_handoff_deliveries d ON d.recipient_id=h.id WHERE e.ticket_id=$1 AND e.kind=$2 AND h.persona='vendor'`, [r.ticket, kind])).rows[0];
  const may = async () => (await db.query(`SELECT set_config('app.active_org_id',$1,false),app.b120_authorized($1::uuid,$2,true) AS email,app.b120_line_authorized($1::uuid,$2,$3,true) AS line`,
    [ORG_ID, message.id, message.claim_id])).rows.map(({ email, line }) => ({ email, line }))[0];
  try {
    assert.deepEqual(await may(), { email: true, line: true });
    for (const [name, off] of OFF) { await off(); assert.deepEqual(await may(), { email: false, line: false }, name); await linkOn(); }
    // The bell isn't sent, and is read without the switch.
    await orgFlags({ vendor_link: false });
    assert.equal((await db.query("SELECT app.b120_recipient_current($1,$2,true,false) AS bell", [ORG_ID, message.id])).rows[0].bell, true);
    const email = async () => (await db.query("SELECT app.b120_email($1,$2,true,'line_unavailable') AS id", [ORG_ID, message.id])).rows[0].id as string | null;
    assert.equal(await email(), null, "no Email is filed");
    await linkOn();
    const filed = await email();
    // Of these four only the recorded acceptance has an Email of its own. The others are for LINE, and their Email isn't filed at all.
    if (kind !== "vendor_acceptance_recorded") return assert.equal(filed, null);
    assert.ok(filed);
    await db.query("BEGIN");
    try {
      const token = (await db.query("SELECT * FROM app.b028_delivery_claim($1,'email',100,120)", [ORG_ID])).rows.find(claim => claim.attempt_id === filed)?.token;
      assert.ok(token);
      const start = async () => (await db.query("SELECT app.b120_email_start($1,$2,$3,true) AS mail", [ORG_ID, filed, token])).rows[0].mail;
      await orgFlags({ vendor_link: false });
      assert.equal(await start(), null, "switched off while the Email waited");
      await linkOn();
      assert.ok(await start());
    } finally { await db.query("ROLLBACK"); }
  } finally {
    await db.query("SELECT set_config('app.active_org_id','',false)");
    await db.query("DELETE FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff'").catch(() => {});
    await db.query("UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='test',email_attempt_id=NULL WHERE claim_id=$1", [message.claim_id]);
  }
});

test("reopened while vendor_link is off: staff read the line", async () => {
  const r = await repair();
  await finishAndReopen(r);
  await orgFlags({ vendor_link: false });
  assert.deepEqual(await note.reopened(r), [`${NOT_SENT}請直接告知${r.vendorName}本案已重開。`]);
});

test("PLT-55-AC16a: the vendor's line about the confirmed time, until the visit begins, changes or goes to somebody else", async t => {
  t.mock.method(console, "warn", () => {});
  line.answer = () => 400;
  const r = await timeAccepted();
  assert.equal(await note.confirmed(r), timeLine(NOT_SENT, r));
  assert.equal(await note.visit(r), undefined, "the tenant agreed themselves");
  for (const who of [tenant, { ...tenant, kind: "owner" as const }]) assert.equal(await note.confirmed(r, who), undefined, who.kind);
  // Another time: the old line goes with the old time.
  await cutOff(() => propose(r, LATE2));
  assert.equal(await note.confirmed(r), undefined);
  // LINE's answer got lost.
  line.answer = lost;
  const unsure = await timeAccepted();
  assert.equal(await note.confirmed(unsure), timeLine(UNSURE, unsure));
  // Given to nobody any more.
  line.answer = () => 400;
  const gone = await timeAccepted();
  assert.ok(await note.confirmed(gone));
  await db.query("UPDATE repair_vendor_jobs SET active=false,revoked_at=clock_timestamp() WHERE id=$1", [gone.job]);
  assert.equal(await note.confirmed(gone), undefined);
});

test("PLT-55-AC16a: a vendor who hasn't answered or isn't a friend gets the line, one who said no doesn't", async () => {
  for (const [change, expected] of [["notification_opt_in=false,consented_at=NULL", true], ["is_friend=false", true], ["notification_opt_in=false,consented_at=now()", false]] as const) {
    const r = await repair(), id = await cutOff(() => propose(r, LATE1));
    await linkIs(change, r.vendor);
    await respond(r, id, "accepted");
    await settled();
    assert.deepEqual(toVendor(r), []);
    assert.equal(await note.confirmed(r), expected ? timeLine(NOT_SENT, r) : undefined, change);
    await linkIsWell(r.vendor);
  }
});

test("both are to be told of a time from a phone call: each has their own line", async t => {
  t.mock.method(console, "warn", () => {});
  line.answer = () => 400;
  const r = await repair();
  await staffPhone(r, LATE1);
  await settled();
  assert.ok((await note.visit(r))?.includes("到場時間。"));
  assert.equal(await note.confirmed(r), timeLine(NOT_SENT, r));
});

for (const [name, made] of [["with the account it made", true], ["an account from before stays", false]] as const) test(`AC7: cancelling the connection (${name}) drops a waiting message, and staff still read that the vendor doesn't know`, async () => {
  const other = await timeAccepted(), visit = await timeAccepted(() => orgFlags({ vendor_link: false }));
  if (made) await db.query(`UPDATE app.b026_vendor_accounts SET invite_id=NULL,line_identity_id=(SELECT login_identity_id FROM line_account_links
    WHERE contact_id=$1 AND status='linked') WHERE contact_id=$1`, [visit.vendor]);
  await linkOn();
  const linkId = (await vendorPage(admin, visit.vendor))!.line!.cancel!;
  assert.equal(await cancelVendorLine(admin, { contactId: visit.vendor, linkId }), true);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b026_vendor_accounts WHERE contact_id=$1", [visit.vendor])).rows[0].n, made ? 0 : 1);
  assert.deepEqual(await rows({ ticket: visit.ticket }, "vendor"), ["vendor_time_confirmed:withheld/line_not_sent"]);
  assert.equal(await note.confirmed(visit), timeLine(NOT_SENT, visit));
  await nextRun({ ticket: visit.ticket });
  assert.deepEqual(toVendor(visit), []);
  assert.deepEqual(await rows({ ticket: other.ticket }, "vendor"), ["vendor_time_confirmed:sent"], "another vendor's");
});

test("AC7: a message that LINE is being asked about while the connection is cancelled ends by LINE's answer", async () => {
  const r = await repair(), id = await cutOff(() => propose(r, LATE1)), way = onItsWay(200);
  await respond(r, id, "accepted");
  await way.asked;
  const linkId = (await vendorPage(admin, r.vendor))!.line!.cancel!;
  assert.equal(await cancelVendorLine(admin, { contactId: r.vendor, linkId }), true);
  assert.deepEqual(await rows({ ticket: r.ticket }, "vendor"), ["vendor_time_confirmed:pending"]);
  way.release();
  await settled();
  assert.deepEqual(await rows({ ticket: r.ticket }, "vendor"), ["vendor_time_confirmed:sent"]);
});
