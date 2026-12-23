import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { recordStaffAgreement, recordVendorPhone } from "./b095-vendor-visit";
import { svc } from "./db";
import { ORG_ID } from "./ids";
import { runLineNow } from "./line/line-now";
import { admin, age, allowPeople, appointment, askLine, at, confirm, confirmed, coTenant, cutOff, cutOffAfterRequest, daily, day, db, emails, failing, inMinutes, it, LATE1, LATE2, lease,
  line, LINE_MONTH, LINE_RATE, lineNowWorld, link, linkIs, linkIsWell, lost, nameOf, nextRun, noPlace, note, nothingOwed, NOT_SENT, ON, onItsWay, paid, paidThenCutOff, payLine, payment, people, place, propose, rejected, repair,
  respond, row, rows, run, sentence, setPlatform, settled, staffPhone, switches, tooMany, toTenant, toVendor, UNSURE, usage, visitLine, withEmail, withEnv, type Repair } from "./test-line-now";
import { approveVendorSharing } from "./vendor-repair";

// PLT-55 / G4, parts A to E of the case table: who is told, LINE's answers, no answer, not reachable, limits. The name of
// each test is the name in the table. After every case test-line-now.ts checks that each message has exactly one end.
/** Moves the visit itself, for example so that it has begun. The tests' clock again; the record can't be changed. */
async function visitStarts(id: string, inside: string) {
  await db.query("ALTER TABLE app.b013_repair_appointments DISABLE TRIGGER USER");
  try { await db.query("UPDATE app.b013_repair_appointments SET proposed_start=clock_timestamp()+$2::interval WHERE id=$1", [id, inside]); }
  finally { await db.query("ALTER TABLE app.b013_repair_appointments ENABLE TRIGGER USER"); }
}

lineNowWorld();
const PAY_NOT_SENT = async () => payLine(NOT_SENT, await nameOf()), PAY_UNSURE = async () => payLine(UNSURE, await nameOf());
const one = async (id: string, expected: string) => assert.deepEqual(await rows({ source: id }), [`payment_confirmed:${expected}`], JSON.stringify(line.logs));

// Who is told ---------------------------------------------------------------------------------------------------------------

test("a confirmed and a refused payment reach the payer right after the save", async () => {
  const ok = await paid();
  assert.deepEqual(line.pushes.map(p => p.to), [people.get(lease.contact)]);
  assert.match(sentence(line.pushes[0]), new RegExp(`^${it.company}已確認你 \\d+ 月的繳款 NT\\$10。$`));
  await one(ok, "sent");
  const no = await rejected();
  assert.match(sentence(line.pushes[1]), new RegExp(`^${it.company}未能確認你 \\d+ 月的繳款回報，請查看原因。$`));
  assert.deepEqual(await rows({ source: no }), ["payment_rejected:sent"]);
  await daily();
  assert.equal(line.pushes.length, 2, "one message for each payment");
});

test("the question about a visit time reaches the tenant right after the vendor sends it", async () => {
  const r = await repair();
  await propose(r, LATE1);
  await settled();
  assert.deepEqual(line.pushes.map(p => [p.to, sentence(p)]),
    [[people.get(lease.contact), `${it.company}安排的師傅希望於 ${await at(LATE1)} 到場處理「漏水」，請確認是否方便。`]]);
});

test("a new job reaches the vendor when staff approve what is shared", async () => {
  const r = await repair({ shared: false, accepted: false });
  await approveVendorSharing(admin, r.ticket, r.job, { description: "廚房水龍頭漏水", attachmentIds: [] });
  await settled();
  assert.deepEqual(line.pushes.map(p => [p.to, sentence(p)]), [[people.get(r.vendor), `${it.company}派給你一件維修：${it.property}・漏水。`]]);
  assert.ok(line.pushes[0].text.endsWith("/v/" + r.token));
});

/** Who heard what about this repair, from `work` alone. */
async function told(r: Repair, work: () => Promise<unknown>) {
  await settled();
  line.pushes = []; line.work = [];
  await work();
  await settled();
  return [...toTenant().map(p => ["tenant", sentence(p)]), ...toVendor(r).map(p => ["vendor", sentence(p)])];
}
test("a confirmed visit time: the tenant accepts in the app, so the vendor is told", async () => {
  const r = await repair(), id = await cutOff(() => propose(r, LATE1));
  assert.deepEqual(await told(r, () => respond(r, id, "accepted")), [["vendor", await confirmed(LATE1)]]);
});
test("a confirmed visit time: staff record a phone call, so both are told", async () => {
  const r = await repair(), text = await confirmed(LATE1);
  assert.deepEqual(await told(r, () => staffPhone(r, LATE1)), [["tenant", text], ["vendor", text]]);
  assert.deepEqual((await rows({ ticket: r.ticket })).sort(), ["vendor_time_confirmed:sent", "visit_agreed:sent"]);
  // The vendor's bell shows it too. The tenant has the repair page.
  assert.deepEqual((await db.query(`SELECT e.kind,r.persona FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id=r.event_id
    WHERE e.ticket_id=$1 AND e.kind LIKE '%time%'`, [r.ticket])).rows, [{ kind: "vendor_time_confirmed", persona: "vendor_job" }]);
});

test("staff write down a new time with the tenant who lives there now: the vendor reads it at once, the tenant who has left nothing", async () => {
  const r = await repair(), stays = await coTenant();
  await respond(r, await propose(r, LATE1), "accepted");
  await settled();
  // The tenant who reported the repair and agreed to the visit isn't on the lease any more.
  const left = (await db.query("DELETE FROM lease_parties WHERE org_id=$1 AND lease_id=$2 AND contact_id=$3 RETURNING *", [ORG_ID, lease.id, lease.contact])).rows[0];
  try {
    line.pushes = [];
    const said = { contactId: stays.contact, slots: ["weekday_day" as const] };
    await appointment(recordStaffAgreement(admin, { ticketId: r.ticket, requestId: randomUUID(), start: LATE2, answer: said }));
    await settled();
    assert.deepEqual(toVendor(r).map(sentence), [await confirmed(LATE2)]);
    assert.equal(line.pushes.length, 1, "nobody else is told");
    assert.equal(await note.visit(r), undefined);
  } finally {
    await db.query("INSERT INTO lease_parties SELECT (jsonb_populate_record(NULL::lease_parties,$1::jsonb)).*", [JSON.stringify(left)]);
    await stays.leave();
  }
});
test("a confirmed visit time: the vendor picks one inside the offered hours, so the tenant is told", async () => {
  // 11:00 in Taipei in two days: within the week in which a chosen time counts as agreed. Any day of the week is offered.
  const r = await repair(), start = `${day(2)}T03:00:00.000Z`;
  assert.deepEqual(await told(r, () => propose(r, start)), [["tenant", await confirmed(start)]]);
  assert.deepEqual(await rows({ ticket: r.ticket }), ["visit_agreed_in_slots:sent"]);
});
test("a confirmed visit time: the vendor records a phone call, so nobody is told", async () => {
  const r = await repair();
  assert.deepEqual(await told(r, () => appointment(recordVendorPhone(r.token, { requestId: randomUUID(), start: LATE1 }))), []);
  assert.deepEqual(await rows({ ticket: r.ticket }), []);
});

test("the save never waits for LINE, and no database transaction is open while LINE is asked", async () => {
  let release = () => {}, open: unknown;
  const wait = new Promise<void>(resolve => { release = resolve; });
  line.answer = async () => {
    // The app's own connections. The database's own housekeeping can run at any time.
    open = (await db.query(`SELECT query FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND xact_start IS NOT NULL
      AND backend_type='client backend'`)).rows;
    await wait;
    return 200;
  };
  const id = await payment();
  assert.equal((await confirm(id)).status, "confirmed", "LINE hasn't answered yet");
  assert.equal(await note.payment(id), undefined, "nothing while LINE is still being asked");
  release();
  await settled();
  assert.deepEqual(open, []);
  await one(id, "sent");
});

test("another company, a sandbox and an unknown id reach nobody", async () => {
  const { runLineNowFor } = await import("./line/line-now"), deadline = Date.now() + 8_000;
  assert.deepEqual(await runLineNowFor("payment", randomUUID(), { deadline }), []);
  const id = await paidThenCutOff();
  assert.deepEqual(await runLineNowFor("vendor_job", id, { deadline }), [], "a payment is no job");
  assert.deepEqual(await runLineNowFor("visit", id, { deadline }), []);
  assert.deepEqual(line.pushes, []);
});

test("only the sender's gateways are open to the service, everything else and what was sent to nobody", async () => {
  const functions = (await db.query(`SELECT p.proname AS name,has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')
      OR EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0) AS open,
    has_function_privilege('service_role',p.oid,'EXECUTE') AS service,coalesce(p.proconfig::text LIKE '%search_path=pg_catalog, pg_temp%',false) AS pinned
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app'
     AND (p.proname LIKE 'line\\_now\\_%' OR p.proname LIKE 'line\\_push\\_day\\_%' OR p.proname IN ('b120_agreed_time','b120_time_agreed','b120_visit_of')) ORDER BY 1`)).rows;
  assert.ok(functions.length > 30);
  assert.deepEqual(functions.filter(f => f.open || !f.pinned), []);
  assert.deepEqual(functions.filter(f => f.service).map(f => f.name), ["line_now_answer", "line_now_close", "line_now_due", "line_now_hold", "line_now_next",
    "line_now_of", "line_now_prepare", "line_now_staff_note", "line_now_start", "line_now_unreadable"]);
  assert.deepEqual((await db.query(`SELECT c.relrowsecurity AS rls,ARRAY(SELECT r FROM unnest(ARRAY['anon','authenticated','service_role']) r
    WHERE has_table_privilege(r,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS open FROM pg_class c WHERE c.oid='app.line_now_texts'::regclass`)).rows, [{ rls: true, open: [] }]);
});

// A and B. LINE answered -------------------------------------------------------------------------------------------------------

test("A1 accepted at once", async () => {
  const before = await usage(), id = await paid();
  await one(id, "sent");
  assert.equal(await note.payment(id), undefined);
  await nextRun({ source: id });
  await daily();
  assert.equal(line.pushes.length, 1, "neither run adds anything");
  assert.equal((await usage()).pushed, (before?.pushed ?? 0) + 1);
  const later = await paidThenCutOff();
  assert.equal(line.pushes.length, 1);
  await run();
  await one(later, "sent");
});

test("A2 cut off after LINE's yes", async () => {
  const id = await payment();
  await cutOffAfterRequest(() => confirm(id));
  await one(id, "pending");
  await run();
  assert.equal(line.pushes.length, 1, "LINE could still answer the first one");
  line.answer = () => 409;
  await nextRun({ source: id });
  assert.deepEqual(line.pushes[1], line.pushes[0], "the same request with the same key");
  await one(id, "sent");
  assert.equal(await note.payment(id), undefined);
});

for (const email of [false, true]) test(`B2 refused, closed at once with the line${email ? ", with an Email address" : ""}`, async () => {
  const filed = await emails(), work = async () => {
    for (const status of [400, 401, 403, 404, 410, 413, 422]) {
      line.answer = () => status;
      line.pushes = [];
      const id = await paid();
      await one(id, "withheld/line_refused");
      assert.equal(await note.payment(id), await PAY_NOT_SENT(), String(status));
      line.answer = () => 200;
      await nextRun({ source: id });
      assert.equal(line.pushes.length, 1, "LINE says not to repeat it");
    }
  };
  if (email) await withEmail(lease.contact, work); else await work();
  assert.equal(await emails(), filed, "no Email is filed");
});

test("B4 unclear then refused", async () => {
  line.answer = () => 500;
  const id = await paid(), counted = await usage();
  assert.equal(await note.payment(id), await PAY_UNSURE());
  line.answer = () => 400;
  await nextRun({ source: id });
  await one(id, "withheld/line_unknown");
  assert.equal(await note.payment(id), await PAY_UNSURE());
  assert.deepEqual(await usage(), counted, "LINE may have counted the first one, so the place stays counted");
});

test("B7 settled always wins", async () => {
  for (const over of ["16 minutes", "2 days"]) {
    const id = await payment();
    line.pushes = [];
    await cutOffAfterRequest(() => confirm(id));
    const { claim_id } = await row({ source: id }), { owner_token } = await place(claim_id);
    assert.equal((await db.query("SELECT app.b033_push_settle($1,$2) ok", [claim_id, owner_token])).rows[0].ok, true);
    assert.equal(await note.payment(id), undefined, "settled but not marked shows nothing");
    await age({ source: id }, over);
    await run();
    await one(id, "sent");
    assert.equal(line.pushes.length, 1);
  }
});

test("B8 a late yes corrects the end", async () => {
  const answer = async (claim: string, token: string, what: string) => (await db.query("SELECT app.line_now_answer($1,$2,$3) s", [claim, token, what])).rows[0].s;
  line.answer = () => 500;
  const id = await paid();
  await nextRun({ source: id });
  await age({ source: id }, "2 days");
  await run();
  await one(id, "withheld/line_unknown");
  assert.equal(await note.payment(id), await PAY_UNSURE());
  const { claim_id } = await row({ source: id }), { tokens } = await place(claim_id), before = await usage();
  assert.equal(tokens.length, 2);
  for (const what of ["refused", "unclear", "line_rate"]) await answer(claim_id, tokens[1], what);
  await one(id, "withheld/line_unknown");
  assert.equal(await answer(claim_id, randomUUID(), "accepted"), "withheld", "not one of its requests");
  // The yes belongs to the request before the last one.
  assert.equal(await answer(claim_id, tokens[0], "accepted"), "sent");
  await one(id, "sent");
  assert.equal(await note.payment(id), undefined);
  assert.equal(await answer(claim_id, tokens[1], "accepted"), "sent");
  const after = await usage();
  assert.deepEqual([after.pushed - before.pushed, after.reserved - before.reserved], [1, -1], "counted once");

  // The same for a message that ended silently while its request was on its way.
  const r = await repair();
  line.answer = () => 500;
  await propose(r, LATE1);
  await settled();
  await cutOff(() => propose(r, LATE2));
  assert.equal((await rows({ ticket: r.ticket }))[0], "visit_proposed:suppressed/not_needed");
  const first = (await db.query(`SELECT d.claim_id,x.tokens FROM app.b120_handoff_deliveries d JOIN app.b033_push_reservations x ON x.claim_id=d.claim_id
    JOIN app.b120_handoff_recipients h ON h.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=h.event_id WHERE e.ticket_id=$1`, [r.ticket])).rows[0];
  assert.equal(await answer(first.claim_id, first.tokens[0], "accepted"), "sent");
});

// C. LINE's answer is unclear, or there is none -----------------------------------------------------------------------------------

test("C1 a repeat is accepted", async () => {
  for (const unclear of [() => 500, () => 503, () => 302, lost]) {
    line.pushes = [];
    line.answer = unclear;
    const id = await paid();
    await one(id, "pending");
    assert.equal(await note.payment(id), await PAY_UNSURE());
    line.answer = () => 200;
    await nextRun({ source: id });
    await one(id, "sent");
    assert.deepEqual(line.pushes[1], line.pushes[0]);
    assert.equal(await note.payment(id), undefined);
  }
});

for (const email of [false, true]) test(`C3 unclear to the end, closed${email ? ", with an Email address" : ""}`, async () => {
  const filed = await emails(), work = async () => {
    line.answer = () => 500;
    const id = await paid();
    // About 15 minutes, 1, 4, 12 and 23 hours after the first request, and a run in between that has nothing to do.
    for (const [step, asked] of [["16 minutes", 2], ["15 minutes", 2], ["30 minutes", 3], ["3 hours", 4], ["8 hours", 5], ["11 hours", 6], ["15 minutes", 6]] as const) {
      await age({ source: id }, step);
      await run();
      assert.equal(line.pushes.length, asked, step);
      await one(id, "pending");
      assert.equal(await note.payment(id), await PAY_UNSURE());
    }
    assert.equal(new Set(line.pushes.map(p => JSON.stringify(p))).size, 1, "always the same request");
    line.answer = () => 200;
    await nextRun({ source: id });
    await nextRun({ source: id });
    await one(id, "withheld/line_unknown");
    assert.equal(line.pushes.length, 6, "not after 23 hours and 45 minutes");
    assert.equal(await note.payment(id), await PAY_UNSURE());
  };
  if (email) await withEmail(lease.contact, work); else await work();
  assert.equal(await emails(), filed, "no Email is filed");
});

/** The visit's message to the tenant. The vendor's has its own end. */
const visitRow = (r: Repair) => row({ ticket: r.ticket }, "tenant");
const minutes = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / 60_000);
const VISIT_UNSURE = async () => visitLine(UNSURE, await nameOf()), VISIT_NOT_SENT = async () => visitLine(NOT_SENT, await nameOf());

test("C5 closed two hours before the visit", async () => {
  line.answer = () => 500;
  const r = await repair(), start = inMinutes(300);
  await staffPhone(r, start);
  await settled();
  assert.equal(await note.visit(r), await VISIT_UNSURE(), "from the first unclear answer");
  assert.equal(minutes((await visitRow(r)).close_at, new Date(start)), 120);
  await age({ ticket: r.ticket }, "181 minutes");
  const asked = line.pushes.length;
  line.answer = () => 200;
  await run();
  assert.equal(line.pushes.length, asked);
  assert.deepEqual(await rows({ ticket: r.ticket }, "tenant"), ["visit_agreed:withheld/line_unknown"]);
  assert.equal(await note.visit(r), await VISIT_UNSURE(), "staff can still call");
  // A visit far ahead: three days, and once a place is taken as long as LINE knows the key.
  const far = await repair();
  await cutOff(() => staffPhone(far, LATE1));
  let d = await visitRow(far);
  assert.equal(minutes(d.admitted_at, d.close_at), 72 * 60);
  await run();
  d = await visitRow(far);
  assert.equal(minutes(d.first_request_at!, d.close_at), 23 * 60 + 45);
});

test("C7 visit in one hour", async () => {
  line.answer = () => 500;
  const r = await repair();
  await staffPhone(r, inMinutes(60));
  await settled();
  const d = await visitRow(r);
  assert.equal(minutes(d.admitted_at, d.close_at), 30);
  await nextRun({ ticket: r.ticket });
  await nextRun({ ticket: r.ticket });
  assert.equal(toTenant().length, 2, "one repeat, then its time is over");
  assert.deepEqual(await rows({ ticket: r.ticket }, "tenant"), ["visit_agreed:withheld/line_unknown"]);
  assert.equal(await note.visit(r), await VISIT_UNSURE());
});

test("C8 all runs missed", async () => {
  line.answer = () => 500;
  const r = await repair(), id = await staffPhone(r, LATE1);
  await settled();
  const asked = line.pushes.length;
  await age({ ticket: r.ticket }, "9 days");
  await visitStarts(id, "-1 hour");
  assert.equal(await note.visit(r), undefined, "the line ends with the visit");
  line.answer = () => 200;
  await run();
  assert.equal(line.pushes.length, asked, "nothing is sent late");
  assert.deepEqual(await rows({ ticket: r.ticket }, "tenant"), ["visit_agreed:withheld/line_unknown"]);
  assert.equal(await note.visit(r), undefined);
});

for (const [name, change, back] of [
  ["blocked", () => linkIs("status='blocked',is_friend=false,notification_opt_in=false"), linkIsWell],
  ["no friend any more", () => linkIs("is_friend=false"), linkIsWell],
  ["disconnected", () => linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false"), linkIsWell],
  ["what was sent can't be read", () => db.query("UPDATE app.line_now_texts SET sealed='v1:'||repeat('A',80)"), async () => {}],
] as [string, () => Promise<unknown>, () => Promise<unknown>][]) test(`C10 no repeat possible: ${name}`, async () => {
  line.answer = () => 500;
  const id = await paid();
  line.answer = () => 200;
  await change();
  try {
    await nextRun({ source: id });
    await one(id, "withheld/line_unknown");
    assert.equal(line.pushes.length, 1);
    assert.equal(await note.payment(id), await PAY_UNSURE());
  } finally { await back(); }
  await nextRun({ source: id });
  assert.equal(line.pushes.length, 1, "nor when it is possible again");
});

test("C11 cut off before the request", async () => {
  const before = await usage(), id = await paidThenCutOff();
  assert.equal(await note.payment(id), undefined, "it only waits for its first request");
  // Its place is taken already, but no request has started.
  await failing("app.line_now_start(uuid,uuid,integer,boolean,uuid,text)", run);
  const { claim_id } = await row({ source: id });
  const taken = await db.query("SELECT r.status FROM app.b120_handoff_deliveries d, LATERAL app.b033_push_reserve($2,d.claim_id,d.org_id,d.notification_id,180) r WHERE d.claim_id=$1", [claim_id, it.channel]);
  assert.equal(taken.rows[0].status, "reserved");
  await run();
  await one(id, "sent");
  const after = await usage();
  assert.deepEqual([after.day - (before?.day ?? 0), after.pushed - (before?.pushed ?? 0), after.reserved - (before?.reserved ?? 0)], [1, 1, 0], "its place was used again");
});

test("C12 two runs, one request", async () => {
  line.answer = () => 500;
  const id = await paid();
  await run();
  assert.equal(line.pushes.length, 1, "seconds later the next try isn't due");
  const answer = onItsWay(200);
  await age({ source: id }, "16 minutes");
  const a = run();
  await answer.asked;
  await run();
  await daily();
  assert.equal(line.pushes.length, 2, "the others leave it alone while LINE is being asked");
  answer.release();
  await a;
  await one(id, "sent");
});

test("C13 the repeat is the same request", async () => {
  line.answer = () => 500;
  const id = await paid();
  const old = (await db.query("SELECT c.locale,c.display_name,p.name,o.name AS company FROM contacts c, properties p, organizations o WHERE c.id=$1 AND p.id=$2 AND o.id=$3",
    [lease.contact, lease.property, ORG_ID])).rows[0];
  await db.query("UPDATE contacts SET locale='en',display_name='Another Name' WHERE id=$1", [lease.contact]);
  await db.query("UPDATE organizations SET name='Another Company' WHERE id=$1", [ORG_ID]);
  await db.query("SELECT app.b033_liff_configure($1,'other-tenant','other-vendor','other-owner')", [it.channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [it.channel]);
  // The database forgets every address with the old setup. This person has signed in again.
  await linkIsWell();
  line.answer = () => 200;
  try { await nextRun({ source: id }); }
  finally {
    await db.query("UPDATE contacts SET locale=$2,display_name=$3 WHERE id=$1", [lease.contact, old.locale, old.display_name]);
    await db.query("UPDATE organizations SET name=$2 WHERE id=$1", [ORG_ID, old.company]);
    await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [it.channel]);
    await db.query("SELECT app.b033_channel_verify($1)", [it.channel]);
    await linkIsWell();
  }
  await one(id, "sent");
  assert.deepEqual(line.pushes[1], line.pushes[0]);
});

test("C14 closing meets a request", async () => {
  const over = (id: string) => db.query(`UPDATE app.b120_handoff_deliveries d SET close_at=clock_timestamp()-interval '1 second'
    FROM app.b120_handoff_recipients h JOIN app.b120_handoff_events e ON e.id=h.event_id WHERE h.id=d.recipient_id AND e.source_id=$1`, [id]);
  const answered = await payment(), silent = await payment();
  let answer = onItsWay(200);
  await confirm(answered);
  await answer.asked;
  await over(answered);
  await run();
  await one(answered, "pending");
  answer.release();
  await settled();
  await one(answered, "sent");

  answer = onItsWay(500);
  await confirm(silent);
  await answer.asked;
  await over(silent);
  await run();
  await one(silent, "pending");
  // LINE hasn't answered in 15 seconds.
  await db.query("UPDATE app.b033_push_reservations SET started_at=started_at-interval '16 seconds' WHERE status='dispatching'");
  await run();
  await one(silent, "withheld/line_unknown");
  answer.release();
  await settled();
  await one(silent, "withheld/line_unknown");
  assert.equal(await note.payment(silent), await PAY_UNSURE());
});

test("C15 LINE is down", async () => {
  const over = await paidThenCutOff();
  await age({ source: over }, "2 days");
  const waiting = [];
  for (let i = 0; i < 5; i++) waiting.push(await paidThenCutOff());
  line.answer = lost;
  const first = await run();
  assert.deepEqual([first.closed, first.asked], [1, 3], "closing comes first, and three requests in a row without an answer are enough");
  await one(over, "withheld/line_not_sent");
  line.answer = () => 200;
  await run();
  assert.equal(line.pushes.length, 5, "the other two");
  for (const id of waiting) await age({ source: id }, "16 minutes");
  await run();
  for (const id of waiting) await one(id, "sent");
});

test("C16 one bad row", async () => {
  // The check at the save fails for both. For one of them it can never be written down as finished.
  const [bad, good] = await failing("app.line_now_told(uuid)", async () => [await paid(), await paid()]);
  assert.deepEqual(line.pushes, [], "nothing goes out before the check is finished");
  assert.equal(await note.payment(bad), undefined);
  const { claim_id } = await row({ source: bad });
  await db.query(`CREATE FUNCTION app.test_bad_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$`);
  await db.query(`CREATE TRIGGER test_bad_row BEFORE UPDATE ON app.b120_handoff_deliveries FOR EACH ROW
    WHEN (NEW.claim_id='${claim_id}' AND NEW.checked AND NOT OLD.checked) EXECUTE FUNCTION app.test_bad_row()`);
  try {
    for (let i = 0; i < 2; i++) { await run(); await age({ source: bad }, "16 minutes"); }
    await one(good, "sent");
    await one(bad, "pending");
    await age({ source: bad }, "2 days");
    await run();
    await one(bad, "withheld/line_not_sent");
    assert.equal(line.pushes.length, 1);
  } finally { await db.query("DROP TRIGGER test_bad_row ON app.b120_handoff_deliveries"); await db.query("DROP FUNCTION app.test_bad_row()"); }
});

// D. LINE isn't asked, because it can't be --------------------------------------------------------------------------------------

const noAddress = () => db.query("DELETE FROM app.b137_line_recipients x USING line_account_links l WHERE l.id=x.link_id AND l.contact_id=$1", [lease.contact]);
for (const [name, off, on] of [
  ["no friend", () => linkIs("is_friend=false"), linkIsWell],
  ["blocked", () => linkIs("status='blocked',is_friend=false,notification_opt_in=false"), linkIsWell],
  ["not known", () => linkIs("is_friend=false,friend_event_at=NULL"), linkIsWell],
  ["not agreed yet", () => linkIs("notification_opt_in=false,consented_at=NULL,consent_text_key=NULL"), linkIsWell],
  ["no address stored", noAddress, () => link(lease.contact, lease.user, "tenant")],
] as [string, () => Promise<unknown>, () => Promise<unknown>][]) for (const email of [false, true])
  test(`D2 not reachable, closed at once: ${name}${email ? ", with an Email address" : ""}`, async () => {
    const filed = await emails();
    await off();
    let id = "";
    try {
      if (email) await withEmail(lease.contact, async () => { id = await paid(); }); else id = await paid();
      await one(id, "withheld/line_not_sent");
      assert.equal(await note.payment(id), await PAY_NOT_SENT());
    } finally { await on(); }
    await nextRun({ source: id });
    assert.deepEqual(line.pushes, [], "nor when LINE reaches this person again");
    await one(id, "withheld/line_not_sent");
    assert.equal(await emails(), filed);
  });

for (const email of [false, true]) test(`D4 not connected${email ? ", with an Email address" : ""}`, async () => {
  const filed = await emails(), r = await repair();
  await linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false");
  let id = "";
  try {
    if (email) await withEmail(lease.contact, async () => { id = await paid(); }); else id = await paid();
    // Staff read their line for a payment result, and for the question about a visit.
    await one(id, "withheld/line_not_sent");
    assert.equal(await note.payment(id), await PAY_NOT_SENT());
    await propose(r, LATE1);
    await settled();
    assert.deepEqual(await rows({ ticket: r.ticket }, "tenant"), ["visit_proposed:withheld/line_not_sent"]);
    assert.equal(await note.question(r), askLine(NOT_SENT, await nameOf()));
    // Connected a moment later: the message from before never goes there.
    await link(lease.contact, lease.user, "tenant", 0);
    await run();
    await daily();
    assert.deepEqual(line.pushes, []);
    await one(id, "withheld/line_not_sent");
    assert.equal(await note.payment(id), await PAY_NOT_SENT());
  } finally { await link(lease.contact, lease.user, "tenant"); }
  assert.equal(await emails(), filed);
});

for (const [name, no, yes] of [
  ["in LINE's own setting", () => linkIs("notification_opt_in=false"), linkIsWell],
  ["in the app", () => db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_result) VALUES($1,'tenant',$2,false)", [ORG_ID, lease.contact]),
    () => db.query("DELETE FROM app.b120_handoff_preferences WHERE contact_id=$1", [lease.contact])],
] as [string, () => Promise<unknown>, () => Promise<unknown>][]) for (const email of [false, true])
  test(`D5 said no: ${name}${email ? ", with an Email address" : ""}`, async () => {
    const filed = await emails();
    await no();
    let id = "";
    try {
      if (email) await withEmail(lease.contact, async () => { id = await paid(); }); else id = await paid();
      await one(id, "suppressed/turned_off");
      assert.equal(await note.payment(id), undefined);
    } finally { await yes(); }
    await nextRun({ source: id });
    assert.deepEqual(line.pushes, []);
    assert.equal(await emails(), filed);
  });

test("D7 several months", async () => {
  await nothingOwed();
  line.pushes = [];
  const id = await paid({ periods: ["2020-01-01", "2020-02-01"] });
  await one(id, "sent");
  assert.deepEqual(line.pushes.map(sentence), [`${it.company}已確認你的繳款 NT$20。`]);
  assert.equal(await note.payment(id), undefined);
});

const page = (id: string | null) => db.query("SELECT app.b033_liff_configure($1,$2,'local-vendor','local-owner')", [it.channel, id])
  .then(() => db.query("SELECT app.b033_channel_verify($1)", [it.channel]))
  .then(() => linkIsWell()); // The database forgets every address with the old setup. This person's came again.
for (const [name, env, off, on] of [
  ["no link address", { CONDOLA_SITE_URL: undefined, CONDOLA_ENV: undefined }],
  ["a link address that can't be used", { CONDOLA_SITE_URL: "http://staging.condola.app", CONDOLA_ENV: undefined }],
  ["no monthly limit", { LINE_PUSH_MONTHLY_LIMIT: undefined }],
  ["a monthly limit that can't be read", { LINE_PUSH_MONTHLY_LIMIT: "many" }],
  ["no quota guard", { LINE_PUSH_QUOTA_GUARD: undefined }],
  ["no key for the stored address", { LINE_RECIPIENT_ENCRYPTION_KEY: undefined }],
  ["no LINE page", {}, () => page(null), () => page("local-tenant")],
] as [string, Record<string, string | undefined>, (() => Promise<unknown>)?, (() => Promise<unknown>)?][]) test(`D9 settings incomplete: ${name}`, async () => {
  let soon = "", never = "";
  await off?.();
  try {
    await withEnv(env, async () => { soon = await paid(); never = await paid(); });
    for (const id of [soon, never]) {
      await one(id, "pending");
      assert.equal(await note.payment(id), await PAY_NOT_SENT());
    }
    await withEnv(env, async () => { await nextRun({ source: soon }); await age({ source: never }, "2 days"); await run(); });
    await one(never, "withheld/line_not_sent");
    assert.deepEqual(line.pushes, []);
  } finally { await on?.(); }
  await nextRun({ source: soon });
  await one(soon, "sent");
  assert.equal(await note.payment(soon), undefined);
  assert.equal(await note.payment(never), await PAY_NOT_SENT());
});

const notListed = () => setPlatform("line_push", { ...ON, allowed_contact_ids: [randomUUID()] });
test("D10 not on the list", async () => {
  const r = await repair();
  await notListed();
  let id = "";
  try {
    id = await paid();
    await one(id, "withheld/line_not_sent");
    assert.equal(await note.payment(id), await PAY_NOT_SENT());
    await propose(r, LATE1);
    await settled();
    assert.deepEqual(await rows({ ticket: r.ticket }, "tenant"), ["visit_proposed:withheld/line_not_sent"]);
    assert.equal(await note.question(r), askLine(NOT_SENT, await nameOf()));
  } finally { await allowPeople(); }
  await nextRun({ source: id });
  assert.deepEqual(line.pushes, []);
});
test("D10 taken off the list later", async () => {
  const back = await paidThenCutOff(), off = await paidThenCutOff();
  await notListed();
  try {
    await nextRun({ source: back });
    for (const id of [back, off]) {
      await one(id, "pending");
      assert.equal(await note.payment(id), await PAY_NOT_SENT());
    }
    await age({ source: off }, "2 days");
    await run();
    await one(off, "withheld/line_not_sent");
  } finally { await allowPeople(); }
  await nextRun({ source: back });
  await one(back, "sent");
  assert.equal(line.pushes.length, 1);
});

test("D11 disconnected in between", async () => {
  const id = await paidThenCutOff();
  await linkIs("status='unlinked',unlinked_at=now(),notification_opt_in=false");
  try {
    await run();
    await one(id, "withheld/line_not_sent");
    assert.equal(await note.payment(id), await PAY_NOT_SENT());
    await link(lease.contact, lease.user, "tenant", 0);
    await run();
    assert.deepEqual(line.pushes, [], "connecting again doesn't bring it back");
  } finally { await link(lease.contact, lease.user, "tenant"); }
});

// E. A limit is reached -------------------------------------------------------------------------------------------------------

test("E2 a place gets free", async () => {
  const id = await noPlace(async () => {
    const waits = await paid();
    for (let i = 0; i < 3; i++) await nextRun({ source: waits });
    return waits;
  });
  await one(id, "pending");
  assert.equal(await note.payment(id), await PAY_NOT_SENT());
  assert.equal((await row({ source: id })).held_reason, "day_limit");
  await nextRun({ source: id });
  await one(id, "sent");
  assert.equal(await note.payment(id), undefined);
  assert.equal(line.pushes.length, 1);
});

for (const email of [false, true]) test(`E3 held by the limit${email ? ", with an Email address" : ""}`, async () => {
  await paid(); // The month's limit can't be 0.
  line.pushes = [];
  const filed = await emails(), used = await usage();
  const work = async () => {
    for (const limit of [{ LINE_PUSH_MONTHLY_LIMIT: String(used.pushed + used.reserved) }, {}]) {
      await withEnv(limit, () => noPlace(async () => {
        const id = await paid();
        assert.equal((await row({ source: id })).held_reason, "LINE_PUSH_MONTHLY_LIMIT" in limit ? "month_limit" : "day_limit");
        assert.equal(await note.payment(id), await PAY_NOT_SENT(), "as soon as it is held back");
        await age({ source: id }, "2 days");
        await run();
        await one(id, "withheld/line_not_sent");
        assert.equal(await note.payment(id), await PAY_NOT_SENT());
      }));
    }
  };
  if (email) await withEmail(lease.contact, work); else await work();
  assert.deepEqual(line.pushes, []);
  assert.deepEqual(await usage(), used);
  assert.equal(await emails(), filed);
});

test("E4 visit held by the limit", async () => {
  const r = await repair(), asked = await repair();
  await noPlace(async () => {
    await staffPhone(r, LATE1);
    await propose(asked, LATE1);
    await settled();
    assert.equal(await note.visit(r), await VISIT_NOT_SENT());
    assert.equal(await note.question(asked), askLine(NOT_SENT, await nameOf()));
    assert.deepEqual((await rows({ ticket: r.ticket })).sort(), ["vendor_time_confirmed:pending", "visit_agreed:pending"]);
    await age({ ticket: r.ticket }, "4 days");
    await run();
    assert.deepEqual((await rows({ ticket: r.ticket })).sort(), ["vendor_time_confirmed:withheld/line_not_sent", "visit_agreed:withheld/line_not_sent"]);
  });
  await nextRun({ ticket: asked.ticket });
  assert.equal(await note.question(asked), undefined);
  assert.equal(line.pushes.length, 1);
});
test("E4 skipped rows show the line", async () => {
  const ids = [await paidThenCutOff(), await paidThenCutOff(), await paidThenCutOff()];
  for (const id of ids) assert.equal(await note.payment(id), undefined);
  await noPlace(async () => {
    const first = await run();
    assert.deepEqual([first.asked, first.outcomes], [0, { no_place: 1 }], "the others are skipped");
    for (const id of ids) assert.equal(await note.payment(id), await PAY_NOT_SENT());
  });
  await run();
  for (const id of ids) await one(id, "sent");
});

test("E5 a repeat needs no new place", async () => {
  line.answer = () => 500;
  const id = await paid(), before = await usage(), { claim_id } = await row({ source: id });
  line.answer = () => 200;
  await noPlace(async () => { await nextRun({ source: id }); });
  await one(id, "sent");
  assert.equal((await usage()).day, before.day);

  // Its first request was before midnight on the last of the month, and the new month has no place.
  line.answer = () => 500;
  const last = await paid(), other = (await row({ source: last })).claim_id;
  assert.notEqual(other, claim_id);
  await db.query(`INSERT INTO line_push_usage SELECT (jsonb_populate_record(u,jsonb_build_object('period_month',(u.period_month-interval '1 month')::date,'pushed_count',0,'reserved_count',1,
    'usage_day',u.usage_day-1,'day_count',1)||CASE WHEN to_jsonb(u)?'id' THEN jsonb_build_object('id',gen_random_uuid()) ELSE '{}' END)).* FROM line_push_usage u WHERE u.line_channel_id=$1 ORDER BY u.period_month DESC LIMIT 1`, [it.channel]);
  await db.query(`INSERT INTO app.b033_org_push_budgets SELECT (jsonb_populate_record(b,jsonb_build_object('period_month',(b.period_month-interval '1 month')::date,'reserved',1))).*
    FROM app.b033_org_push_budgets b WHERE b.org_id=$1 AND b.line_channel_id=$2 ORDER BY b.period_month DESC LIMIT 1`, [ORG_ID, it.channel]);
  await db.query(`UPDATE app.b033_push_reservations SET period_month=(period_month-interval '1 month')::date,taken_on=taken_on-1 WHERE claim_id=$1`, [other]);
  await db.query(`UPDATE line_push_usage u SET reserved_count=reserved_count-1 WHERE line_channel_id=$1 AND period_month=(SELECT max(period_month) FROM line_push_usage WHERE line_channel_id=$1)`, [it.channel]);
  await db.query(`UPDATE app.b033_org_push_budgets SET reserved=reserved-1 WHERE org_id=$1 AND line_channel_id=$2
    AND period_month=(SELECT max(period_month) FROM app.b033_org_push_budgets WHERE org_id=$1 AND line_channel_id=$2)`, [ORG_ID, it.channel]);
  line.answer = () => 200;
  await noPlace(async () => { await nextRun({ source: last }); });
  await one(last, "sent");
});

test("E6 LINE says too many", async () => {
  for (const [message, reason] of [[LINE_MONTH, "line_month"], [LINE_RATE, "line_rate"], ["Something else", "line_person"]]) {
    line.pushes = [];
    line.answer = () => tooMany(message);
    const before = await usage(), id = await paid(), d = await row({ source: id });
    assert.deepEqual([d.status, d.held_reason], ["pending", reason]);
    assert.equal(await note.payment(id), await PAY_NOT_SENT());
    assert.deepEqual(await usage(), before, "the place is given back, for the month and for the day");
    line.answer = () => 200;
    await run();
    assert.equal(line.pushes.length, 1, "not again within minutes");
    await nextRun({ source: id });
    assert.deepEqual(line.pushes[1], line.pushes[0], "the same request with the same key");
    await one(id, "sent");
    assert.equal(await note.payment(id), undefined);
  }
});
test("E6 429 after an unclear answer", async () => {
  line.answer = () => 500;
  const id = await paid(), counted = await usage();
  line.answer = () => tooMany();
  await nextRun({ source: id });
  assert.equal(await note.payment(id), await PAY_UNSURE(), "LINE may have the first one");
  assert.deepEqual(await usage(), counted, "so the place stays counted");
  await age({ source: id }, "2 days");
  await run();
  await one(id, "withheld/line_unknown");
});
test("E6 held rows leave the month to the rent", async () => {
  line.answer = () => tooMany();
  const waits = await paid(), used = await usage();
  line.answer = () => 200;
  await withEnv({ LINE_PUSH_MONTHLY_LIMIT: String(used.pushed + used.reserved + 1) }, async () => {
    // The rent lane takes its places from the same row through app.b033_push_reserve; here another message takes the last one.
    const other = await paid();
    await one(other, "sent");
    await nextRun({ source: waits });
    await one(waits, "pending");
    assert.equal(await note.payment(waits), await PAY_NOT_SENT());
  });
  await nextRun({ source: waits });
  await one(waits, "sent");
});
test("E6 ten tries use one place of the day", async () => {
  line.answer = () => tooMany();
  const before = await usage(), limit = before.day + 1;
  await noPlace(async () => {
    const id = await paid();
    for (let i = 0; i < 9; i++) await nextRun({ source: id });
    assert.equal(line.pushes.length, 10, "429 isn't one of the six");
    assert.deepEqual(await usage(), before);
    line.answer = () => 200;
    await nextRun({ source: id });
    await one(id, "sent");
    assert.equal((await usage()).day, limit);
  }, limit);
});
test("E6 the 24 hours don't start again", async () => {
  line.answer = () => tooMany();
  const id = await paid(), d = await row({ source: id }), first = await place(d.claim_id);
  await age({ source: id }, "10 hours");
  await run();
  const later = await row({ source: id }), second = await place(d.claim_id);
  assert.equal(line.pushes.length, 2);
  assert.equal(minutes(later.close_at, d.close_at), 600, "ten hours nearer");
  assert.equal(minutes(second.retry_until, first.retry_until), 600);
  assert.equal(minutes(later.first_request_at!, d.first_request_at!), 600);
  await age({ source: id }, "14 hours");
  await run();
  assert.equal(line.pushes.length, 2, "LINE would have forgotten the key");
  await one(id, "withheld/line_not_sent");
});
test("E6 three rows that always get 429 don't block the visit behind them", async () => {
  line.answer = () => tooMany();
  const ids = [await paid(), await paid(), await paid()], r = await repair();
  await cutOff(() => staffPhone(r, LATE1));
  for (const id of ids) await age({ source: id }, "16 minutes");
  line.pushes = [];
  line.answer = push => push.text.includes("到場時間") ? 200 : tooMany();
  await run();
  assert.deepEqual(line.pushes.slice(0, 2).map(p => p.text.includes("到場時間")), [true, true], "the visit first, although it ends later");
  assert.deepEqual((await rows({ ticket: r.ticket })).sort(), ["vendor_time_confirmed:sent", "visit_agreed:sent"]);
  assert.equal(line.pushes.length, 5, "then three in a row about the account are enough");
});
test("E6 too many to one person holds only that person", async () => {
  const first = await paidThenCutOff(), second = await paidThenCutOff(), r = await repair();
  await cutOff(() => propose(r, LATE1));
  const accepted = await repair(), id = await cutOff(() => propose(accepted, LATE2));
  await db.query(`UPDATE app.b120_handoff_deliveries d SET status='suppressed',reason='test' FROM app.b120_handoff_recipients h, app.b120_handoff_events e
    WHERE h.id=d.recipient_id AND e.id=h.event_id AND e.source_id=$1`, [id]);
  await cutOff(() => respond(accepted, id, "accepted"));
  line.answer = push => push.to === people.get(lease.contact) ? tooMany("Too many messages to this user") : 200;
  await run();
  assert.equal(toTenant().length, 1, "the tenant's other messages wait");
  assert.equal(toVendor(accepted).length, 1, "the vendor's doesn't");
  for (const one of [first, second]) assert.equal(await note.payment(one), await PAY_NOT_SENT());
  assert.equal(await note.question(r), askLine(NOT_SENT, await nameOf()));
});

test("E7 no budget for the new month", async () => {
  const budgets = "org_id=$1 AND line_channel_id=$2 AND period_month=date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date", keep = [ORG_ID, it.channel];
  await db.query("CREATE TEMP TABLE kept_budget AS SELECT * FROM app.b033_org_push_budgets WHERE " + budgets, keep);
  const without = async (sql: string, values: unknown[] = []) => {
    await db.query("ALTER TABLE app.b033_org_push_budgets DISABLE TRIGGER ALL"); // Places of earlier tests point to this row.
    try { await db.query(sql, values); } finally { await db.query("ALTER TABLE app.b033_org_push_budgets ENABLE TRIGGER ALL"); }
  };
  await without("DELETE FROM app.b033_org_push_budgets WHERE " + budgets, keep);
  let id = "", over = "";
  try {
    id = await paid(); over = await paid();
    assert.equal((await row({ source: id })).held_reason, "budget");
    assert.equal(await note.payment(id), await PAY_NOT_SENT());
    await age({ source: over }, "2 days");
    await run();
    await one(over, "withheld/line_not_sent");
  } finally { await without("INSERT INTO app.b033_org_push_budgets SELECT * FROM kept_budget"); await db.query("DROP TABLE kept_budget"); }
  await nextRun({ source: id });
  await one(id, "sent");
});

test("E8 less than thirty minutes", async () => {
  const heldBack = await repair(), first = await repair(), skipped = await repair();
  await noPlace(async () => {
    const start = inMinutes(20);
    await staffPhone(heldBack, start);
    await settled();
    assert.equal(await note.visit(heldBack), await VISIT_NOT_SENT(), "at once");
    assert.equal(minutes((await visitRow(heldBack)).close_at, new Date(start)), 0, "never after the start");
    await cutOff(async () => { await staffPhone(first, start); await staffPhone(skipped, start); });
    await run();
    for (const r of [first, skipped]) assert.equal(await note.visit(r), await VISIT_NOT_SENT());
  });
  line.answer = lost;
  const cut = await repair();
  await cutOffAfterRequest(() => staffPhone(cut, inMinutes(20)));
  await age({ ticket: cut.ticket }, "1 minute");
  assert.equal(await note.visit(cut), await VISIT_UNSURE());
});

test("a run with nothing due asks one question and stops", async () => {
  assert.deepEqual(await run(), { due: false, closed: 0, asked: 0, outcomes: {} });
  await withEnv(Object.fromEntries(Object.keys(switches).map(key => [key, undefined])), async () => {
    assert.equal((await runLineNow({ env: process.env })).due, false);
  });
  assert.equal((await svc(null, c => c.query("SELECT app.line_now_due() due"))).rows[0].due, false);
});
